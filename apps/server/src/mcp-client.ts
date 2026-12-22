import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ErrorCode } from "@twiggy/contracts";

export class ToolCallError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ToolCallError";
    this.code = code;
    this.details = details;
  }
}

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Genie's only path to commerce mutations: a real Streamable HTTP MCP client
 * authenticated with the user's bearer token. No direct DB writes.
 */
export class McpToolClient {
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async connect(): Promise<void> {
    const url = new URL(`${this.baseUrl.replace(/\/+$/, "")}/mcp`);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: `Bearer ${this.token}` },
      },
    });
    const client = new Client({ name: "twiggy-genie-chat", version: "2.0.0" });
    await client.connect(transport);
    this.client = client;
    this.transport = transport;
  }

  async listTools(): Promise<ListedTool[]> {
    if (!this.client) await this.connect();
    const result = await this.client!.listTools();
    return (result.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
    }));
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!this.client) await this.connect();
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      result = await this.client!.callTool({ name, arguments: args });
    } catch (error) {
      throw new ToolCallError(
        "INTERNAL_ERROR",
        `Tool transport failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
    const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
    const textPart = content.find((part) => part.type === "text" && typeof part.text === "string");
    let payload: Record<string, unknown> = {};
    if (textPart?.text) {
      try {
        payload = JSON.parse(textPart.text) as Record<string, unknown>;
      } catch {
        throw new ToolCallError("INTERNAL_ERROR", "Tool returned an unreadable response");
      }
    }
    const isError = Boolean((result as { isError?: boolean }).isError) || payload.ok === false;
    if (isError) {
      const raw = (payload.error ?? {}) as {
        code?: ErrorCode;
        message?: string;
        details?: Record<string, unknown>;
      };
      throw new ToolCallError(
        raw.code ?? "INTERNAL_ERROR",
        raw.message ?? "Tool call failed",
        raw.details,
      );
    }
    return payload;
  }

  async close(): Promise<void> {
    try {
      await this.client?.close();
    } catch {
      // Closing a stateless client is best-effort.
    }
    this.client = null;
    this.transport = null;
  }
}
