import { WORKER_BASE, authHeaders } from "./wb-api.ts";

interface Reply {
  code: string | null;
  state: string;
  error: string | null;
  scope: string | null;
}

// Signs in at a provider in a popup. The popup relays the authorisation code back here,
// and the exchange is done with our own credentials.
async function signInPopup(
  startPath: string,
  startBody: unknown,
  completePath: string,
): Promise<{ id: string }> {
  // Open before any await so popup blockers see the click.
  const popup = window.open("", "_blank", "popup,width=600,height=700");
  if (!popup) throw new Error("Popup blocked");
  const headers = { ...(await authHeaders()), "Content-Type": "application/json" };
  const start = await fetch(`${WORKER_BASE}${startPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(startBody),
  });
  const started = (await start.json()) as { authorization_url?: string; error?: string };
  if (!started.authorization_url) {
    popup.close();
    throw new Error(started.error ?? `Failed: ${start.status}`);
  }
  popup.location.href = started.authorization_url;

  const workerOrigin = new URL(WORKER_BASE || window.location.origin).origin;
  const reply = await new Promise<Reply>((resolve, reject) => {
    function cleanup() {
      window.removeEventListener("message", onMessage);
      clearInterval(timer);
    }
    function onMessage(e: MessageEvent) {
      if (e.origin !== workerOrigin || e.data?.type !== "mcp-oauth-callback") return;
      cleanup();
      resolve(e.data);
    }
    const timer = setInterval(() => {
      if (!popup.closed) return;
      // Let a message posted just before closing arrive first.
      setTimeout(() => {
        cleanup();
        reject(new Error("Sign-in window closed"));
      }, 500);
      clearInterval(timer);
    }, 500);
    window.addEventListener("message", onMessage);
  });
  if (!reply.code) throw new Error(`Sign-in failed: ${reply.error ?? "no code returned"}`);

  const done = await fetch(`${WORKER_BASE}${completePath}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      state: reply.state,
      code: reply.code,
      scope: reply.scope ?? undefined,
    }),
  });
  const result = (await done.json()) as { id?: string; error?: string };
  if (!result.id) throw new Error(result.error ?? `Failed: ${done.status}`);
  return { id: result.id };
}

export function connectMcpServer(opts: {
  name: string;
  url: string;
  credentialId?: string | null;
}): Promise<{ id: string }> {
  return signInPopup(
    "/api/mcp-connect",
    { name: opts.name, url: opts.url, credential_id: opts.credentialId ?? undefined },
    "/api/mcp-connect/complete",
  );
}

// For http credentials whose config has auth.authorize.
export function connectHttpCredential(credentialId: string): Promise<{ id: string }> {
  const base = `/api/credentials/${credentialId}/authorize`;
  return signInPopup(base, {}, `${base}/complete`);
}
