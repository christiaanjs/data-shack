// Signing in from the web app for http credentials with an `auth.authorize` block: a standard
// authorisation-code flow whose refresh token is then rotated like any other.
import { decryptConfig, encryptConfig } from "./crypto.ts";
import { insertMcpOAuthState, takeMcpOAuthState } from "./db/mcp-oauth.ts";
import {
  type CredentialRef,
  type HttpConfig,
  resolveHeaderTemplates,
  saveRefreshToken,
  withRefreshLock,
} from "./http-config.ts";

const STATE_TTL_MS = 10 * 60 * 1000;

interface Pending {
  kind: "http";
  credentialId: string;
  redirectUri: string;
}

function signInSettings(config: HttpConfig) {
  const { auth, variables } = config;
  if (!auth?.authorize || !auth.rotate_variable) {
    throw new Error("This credential has no auth.authorize settings");
  }
  return { auth, authorize: auth.authorize, name: auth.rotate_variable, variables };
}

export async function startHttpAuthorize(
  config: HttpConfig,
  ref: CredentialRef,
  redirectUri: string,
): Promise<string> {
  const { auth, authorize, variables } = signInSettings(config);
  const clientId = resolveHeaderTemplates(auth.form ?? {}, variables).client_id;
  if (!clientId) throw new Error("auth.form needs a client_id, and its variable a value");

  const state = crypto.randomUUID();
  const pending: Pending = { kind: "http", credentialId: ref.credentialId, redirectUri };
  await insertMcpOAuthState(ref.env.DB, {
    state,
    userId: ref.userId,
    data: await encryptConfig(JSON.stringify(pending), ref.env.JWT_SECRET),
    expiresAt: Date.now() + STATE_TTL_MS,
  });

  const url = new URL(authorize.url);
  const params = {
    ...authorize.params,
    ...(authorize.scope ? { scope: authorize.scope } : {}),
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

const scopes = (text: string) => text.split(/[ ,]+/).filter(Boolean);

export async function completeHttpAuthorize(
  config: HttpConfig,
  ref: CredentialRef,
  reply: { state: string; code: string; scope?: string },
): Promise<void> {
  const { auth, authorize, name, variables } = signInSettings(config);
  const data = await takeMcpOAuthState(ref.env.DB, reply.state, ref.userId);
  const pending = data
    ? (JSON.parse(await decryptConfig(data, ref.env.JWT_SECRET)) as Pending)
    : null;
  if (pending?.kind !== "http" || pending.credentialId !== ref.credentialId) {
    throw new Error("Invalid or expired state");
  }

  // Some providers (Strava) let the person untick scopes, and say which were granted.
  if (reply.scope !== undefined && authorize.scope) {
    const granted = new Set(scopes(reply.scope));
    const missing = scopes(authorize.scope).filter((s) => !granted.has(s));
    if (missing.length > 0) {
      throw new Error(`Access was not granted: ${missing.join(", ")}. Connect again and allow it.`);
    }
  }

  // The refresh request's form, minus what only refreshing needs.
  const form = Object.fromEntries(
    Object.entries(auth.form ?? {}).filter(
      ([key, value]) => key !== "grant_type" && !value.includes(`{{${name}}}`),
    ),
  );
  await withRefreshLock(ref, async () => {
    const res = await fetch(auth.url, {
      method: "POST",
      headers: resolveHeaderTemplates(auth.headers, variables),
      body: new URLSearchParams({
        ...resolveHeaderTemplates(form, variables),
        grant_type: "authorization_code",
        code: reply.code,
        redirect_uri: pending.redirectUri,
      }),
    });
    if (!res.ok) throw new Error(`Token request failed: ${res.status} ${res.statusText}`);
    const body = (await res.json()) as { refresh_token?: unknown };
    if (typeof body.refresh_token !== "string" || !body.refresh_token) {
      throw new Error("The server returned no refresh token");
    }
    await saveRefreshToken(ref, variables[name] ?? "", body.refresh_token);
  });
}
