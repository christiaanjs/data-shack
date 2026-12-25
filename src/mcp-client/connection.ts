import { getCredentialConfig } from "../db/settings.ts";
import { decryptHttpConfig, resolveHttpHeaders } from "../http-config.ts";
import type { Env } from "../types.ts";
import { McpClient } from "./client.ts";
import { getMcpAccessToken } from "./oauth.ts";

// Connects to the MCP server behind a credential: either an OAuth sign-in (mcp-oauth), or an
// http credential whose base URL (plus optional path) is the server endpoint.
export async function connectMcp(
  env: Env,
  userId: string,
  credentialId: string,
  path = "/",
): Promise<McpClient> {
  const row = await getCredentialConfig(env.DB, credentialId, userId);
  if (!row) throw new Error(`Credential not found: ${credentialId}`);

  let client: McpClient;
  if (row.type === "mcp-oauth") {
    const { serverUrl, accessToken } = await getMcpAccessToken(env, userId, credentialId);
    client = new McpClient(serverUrl, { Authorization: `Bearer ${accessToken}` });
  } else if (row.type === "http") {
    const config = await decryptHttpConfig(row.encrypted_config, env.JWT_SECRET);
    if (!config) throw new Error(`Invalid HTTP config for credential: ${credentialId}`);
    const suffix = path === "/" || !path ? "" : `/${path.replace(/^\//, "")}`;
    const url = suffix ? config.baseUrl.replace(/\/$/, "") + suffix : config.baseUrl;
    client = new McpClient(url, await resolveHttpHeaders(config, { env, userId, credentialId }));
  } else {
    throw new Error(`Credential type '${row.type}' cannot be used for MCP`);
  }
  await client.connect();
  return client;
}
