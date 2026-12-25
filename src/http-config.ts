import { decryptConfig } from "./crypto.ts";

export function resolveHeaderTemplates(
  headers: Record<string, string>,
  variables: Record<string, string>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = value.replace(/\{\{(\w+)\}\}/g, (_, name) => variables[name] ?? "");
  }
  return resolved;
}

// An optional token exchange run before requests, for APIs that don't accept the long-lived
// key directly. The token is available to the credential's headers as {{access_token}}.
export interface HttpAuthConfig {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  form?: Record<string, string>;
  token_field: string;
}

export interface HttpConfig {
  baseUrl: string;
  headers: Record<string, string>;
  variables: Record<string, string>;
  auth?: HttpAuthConfig;
}

function stringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === "object" && raw !== null) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
  }
  return out;
}

function parseAuth(raw: unknown): HttpAuthConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.url !== "string" || !a.url.startsWith("https://")) return null;
  return {
    url: a.url,
    method: a.method === "GET" ? "GET" : "POST",
    headers: stringRecord(a.headers),
    form: a.form === undefined ? undefined : stringRecord(a.form),
    token_field: typeof a.token_field === "string" ? a.token_field : "access_token",
  };
}

export async function resolveHttpHeaders(config: HttpConfig): Promise<Record<string, string>> {
  const { auth, variables } = config;
  if (!auth) return resolveHeaderTemplates(config.headers, variables);

  const res = await fetch(auth.url, {
    method: auth.method,
    headers: resolveHeaderTemplates(auth.headers, variables),
    body: auth.form ? new URLSearchParams(resolveHeaderTemplates(auth.form, variables)) : undefined,
  });
  // The response body is not echoed: it can contain secrets.
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${res.statusText}`);
  const body = (await res.json()) as Record<string, unknown>;
  const token = body[auth.token_field];
  if (typeof token !== "string" || !token) {
    throw new Error(
      `Token response has no "${auth.token_field}" field (fields: ${Object.keys(body).join(", ")})`,
    );
  }
  return resolveHeaderTemplates(config.headers, { ...variables, access_token: token });
}

export async function decryptHttpConfig(
  encryptedConfig: string,
  jwtSecret: string,
): Promise<HttpConfig | null> {
  try {
    const raw = JSON.parse(await decryptConfig(encryptedConfig, jwtSecret)) as Record<
      string,
      unknown
    >;
    if (typeof raw.baseUrl !== "string") return null;
    let parsed: URL;
    try {
      parsed = new URL(raw.baseUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

    let auth: HttpAuthConfig | undefined;
    if (raw.auth !== undefined) {
      const parsedAuth = parseAuth(raw.auth);
      if (!parsedAuth) return null;
      auth = parsedAuth;
    }
    return {
      baseUrl: raw.baseUrl,
      headers: stringRecord(raw.headers),
      variables: stringRecord(raw.variables),
      auth,
    };
  } catch {
    return null;
  }
}
