import type { LoadJob } from "../db/load-jobs.ts";
import type { McpToolResult } from "../mcp-client/client.ts";
import { connectMcp } from "../mcp-client/connection.ts";
import type { Env } from "../types.ts";
import {
  dateRangeValues,
  fillDatePlaceholders,
  validateDateRangeConfig,
  validateMcpSourceConfig,
} from "./config-types.ts";
import { getAtPath, maxPages } from "./http.ts";
import { type LoadResult, commitLoad, writePages } from "./write.ts";

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  }
  return value;
}

// The data in a tool result: structured content if the server sends it, else JSON text blocks.
export function parseToolResult(tool: string, result: McpToolResult): unknown {
  const texts = (result.content ?? []).flatMap((c) =>
    c.type === "text" && c.text !== undefined ? [c.text] : [],
  );
  if (result.isError) {
    throw new Error(`MCP tool ${tool} returned an error: ${texts.join(" ").slice(0, 500)}`);
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  try {
    if (texts.length === 1) return JSON.parse(texts[0]!) as unknown;
    if (texts.length > 1) return texts.map((t) => JSON.parse(t) as unknown);
  } catch {
    /* fall through */
  }
  throw new Error(`MCP tool ${tool} did not return JSON data`);
}

export async function runMcpLoadJob(job: LoadJob, env: Env): Promise<LoadResult> {
  const config = validateMcpSourceConfig(JSON.parse(job.source_config ?? "null"));
  if (!config) throw new Error(`Invalid source_config for mcp load job ${job.id}`);
  if (job.format !== "json" && job.format !== "ndjson") {
    throw new Error("mcp load jobs require output format json or ndjson");
  }

  let args = config.arguments ?? {};
  if (job.date_range_config) {
    const range = validateDateRangeConfig(JSON.parse(job.date_range_config));
    if (!range) throw new Error(`Invalid date_range_config for job: ${job.id}`);
    const values = dateRangeValues(range);
    args = mapStrings(args, (s) => fillDatePlaceholders(s, values)) as Record<string, unknown>;
  }

  const client = await connectMcp(env, job.user_id, job.credential_id, job.http_path);
  const limit = maxPages(env);

  async function* pages(): AsyncGenerator<unknown[]> {
    let cursor: unknown;
    for (let page = 0; page < limit; page++) {
      const pageArgs =
        config!.pagination && cursor
          ? { ...args, [config!.pagination.cursor_argument]: cursor }
          : args;
      const data = parseToolResult(config!.tool, await client.callTool(config!.tool, pageArgs));
      const rows = config!.data_path ? getAtPath(data, config!.data_path) : data;
      if (rows === undefined) {
        throw new Error(`MCP result has nothing at path "${config!.data_path}"`);
      }
      yield Array.isArray(rows) ? rows : [rows];

      if (!config!.pagination) return;
      cursor = getAtPath(data, config!.pagination.cursor_path);
      if (!cursor) return;
    }
    throw new Error(`Pagination exceeded MAX_PAGINATION_PAGES (${limit})`);
  }

  return commitLoad(job, env, await writePages(job, env, pages()));
}
