// Minimal MCP client for the Streamable HTTP transport: enough to list and call tools.

const PROTOCOL_VERSION = "2025-06-18";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

// Reads SSE events until the response with `id` arrives; servers may keep the stream open.
async function readSseResponse(res: Response, id: number): Promise<JsonRpcResponse> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? "\n\n" : value.replace(/\r/g, "");
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const data = buffer
          .slice(0, end)
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        buffer = buffer.slice(end + 2);
        if (data) {
          const message = JSON.parse(data) as JsonRpcResponse;
          if (message.id === id) return message;
        }
        end = buffer.indexOf("\n\n");
      }
      if (done) throw new Error("MCP server closed the stream without a response");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class McpClient {
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  private post(message: unknown): Promise<Response> {
    const headers = new Headers(this.headers);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
    if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
    return fetch(this.url, { method: "POST", headers, body: JSON.stringify(message) });
  }

  private async request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) throw new Error(`MCP ${method} failed: HTTP ${res.status} ${res.statusText}`);
    this.sessionId = res.headers.get("Mcp-Session-Id") ?? this.sessionId;
    const message = res.headers.get("Content-Type")?.includes("text/event-stream")
      ? await readSseResponse(res, id)
      : ((await res.json()) as JsonRpcResponse);
    if (message.error) throw new Error(`MCP ${method} failed: ${message.error.message}`);
    return message.result as T;
  }

  async connect(): Promise<void> {
    const result = await this.request<{ protocolVersion?: string }>("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "data-shack", version: "1.0.0" },
    });
    this.protocolVersion = result.protocolVersion ?? PROTOCOL_VERSION;
    const res = await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    await res.body?.cancel();
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.request<{ tools: McpTool[]; nextCursor?: string }>(
        "tools/list",
        cursor ? { cursor } : {},
      );
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    return this.request<McpToolResult>("tools/call", { name, arguments: args });
  }
}
