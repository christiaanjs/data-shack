// OAuth for connecting to a remote MCP server: discovery, dynamic client registration,
// authorisation code with PKCE, and refresh.

import { decryptConfig, encryptConfig } from "../crypto.ts";
import {
  acquireRefreshLock,
  insertMcpOAuthState,
  releaseRefreshLock,
  takeMcpOAuthState,
} from "../db/mcp-oauth.ts";
import { getCredentialConfig, insertCredential, updateCredential } from "../db/settings.ts";
import type { Env } from "../types.ts";

export interface McpOAuthConfig {
  serverUrl: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

interface PendingConnect {
  serverUrl: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  verifier: string;
  redirectUri: string;
  name: string;
  credentialId?: string;
}

interface AuthServerMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function requireHttps(url: string, what: string): string {
  if (!url.startsWith("https://")) throw new Error(`${what} must be an https URL`);
  return url;
}

async function getJson<T>(urls: string[]): Promise<T | null> {
  for (const url of urls) {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.ok) return (await res.json()) as T;
    await res.body?.cancel();
  }
  return null;
}

// Well-known URLs for a resource or issuer: path-aware form first, then the origin's.
function wellKnown(base: string, name: string): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/$/, "");
  const root = `${url.origin}/.well-known/${name}`;
  return path ? [`${root}${path}`, root] : [root];
}

async function discover(
  serverUrl: string,
): Promise<{ metadata: AuthServerMetadata; scope?: string }> {
  const resource = await getJson<{
    authorization_servers?: string[];
    scopes_supported?: string[];
  }>(wellKnown(serverUrl, "oauth-protected-resource"));
  const issuer = resource?.authorization_servers?.[0] ?? new URL(serverUrl).origin;
  const metadata = await getJson<AuthServerMetadata>([
    ...wellKnown(issuer, "oauth-authorization-server"),
    ...wellKnown(issuer, "openid-configuration"),
  ]);
  if (!metadata?.authorization_endpoint || !metadata.token_endpoint) {
    throw new Error("The server does not advertise OAuth endpoints");
  }
  return { metadata, scope: resource?.scopes_supported?.join(" ") };
}

export async function startMcpConnect(
  env: Env,
  userId: string,
  opts: { name: string; serverUrl: string; redirectUri: string; credentialId?: string },
): Promise<string> {
  const serverUrl = requireHttps(opts.serverUrl, "Server URL");
  const { metadata, scope } = await discover(serverUrl);
  if (!metadata.registration_endpoint) {
    throw new Error("The server does not support dynamic client registration");
  }
  const registration = await fetch(
    requireHttps(metadata.registration_endpoint, "Registration endpoint"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "data-shack",
        redirect_uris: [opts.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  if (!registration.ok) {
    const reason = (await registration.json().catch(() => ({}))) as { error_description?: string };
    throw new Error(
      `The server refused to register data-shack as a client (${registration.status}${
        reason.error_description ? `: ${reason.error_description}` : ""
      }). It may only accept apps it has approved.`,
    );
  }
  const client = (await registration.json()) as { client_id: string; client_secret?: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const state = crypto.randomUUID();
  const pending: PendingConnect = {
    serverUrl,
    tokenEndpoint: requireHttps(metadata.token_endpoint, "Token endpoint"),
    clientId: client.client_id,
    clientSecret: client.client_secret,
    verifier,
    redirectUri: opts.redirectUri,
    name: opts.name,
    credentialId: opts.credentialId,
  };
  await insertMcpOAuthState(env.DB, {
    state,
    userId,
    data: await encryptConfig(JSON.stringify(pending), env.JWT_SECRET),
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  const url = new URL(requireHttps(metadata.authorization_endpoint, "Authorization endpoint"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("resource", serverUrl);
  if (scope) url.searchParams.set("scope", scope);
  return url.toString();
}

async function requestTokens(
  client: { tokenEndpoint: string; clientId: string; clientSecret?: string; serverUrl: string },
  params: Record<string, string>,
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
  const body = new URLSearchParams({
    ...params,
    client_id: client.clientId,
    resource: client.serverUrl,
  });
  if (client.clientSecret) body.set("client_secret", client.clientSecret);
  const res = await fetch(client.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  if (!res.ok) throw new Error(`Token request failed: ${res.status}`);
  const tokens = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) throw new Error("Token response has no access_token");
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
  };
}

export async function completeMcpConnect(
  env: Env,
  userId: string,
  state: string,
  code: string,
): Promise<{ id: string; name: string }> {
  const data = await takeMcpOAuthState(env.DB, state, userId);
  if (!data) throw new Error("Invalid or expired state");
  const pending = JSON.parse(await decryptConfig(data, env.JWT_SECRET)) as PendingConnect;
  const tokens = await requestTokens(pending, {
    grant_type: "authorization_code",
    code,
    redirect_uri: pending.redirectUri,
    code_verifier: pending.verifier,
  });
  const config: McpOAuthConfig = {
    serverUrl: pending.serverUrl,
    tokenEndpoint: pending.tokenEndpoint,
    clientId: pending.clientId,
    clientSecret: pending.clientSecret,
    ...tokens,
  };
  const encryptedConfig = await encryptConfig(JSON.stringify(config), env.JWT_SECRET);

  if (pending.credentialId) {
    const existing = await getCredentialConfig(env.DB, pending.credentialId, userId);
    if (existing?.type === "mcp-oauth") {
      await updateCredential(env.DB, pending.credentialId, userId, { encryptedConfig });
      return { id: pending.credentialId, name: pending.name };
    }
  }
  const created = await insertCredential(env.DB, {
    userId,
    name: pending.name,
    type: "mcp-oauth",
    encryptedConfig,
  });
  return { id: created.id, name: pending.name };
}

// Returns a usable access token, refreshing (and saving the rotated refresh token) if needed.
export async function getMcpAccessToken(
  env: Env,
  userId: string,
  credentialId: string,
): Promise<{ serverUrl: string; accessToken: string }> {
  const load = async (): Promise<McpOAuthConfig> => {
    const row = await getCredentialConfig(env.DB, credentialId, userId);
    if (!row || row.type !== "mcp-oauth") {
      throw new Error(`MCP credential not found: ${credentialId}`);
    }
    return JSON.parse(await decryptConfig(row.encrypted_config, env.JWT_SECRET)) as McpOAuthConfig;
  };
  const fresh = (c: McpOAuthConfig) => !c.expiresAt || c.expiresAt > Date.now() + 60_000;

  for (let attempt = 0; attempt < 40; attempt++) {
    const config = await load();
    if (fresh(config)) return config;
    if (!config.refreshToken) throw new Error("MCP sign-in expired: reconnect the credential");

    if (await acquireRefreshLock(env.DB, credentialId, Date.now() + 30_000)) {
      try {
        const current = await load();
        if (fresh(current)) return current;
        const tokens = await requestTokens(current, {
          grant_type: "refresh_token",
          refresh_token: current.refreshToken!,
        });
        const next: McpOAuthConfig = {
          ...current,
          ...tokens,
          refreshToken: tokens.refreshToken ?? current.refreshToken,
        };
        await updateCredential(env.DB, credentialId, userId, {
          encryptedConfig: await encryptConfig(JSON.stringify(next), env.JWT_SECRET),
        });
        return next;
      } finally {
        await releaseRefreshLock(env.DB, credentialId);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Timed out waiting for another token refresh");
}
