/**
 * Minimal MCP server/client over Streamable HTTP (JSON responses only, no SSE stream).
 * Implements: initialize, ping, tools/list, tools/call. Enough for an AI orchestrator
 * (Claude Code, Codex, …) to discover and call Hub and Node tools via `--mcp-config`.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpTool<C> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: any, ctx: C) => unknown | Promise<unknown>;
}

/** Expected, user-facing failure. Returned as an MCP tool result with isError=true. */
export class ToolError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

type JsonRpcId = string | number | null;

const ok = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** Returns the JSON-RPC response, or null for notifications (HTTP 202). */
export async function handleMcpRequest<C>(
  msg: any,
  tools: McpTool<C>[],
  ctx: C,
  serverName: string,
): Promise<object | null> {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  }
  if (msg.id === undefined) return null; // notification, e.g. notifications/initialized
  const id: JsonRpcId = msg.id;
  switch (msg.method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: '0.1.0' },
      });
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    case 'tools/call': {
      const tool = tools.find((t) => t.name === msg.params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(msg.params?.name)}`);
      try {
        const result = await tool.handler(msg.params?.arguments ?? {}, ctx);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { result } });
      } catch (err) {
        if (err instanceof ToolError) {
          const payload = { error: err.code, message: err.message };
          return ok(id, { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload });
        }
        throw err;
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export class McpCallError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class McpClient {
  url: string;
  token: string;
  private nextId = 1;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  async rpc(method: string, params?: unknown): Promise<any> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
    });
    if (!res.ok) throw new McpCallError(`http_${res.status}`, await res.text());
    const body = (await res.json()) as any;
    if (body.error) throw new McpCallError(`rpc_${body.error.code}`, body.error.message);
    return body.result;
  }

  async listTools(): Promise<string[]> {
    const r = await this.rpc('tools/list');
    return r.tools.map((t: { name: string }) => t.name);
  }

  /** Calls a tool and returns its result; throws McpCallError(code) when the tool reports isError. */
  async call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.isError) throw new McpCallError(r.structuredContent?.error ?? 'tool_error', r.structuredContent?.message ?? '');
    return r.structuredContent.result as T;
  }
}
