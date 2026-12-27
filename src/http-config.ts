import { decryptConfig, encryptConfig } from "./crypto.ts";
import {
  acquireRefreshLock,
  getRotatedState,
  releaseRefreshLock,
  setRotatedState,
} from "./db/mcp-oauth.ts";
import { fetchRetrying429 } from "./loaders/rate-limit.ts";
import type { Env } from "./types.ts";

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
  // Variable holding a refresh token that the server may replace (Strava). The replacement
  // arrives as `refresh_token` in the token response and is saved for the next run.
  rotate_variable?: string;
  // Lets the person sign in from the web app to obtain that refresh token.
  authorize?: { url: string; scope?: string; params?: Record<string, string> };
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

function parseAuthorize(raw: unknown): HttpAuthConfig["authorize"] | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.url !== "string" || !a.url.startsWith("https://")) return null;
  return {
    url: a.url,
    scope: typeof a.scope === "string" ? a.scope : undefined,
    params: stringRecord(a.params),
  };
}

function parseAuth(raw: unknown): HttpAuthConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.url !== "string" || !a.url.startsWith("https://")) return null;
  let authorize: HttpAuthConfig["authorize"];
  if (a.authorize !== undefined) {
    // Signing in only makes sense if there is a variable to keep the result in.
    const parsed = parseAuthorize(a.authorize);
    if (!parsed || typeof a.rotate_variable !== "string") return null;
    authorize = parsed;
  }
  return {
    authorize,
    url: a.url,
    method: a.method === "GET" ? "GET" : "POST",
    headers: stringRecord(a.headers),
    form: a.form === undefined ? undefined : stringRecord(a.form),
    token_field: typeof a.token_field === "string" ? a.token_field : "access_token",
    rotate_variable: typeof a.rotate_variable === "string" ? a.rotate_variable : undefined,
  };
}

// Identifies the stored credential, so a rotated refresh token can be saved against it.
export interface CredentialRef {
  env: Env;
  userId: string;
  credentialId: string;
}

async function exchangeToken(
  auth: HttpAuthConfig,
  variables: Record<string, string>,
): Promise<{ token: string; refreshToken?: string }> {
  const res = await fetchRetrying429(auth.url, {
    method: auth.method,
    headers: resolveHeaderTemplates(auth.headers, variables),
    body: auth.form ? new URLSearchParams(resolveHeaderTemplates(auth.form, variables)) : undefined,
  });
  // The response body is not echoed: it can contain secrets.
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${res.statusText}`);
  const text = (await res.text()).trim();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Garmin answers with the bare token. Parse errors quote the input, so never surface them.
    if (/^[\w.~+/=-]+$/.test(text)) return { token: text };
    throw new Error("Token response is neither JSON nor a bare token");
  }
  const token = body[auth.token_field];
  if (typeof token !== "string" || !token) {
    throw new Error(
      `Token response has no "${auth.token_field}" field (fields: ${Object.keys(body).join(", ")})`,
    );
  }
  return {
    token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
  };
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// One token exchange per credential at a time, so a refresh token is never spent twice.
export async function withRefreshLock<T>(ref: CredentialRef, run: () => Promise<T>): Promise<T> {
  const { env, credentialId } = ref;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await acquireRefreshLock(env.DB, credentialId, Date.now() + 30_000)) {
      try {
        return await run();
      } finally {
        await releaseRefreshLock(env.DB, credentialId);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Timed out waiting for another token refresh");
}

// The saved token is tied to the configured one it descends from (often none at all), so
// re-applying an old config keeps the newer token, while entering a new one replaces it.
export async function saveRefreshToken(
  ref: CredentialRef,
  configured: string,
  value: string,
): Promise<void> {
  const state = JSON.stringify({ seed: await sha256(configured), value });
  await setRotatedState(
    ref.env.DB,
    ref.credentialId,
    ref.userId,
    await encryptConfig(state, ref.env.JWT_SECRET),
  );
}

async function exchangeRotating(
  auth: HttpAuthConfig,
  variables: Record<string, string>,
  name: string,
  ref: CredentialRef,
): Promise<string> {
  const { env, userId, credentialId } = ref;
  return withRefreshLock(ref, async () => {
    const configured = variables[name] ?? "";
    const stored = await getRotatedState(env.DB, credentialId, userId);
    const state = stored
      ? (JSON.parse(await decryptConfig(stored, env.JWT_SECRET)) as {
          seed: string;
          value: string;
        })
      : null;
    const current = state?.seed === (await sha256(configured)) ? state.value : configured;
    if (!current && auth.authorize) {
      throw new Error("Not signed in yet: open the credential and click Connect");
    }
    const { token, refreshToken } = await exchangeToken(auth, { ...variables, [name]: current });
    if (refreshToken && refreshToken !== current) {
      await saveRefreshToken(ref, configured, refreshToken);
    }
    return token;
  });
}

export async function resolveHttpHeaders(
  config: HttpConfig,
  ref: CredentialRef,
): Promise<Record<string, string>> {
  const { auth, variables } = config;
  if (!auth) return resolveHeaderTemplates(config.headers, variables);

  const token = auth.rotate_variable
    ? await exchangeRotating(auth, variables, auth.rotate_variable, ref)
    : (await exchangeToken(auth, variables)).token;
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
