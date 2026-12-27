import { commitToCatalog } from "../catalog/commit.ts";
import { decryptConfig } from "../crypto.ts";
import type { LoadJob } from "../db/load-jobs.ts";
import { getStorageBackendConfig } from "../db/settings.ts";
import { r2BoundKey, signS3Request } from "../storage/resolve.ts";
import type { Env } from "../types.ts";

export interface LoadResult {
  uri: string;
  triggeredJobIds: string[];
  // Set when a per-item job has a backlog: run it again after this long.
  followUp?: { delaySeconds: number };
}

interface S3Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
}

function extractXmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return m ? m[1]! : "";
}

async function writePaginatedToR2(
  pages: AsyncGenerator<unknown[]>,
  format: string,
  r2: R2Bucket,
  r2Key: string,
): Promise<void> {
  const enc = new TextEncoder();
  const MIN_PART = 5 * 1024 * 1024;

  const upload = await r2.createMultipartUpload(r2Key);
  const parts: R2UploadedPart[] = [];
  let partNum = 0;
  let buf: Uint8Array[] = [];
  let bufSize = 0;
  let first = true;

  function enqueue(s: string): void {
    const chunk = enc.encode(s);
    buf.push(chunk);
    bufSize += chunk.length;
  }

  async function flushPart(isLast: boolean): Promise<void> {
    if (buf.length === 0 && !(isLast && parts.length === 0)) return;
    if (!isLast && bufSize < MIN_PART) return;
    partNum++;
    const combined = new Uint8Array(bufSize);
    let offset = 0;
    for (const chunk of buf) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    buf = [];
    bufSize = 0;
    parts.push(await upload.uploadPart(partNum, combined));
  }

  try {
    if (format === "json") enqueue("[");

    for await (const items of pages) {
      for (const item of items) {
        if (format === "ndjson") {
          enqueue(`${JSON.stringify(item)}\n`);
        } else {
          if (!first) enqueue(",");
          enqueue(JSON.stringify(item));
          first = false;
        }
      }
      await flushPart(false);
    }

    if (format === "json") enqueue("]");
    await flushPart(true);
  } catch (err) {
    await upload.abort();
    throw err;
  }

  await upload.complete(parts);
}

async function writePaginatedToS3Multipart(
  pages: AsyncGenerator<unknown[]>,
  format: string,
  s3Config: S3Config,
  key: string,
): Promise<void> {
  const enc = new TextEncoder();
  const MIN_PART = 5 * 1024 * 1024; // 5 MB minimum S3 part size

  // 1. Initiate multipart upload
  const { url: initUrl, headers: initHeaders } = await signS3Request({
    method: "POST",
    ...s3Config,
    key,
    queryParams: { uploads: "" },
  });
  const initRes = await fetch(initUrl, { method: "POST", headers: initHeaders });
  if (!initRes.ok) {
    throw new Error(`S3 multipart initiate failed: ${initRes.status} ${initRes.statusText}`);
  }
  const uploadId = extractXmlTag(await initRes.text(), "UploadId");
  if (!uploadId) throw new Error("S3 multipart initiate returned no UploadId");

  const parts: { partNumber: number; etag: string }[] = [];
  let partNum = 0;
  let buf: Uint8Array[] = [];
  let bufSize = 0;
  let first = true;

  async function flushPart(isLast: boolean): Promise<void> {
    if (buf.length === 0 && !(isLast && parts.length === 0)) return;
    if (!isLast && bufSize < MIN_PART) return;
    partNum++;
    const combined = new Uint8Array(bufSize);
    let offset = 0;
    for (const chunk of buf) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    buf = [];
    bufSize = 0;

    const { url: partUrl, headers: partHeaders } = await signS3Request({
      method: "PUT",
      ...s3Config,
      key,
      queryParams: { partNumber: String(partNum), uploadId },
    });
    const partRes = await fetch(partUrl, {
      method: "PUT",
      headers: { ...partHeaders, "Content-Length": String(combined.byteLength) },
      body: combined,
    });
    if (!partRes.ok) {
      throw new Error(`S3 multipart upload part ${partNum} failed: ${partRes.status}`);
    }
    const etag = partRes.headers.get("ETag") ?? "";
    parts.push({ partNumber: partNum, etag });
  }

  function enqueue(chunk: Uint8Array): void {
    buf.push(chunk);
    bufSize += chunk.length;
  }

  try {
    if (format === "json") enqueue(enc.encode("["));

    for await (const items of pages) {
      for (const item of items) {
        if (format === "ndjson") {
          enqueue(enc.encode(`${JSON.stringify(item)}\n`));
        } else {
          if (!first) enqueue(enc.encode(","));
          enqueue(enc.encode(JSON.stringify(item)));
          first = false;
        }
      }
      await flushPart(false);
    }

    if (format === "json") enqueue(enc.encode("]"));
    await flushPart(true);
  } catch (err) {
    // Abort multipart upload on any error
    const { url: abortUrl, headers: abortHeaders } = await signS3Request({
      method: "DELETE",
      ...s3Config,
      key,
      queryParams: { uploadId },
    });
    await fetch(abortUrl, { method: "DELETE", headers: abortHeaders }).catch(() => {});
    throw err;
  }

  // 3. Complete multipart upload
  const xmlParts = parts
    .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`)
    .join("");
  const completeXml = enc.encode(`<CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`);
  const { url: completeUrl, headers: completeHeaders } = await signS3Request({
    method: "POST",
    ...s3Config,
    key,
    queryParams: { uploadId },
  });
  const completeRes = await fetch(completeUrl, {
    method: "POST",
    headers: { ...completeHeaders, "Content-Length": String(completeXml.byteLength) },
    body: completeXml,
  });
  if (!completeRes.ok) {
    throw new Error(
      `S3 multipart complete failed: ${completeRes.status} ${completeRes.statusText}`,
    );
  }
}

export function destinationPath(job: LoadJob): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const tableDir = job.table_path.trim() || job.table_name;
  return `${tableDir}/load-${timestamp}.${job.format}`;
}

export async function loadBackend(job: LoadJob, env: Env) {
  const backendRow = await getStorageBackendConfig(env.DB, job.storage_backend_id, job.user_id);
  if (!backendRow) {
    throw new Error(`Storage backend not found: ${job.storage_backend_id}`);
  }
  return backendRow;
}

export async function decryptS3Config(
  job: LoadJob,
  env: Env,
  encrypted: string,
): Promise<S3Config> {
  try {
    return JSON.parse(await decryptConfig(encrypted, env.JWT_SECRET)) as S3Config;
  } catch {
    throw new Error(`Invalid storage backend config for: ${job.storage_backend_id}`);
  }
}

// Streams pages of items to the job's storage backend as JSON or NDJSON.
export async function writePages(
  job: LoadJob,
  env: Env,
  pages: AsyncGenerator<unknown[]>,
): Promise<string> {
  const backendRow = await loadBackend(job, env);
  const path = destinationPath(job);
  if (backendRow.type === "r2-bound") {
    await writePaginatedToR2(pages, job.format, env.R2, r2BoundKey(job.user_id, path));
    return `r2://r2-bound/${path}`;
  }
  if (backendRow.type === "r2-s3compat") {
    const s3 = await decryptS3Config(job, env, backendRow.encrypted_config);
    await writePaginatedToS3Multipart(pages, job.format, s3, path);
    return `r2-s3compat://${job.storage_backend_id}/${path}`;
  }
  throw new Error(`Unsupported storage backend type: ${backendRow.type}`);
}

export async function commitLoad(job: LoadJob, env: Env, uri: string): Promise<LoadResult> {
  const stub = env.CATALOG.get(env.CATALOG.idFromName(job.user_id));
  const commit = await commitToCatalog(stub, {
    table: job.table_name,
    uri,
    storageBackend: job.storage_backend_id,
    format: job.format,
    message: `Load job: ${job.name}`,
  });
  if (!commit.ok) {
    throw new Error(`Catalog commit failed: ${commit.status} ${commit.error}`);
  }
  return { uri, triggeredJobIds: commit.triggeredJobIds };
}
