import { SELF, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { encryptConfig } from "../src/crypto.ts";
import { countPendingItems } from "../src/db/load-job-items.ts";
import { type LoadJob, getLoadJobById, insertLoadJob } from "../src/db/load-jobs.ts";
import { decryptHttpConfig, resolveHttpHeaders } from "../src/http-config.ts";
import { runHttpLoadJob } from "../src/loaders/http.ts";
import { parseToolResult, runMcpLoadJob } from "../src/loaders/mcp.ts";
import { getMcpAccessToken } from "../src/mcp-client/oauth.ts";

const USER_ID = "usr_test"; // DEV_USER_ID in vitest.config.ts
const AUTH = { "X-Dev-Token": "test-token", "Content-Type": "application/json" };

beforeAll(async () => {
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)")
    .bind(USER_ID, "mcp-source@example.com", Date.now())
    .run();
});

afterEach(() => vi.restoreAllMocks());

function mockFetch(handler: (url: URL, req: Request) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init as RequestInit);
    return handler(new URL(req.url), req);
  });
}

async function insertCredential(type: string, config: unknown): Promise<string> {
  const id = `cred_${crypto.randomUUID().replace(/-/g, "")}`;
  await env.DB.prepare(
    "INSERT INTO credentials (id, user_id, name, type, encrypted_config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      USER_ID,
      id,
      type,
      await encryptConfig(JSON.stringify(config), env.JWT_SECRET),
      Date.now(),
      Date.now(),
    )
    .run();
  return id;
}

async function makeJob(credentialId: string, overrides: Partial<LoadJob>): Promise<LoadJob> {
  const id = `sb_${crypto.randomUUID().replace(/-/g, "")}`;
  await env.DB.prepare(
    "INSERT INTO storage_backends (id, user_id, name, type, encrypted_config, created_at, updated_at) VALUES (?, ?, ?, 'r2-bound', ?, ?, ?)",
  )
    .bind(id, USER_ID, id, await encryptConfig("{}", env.JWT_SECRET), Date.now(), Date.now())
    .run();
  return {
    id: "lj_test",
    user_id: USER_ID,
    name: "test",
    credential_id: credentialId,
    storage_backend_id: id,
    table_name: "source_rows",
    table_path: "",
    http_path: "/",
    http_method: "GET",
    format: "ndjson",
    cron_schedule: "0 * * * *",
    next_run_at: null,
    last_run_at: null,
    last_error: null,
    enabled: 1,
    created_at: 0,
    updated_at: 0,
    date_range_config: null,
    pagination_config: null,
    source_type: "http",
    source_config: null,
    drain_at: null,
    ...overrides,
  };
}

async function readRows(uri: string): Promise<unknown[]> {
  const object = await env.R2.get(`users/${USER_ID}/${uri.replace("r2://r2-bound/", "")}`);
  const text = await object!.text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

// Per-item jobs keep their backlog against a stored job.
async function storedJob(credentialId: string, sourceConfig: string): Promise<LoadJob> {
  const { storage_backend_id } = await makeJob(credentialId, {});
  return insertLoadJob(env.DB, USER_ID, {
    name: "each",
    credential_id: credentialId,
    storage_backend_id,
    table_name: "item_rows",
    http_path: "/list",
    format: "ndjson",
    source_config: sourceConfig,
  });
}

const GARMIN_STYLE = {
  baseUrl: "https://api.example.com",
  headers: { Authorization: "Bearer {{access_token}}" },
  variables: { apiKey: "k123" },
  auth: { url: "https://api.example.com/token", headers: { Authorization: "ApiKey {{apiKey}}" } },
};

describe("HTTP credential token auth", () => {
  it("exchanges the key for a token, then pages by offset with date placeholders", async () => {
    const seen: string[] = [];
    mockFetch((url, req) => {
      if (url.pathname === "/token") {
        expect(req.method).toBe("POST");
        expect(req.headers.get("Authorization")).toBe("ApiKey k123");
        return Response.json({ access_token: "tok" });
      }
      expect(req.headers.get("Authorization")).toBe("Bearer tok");
      seen.push(url.pathname + url.search);
      return Response.json(url.searchParams.get("start") === "0" ? [{ n: 1 }, { n: 2 }] : []);
    });

    const cred = await insertCredential("http", GARMIN_STYLE);
    const job = await makeJob(cred, {
      http_path: "/activities/{from}/{to}",
      date_range_config: JSON.stringify({ format: "iso_date", lookback_days: 7 }),
      pagination_config: JSON.stringify({
        type: "offset",
        offset_param: "start",
        limit_param: "limit",
        limit: 2,
      }),
    });
    const { uri } = await runHttpLoadJob(job, env);

    expect(await readRows(uri)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^\/activities\/\d{4}-\d\d-\d\d\/\d{4}-\d\d-\d\d\?start=0&limit=2$/);
    expect(seen[1]).toContain("start=2");
  });

  it("saves a rotated refresh token and pages by page number", async () => {
    const sent: string[] = [];
    const pages: string[] = [];
    let issued = 0;
    mockFetch(async (url, req) => {
      if (url.pathname === "/token") {
        sent.push(new URLSearchParams(await req.text()).get("refresh_token")!);
        issued++;
        return Response.json({ access_token: "tok", refresh_token: `rotated-${issued}` });
      }
      pages.push(url.searchParams.get("page")!);
      // A short first page must not end the loop.
      return Response.json(url.searchParams.get("page") === "1" ? [{ n: 1 }] : []);
    });

    const config = {
      baseUrl: "https://api.example.com",
      headers: { Authorization: "Bearer {{access_token}}" },
      variables: { refreshToken: "seed-1" },
      auth: {
        url: "https://api.example.com/token",
        form: { grant_type: "refresh_token", refresh_token: "{{refreshToken}}" },
        rotate_variable: "refreshToken",
      },
    };
    const cred = await insertCredential("http", config);
    const job = await makeJob(cred, {
      http_path: "/activities",
      pagination_config: JSON.stringify({
        type: "page",
        page_param: "page",
        limit_param: "per_page",
        limit: 200,
      }),
    });
    const { uri } = await runHttpLoadJob(job, env);
    expect(await readRows(uri)).toEqual([{ n: 1 }]);
    expect(pages).toEqual(["1", "2"]);
    await runHttpLoadJob(job, env);

    // A token entered by hand replaces the saved one.
    const next = { ...config, variables: { refreshToken: "seed-2" } };
    await env.DB.prepare("UPDATE credentials SET encrypted_config = ? WHERE id = ?")
      .bind(await encryptConfig(JSON.stringify(next), env.JWT_SECRET), cred)
      .run();
    await runHttpLoadJob(job, env);
    expect(sent).toEqual(["seed-1", "rotated-1", "seed-2"]);
  });

  it("accepts a bare token, and never quotes an unreadable response", async () => {
    const config = (await decryptHttpConfig(
      await encryptConfig(JSON.stringify(GARMIN_STYLE), env.JWT_SECRET),
      env.JWT_SECRET,
    ))!;
    const ref = { env, userId: "usr_test", credentialId: "x" };

    mockFetch(() => new Response("eyJhbGciOi.payload-1.sig_2\n"));
    expect(await resolveHttpHeaders(config, ref)).toEqual({
      Authorization: "Bearer eyJhbGciOi.payload-1.sig_2",
    });

    mockFetch(() => new Response("<html>secret-value</html>"));
    const error = await resolveHttpHeaders(config, ref).catch((e: Error) => e.message);
    expect(error).toBe("Token response is neither JSON nor a bare token");
  });

  it("signs in from the web app, then refreshes with the saved token", async () => {
    const sent: URLSearchParams[] = [];
    mockFetch(async (url, req) => {
      if (url.pathname === "/token") {
        sent.push(new URLSearchParams(await req.text()));
        return Response.json({ access_token: "tok", refresh_token: `refresh-${sent.length}` });
      }
      return Response.json([]);
    });
    const cred = await insertCredential("http", {
      baseUrl: "https://api.example.com",
      headers: { Authorization: "Bearer {{access_token}}" },
      variables: { clientId: "42", clientSecret: "shh" },
      auth: {
        url: "https://api.example.com/token",
        form: {
          grant_type: "refresh_token",
          client_id: "{{clientId}}",
          client_secret: "{{clientSecret}}",
          refresh_token: "{{refreshToken}}",
        },
        rotate_variable: "refreshToken",
        authorize: {
          url: "https://provider.example.com/authorize",
          scope: "activity:read_all",
          params: { approval_prompt: "force" },
        },
      },
    });
    const job = await makeJob(cred, { http_path: "/a", format: "json" });
    await expect(runHttpLoadJob(job, env)).rejects.toThrow("Not signed in yet");

    const post = (path: string, body: unknown) =>
      SELF.fetch(`https://worker.test/api/credentials/${cred}/${path}`, {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(body),
      });
    const start = async () => {
      const res = await post("authorize", {});
      const { authorization_url } = (await res.json()) as { authorization_url: string };
      return new URL(authorization_url);
    };

    const url = await start();
    expect(url.searchParams.get("client_id")).toBe("42");
    expect(url.searchParams.get("scope")).toBe("activity:read_all");
    expect(url.searchParams.get("approval_prompt")).toBe("force");
    expect(url.searchParams.get("redirect_uri")).toBe("https://worker.test/connect/mcp/callback");
    expect(url.toString()).not.toContain("shh");

    const refused = await post("authorize/complete", {
      state: url.searchParams.get("state"),
      code: "c1",
      scope: "read",
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("activity:read_all");

    const state = (await start()).searchParams.get("state");
    const reply = { state, code: "c2", scope: "read,activity:read_all" };
    expect((await post("authorize/complete", reply)).status).toBe(200);
    expect((await post("authorize/complete", reply)).status).toBe(400); // single use
    expect(sent[0]!.get("grant_type")).toBe("authorization_code");
    expect(sent[0]!.get("code")).toBe("c2");
    expect(sent[0]!.get("client_secret")).toBe("shh");
    expect(sent[0]!.has("refresh_token")).toBe(false);

    await runHttpLoadJob(job, env);
    expect(sent[1]!.get("refresh_token")).toBe("refresh-1");
  });

  it("backfills in date windows, keeping the rows from each reply", async () => {
    const ranges: string[] = [];
    mockFetch((url) => {
      ranges.push(`${url.searchParams.get("startDate")}..${url.searchParams.get("endDate")}`);
      // The oldest window has nothing.
      if (ranges.length === 1) return new Response(null, { status: 204 });
      return Response.json({ data: [{ n: ranges.length }] });
    });
    const cred = await insertCredential("http", {
      baseUrl: "https://api.example.com",
      headers: {},
      variables: {},
    });
    const job = await makeJob(cred, {
      http_path: "/days",
      date_range_config: JSON.stringify({
        param_from: "startDate",
        param_to: "endDate",
        format: "iso_date",
        lookback_days: 7,
        window_days: 31,
      }),
      pagination_config: JSON.stringify({ type: "single", data_path: "data" }),
    });

    const { uri } = await runHttpLoadJob(
      job,
      { ...env, WINDOW_PAUSE_MS: "0" },
      { lookbackDays: 69 },
    );
    expect(await readRows(uri)).toEqual([{ n: 2 }, { n: 3 }]);
    expect(ranges).toHaveLength(3);
    const days = ranges.map((r) => r.split("..").map((d) => Date.parse(d) / 86_400_000));
    expect(days[0]![1]! - days[0]![0]!).toBe(30);
    expect(days[1]![0]).toBe(days[0]![1]! + 1); // no gap, no overlap
    expect(days[2]![1]! - days[0]![0]!).toBe(69);

    ranges.length = 0;
    await runHttpLoadJob(job, env);
    expect(ranges).toHaveLength(1);
  });

  it("waits out 429s from both the token endpoint and the API", async () => {
    const asked: string[] = [];
    mockFetch((url) => {
      asked.push(url.pathname);
      // Every first attempt is refused.
      if (asked.filter((p) => p === url.pathname).length === 1) {
        return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
      }
      return url.pathname === "/token" ? new Response("tok.en") : Response.json([{ n: 1 }]);
    });
    const cred = await insertCredential("http", GARMIN_STYLE);
    const job = await makeJob(cred, { http_path: "/a" });
    const { uri } = await runHttpLoadJob(job, env);
    expect(asked).toEqual(["/token", "/token", "/a", "/a"]);
    expect(await readRows(uri)).toHaveLength(1);
  });

  it("fetches each listed item once, in batches, stopping short of a rate limit", async () => {
    const asked: string[] = [];
    let used = 0;
    mockFetch((url) => {
      asked.push(url.pathname);
      if (url.pathname === "/token") return new Response("tok.en");
      if (url.pathname === "/list") return Response.json([{ id: 1 }, { id: 2 }, { id: 3 }]);
      const headers = { "X-ReadRateLimit-Limit": "100,1000", "X-ReadRateLimit-Usage": `${used},1` };
      // No streams for item 2.
      if (url.pathname === "/items/2/streams") return new Response(null, { status: 404, headers });
      return Response.json({ path: url.pathname }, { headers });
    });
    const cred = await insertCredential("http", GARMIN_STYLE);
    const each = {
      requests: { detail: "/items/{id}", streams: "/items/{id}/streams" },
      batch_size: 2,
      interval_minutes: 30,
    };
    const job = await storedJob(cred, JSON.stringify({ each }));

    const first = await runHttpLoadJob(job, env);
    expect(first.followUp).toEqual({ delaySeconds: 1800 });
    const rows = (await readRows(first.uri)) as { id: string; streams: unknown }[];
    expect(rows.map((r) => r.id)).toEqual(["3", "2"]);
    expect(rows[1]!.streams).toBeNull();

    // A scheduled run while the follow-up is queued lists again but doesn't queue another.
    asked.length = 0;
    used = 96;
    const later = await getLoadJobById(env.DB, job.id);
    const second = await runHttpLoadJob(later!, env);
    expect(asked).toContain("/list");
    expect(asked).toContain("/items/1");
    expect(asked).not.toContain("/items/3");
    expect(second.followUp).toBeUndefined();

    // Nothing left: a follow-up run neither lists nor writes.
    asked.length = 0;
    const third = await runHttpLoadJob(later!, env, { drain: true });
    expect(asked).toEqual(["/token"]);
    expect(third).toEqual({ uri: "", triggeredJobIds: [] });
  });

  it("stops a batch at a 429 and leaves the rest pending", async () => {
    mockFetch((url) => {
      if (url.pathname === "/token") return new Response("tok.en");
      if (url.pathname === "/list") return Response.json([{ id: 1 }, { id: 2 }]);
      return new Response(null, { status: 429 });
    });
    const cred = await insertCredential("http", GARMIN_STYLE);
    const source = JSON.stringify({ each: { requests: { detail: "/items/{id}" } } });
    const job = await storedJob(cred, source);
    const result = await runHttpLoadJob(job, env);
    expect(result).toEqual({ uri: "", triggeredJobIds: [], followUp: { delaySeconds: 7200 } });
    expect(await countPendingItems(env.DB, job.id)).toBe(2);
  });

  it("keeps each day's whole reply as a row", async () => {
    mockFetch((url) =>
      url.pathname === "/token"
        ? new Response("tok.en")
        : Response.json({ day: url.searchParams.get("date") }),
    );
    const cred = await insertCredential("http", GARMIN_STYLE);
    const job = await makeJob(cred, {
      http_path: "/hr?date={from}",
      date_range_config: JSON.stringify({ lookback_days: 2, format: "iso_date", window_days: 1 }),
      pagination_config: JSON.stringify({ type: "single", data_path: "$" }),
    });
    const { uri } = await runHttpLoadJob(job, { ...env, WINDOW_PAUSE_MS: "0" });
    const rows = (await readRows(uri)) as { day: string }[];
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.day)).size).toBe(3);
  });

  it("loads a 204 reply as no rows", async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    const cred = await insertCredential("http", {
      baseUrl: "https://api.example.com",
      headers: {},
      variables: {},
    });
    const job = await makeJob(cred, { http_path: "/hrv", format: "json" });
    const { uri } = await runHttpLoadJob(job, env);
    expect(await readRows(uri)).toEqual([[]]); // one line holding an empty array
  });

  it("names the response fields when the token field is missing", async () => {
    mockFetch(() => Response.json({ accessToken: "secret-value" }));
    const config = await decryptHttpConfig(
      await encryptConfig(JSON.stringify(GARMIN_STYLE), env.JWT_SECRET),
      env.JWT_SECRET,
    );
    const error = await resolveHttpHeaders(config!, {
      env,
      userId: "usr_test",
      credentialId: "x",
    }).catch((e: Error) => e.message);
    expect(error).toContain("fields: accessToken");
    expect(error).not.toContain("secret-value");
  });

  it("rejects a non-https token URL", async () => {
    const encrypted = await encryptConfig(
      JSON.stringify({ ...GARMIN_STYLE, auth: { url: "http://api.example.com/token" } }),
      env.JWT_SECRET,
    );
    expect(await decryptHttpConfig(encrypted, env.JWT_SECRET)).toBeNull();
  });
});

// A tiny Streamable HTTP MCP server: SSE for tool calls, JSON for the rest.
async function mcpServer(req: Request, pages: Record<string, unknown>): Promise<Response> {
  const msg = (await req.json()) as {
    id?: number;
    method: string;
    params: { arguments: { cursor?: string; since?: string } };
  };
  if (msg.method === "initialize") {
    return Response.json(
      { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } },
      { headers: { "Mcp-Session-Id": "s1" } },
    );
  }
  expect(req.headers.get("Mcp-Session-Id")).toBe("s1");
  if (msg.id === undefined) return new Response(null, { status: 202 });
  expect(msg.params.arguments.since).toMatch(/^\d{4}-\d\d-\d\d$/);
  const page = pages[msg.params.arguments.cursor ?? "first"];
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id,
    result: { content: [{ type: "text", text: JSON.stringify(page) }] },
  });
  return new Response(`event: message\ndata: ${body}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("mcp load jobs", () => {
  const sourceConfig = JSON.stringify({
    tool: "food_log_get",
    arguments: { since: "{from}" },
    data_path: "items",
    pagination: { cursor_argument: "cursor", cursor_path: "next" },
  });
  const dateRange = JSON.stringify({ format: "iso_date", lookback_days: 3 });

  it("calls the tool page by page and writes the rows", async () => {
    mockFetch((_url, req) =>
      mcpServer(req, { first: { items: [{ a: 1 }], next: "p2" }, p2: { items: [{ a: 2 }] } }),
    );
    const cred = await insertCredential("http", { baseUrl: "https://mcp.example.com/mcp" });
    const job = await makeJob(cred, {
      source_type: "mcp",
      source_config: sourceConfig,
      date_range_config: dateRange,
    });
    const { uri } = await runMcpLoadJob(job, env);
    expect(await readRows(uri)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("commits an empty file when there are no rows", async () => {
    mockFetch((_url, req) => mcpServer(req, { first: { items: [] } }));
    const cred = await insertCredential("http", { baseUrl: "https://mcp.example.com/mcp" });
    const job = await makeJob(cred, {
      source_type: "mcp",
      source_config: sourceConfig,
      date_range_config: dateRange,
    });
    const { uri } = await runMcpLoadJob(job, env);
    expect(await readRows(uri)).toEqual([]);
  });

  it("surfaces tool errors and non-JSON results", () => {
    const text = (t: string) => [{ type: "text", text: t }];
    expect(() => parseToolResult("t", { isError: true, content: text("boom") })).toThrow("boom");
    expect(() => parseToolResult("t", { content: text("some prose") })).toThrow("JSON");
    expect(parseToolResult("t", { structuredContent: { x: 1 } })).toEqual({ x: 1 });
  });
});

describe("MCP OAuth connect", () => {
  function oauthServer(refreshCalls: string[]) {
    return async (url: URL, req: Request) => {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ authorization_servers: ["https://auth.example.com"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          registration_endpoint: "https://auth.example.com/register",
        });
      }
      if (url.pathname === "/register") return Response.json({ client_id: "client1" });
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "refresh_token") {
          refreshCalls.push(form.get("refresh_token")!);
          return Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 });
        }
        expect(form.get("code_verifier")).toBeTruthy();
        return Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 1 });
      }
      return new Response("nope", { status: 404 });
    };
  }

  it("connects, hides tokens, and refreshes a rotating token once", async () => {
    const refreshCalls: string[] = [];
    mockFetch(oauthServer(refreshCalls));

    const start = await SELF.fetch("https://worker.test/api/mcp-connect", {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ name: "grocery", url: "https://mcp.example.com/mcp" }),
    });
    const { authorization_url } = (await start.json()) as { authorization_url: string };
    const authorize = new URL(authorization_url);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authorize.searchParams.get("state")!;

    const complete = () =>
      SELF.fetch("https://worker.test/api/mcp-connect/complete", {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify({ state, code: "c1" }),
      });
    const done = await complete();
    expect(done.status).toBe(201);
    const { id } = (await done.json()) as { id: string };
    expect((await complete()).status).toBe(400); // state is single use

    const shown = await SELF.fetch(`https://worker.test/api/credentials/${id}`, {
      headers: AUTH,
    });
    expect(((await shown.json()) as { config: unknown }).config).toEqual({
      serverUrl: "https://mcp.example.com/mcp",
    });

    // The first token is about to expire: concurrent jobs must share one refresh.
    const tokens = await Promise.all([
      getMcpAccessToken(env, USER_ID, id),
      getMcpAccessToken(env, USER_ID, id),
    ]);
    expect(tokens.map((t) => t.accessToken)).toEqual(["a2", "a2"]);
    expect(refreshCalls).toEqual(["r1"]);
  });

  it("discovers a path-based issuer and reports a refused registration", async () => {
    const asked: string[] = [];
    mockFetch((url) => {
      asked.push(url.pathname);
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json({ authorization_servers: ["https://www.example.com/mcp-issuer"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/mcp-issuer") {
        return Response.json({
          authorization_endpoint: "https://www.example.com/authorize",
          token_endpoint: "https://www.example.com/token",
          registration_endpoint: "https://www.example.com/register",
        });
      }
      if (url.pathname === "/register") {
        return Response.json({ error_description: "Unable to register client" }, { status: 400 });
      }
      return new Response("Forbidden", { status: 403 });
    });
    const res = await SELF.fetch("https://worker.test/api/mcp-connect", {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ name: "strava", url: "https://mcp.example.com/mcp" }),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("Unable to register client");
    expect(asked).toContain("/.well-known/oauth-authorization-server/mcp-issuer");
  });

  it("does not let another user's state be completed", async () => {
    await env.DB.prepare(
      "INSERT INTO mcp_oauth_states (state, user_id, data, expires_at) VALUES ('other', 'usr_someone_else', 'x', ?)",
    )
      .bind(Date.now() + 60_000)
      .run();
    const res = await SELF.fetch("https://worker.test/api/mcp-connect/complete", {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ state: "other", code: "c" }),
    });
    expect(res.status).toBe(400);
  });

  it("escapes the callback parameters", async () => {
    const res = await SELF.fetch(
      "https://worker.test/connect/mcp/callback?state=x&code=%3C/script%3E%3Cscript%3Ealert(1)",
    );
    expect(await res.text()).not.toContain("<script>alert");
  });
});
