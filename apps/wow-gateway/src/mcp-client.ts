export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpContentItem {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  resource?: { uri?: string; text?: string };
}

export interface McpCallToolResult {
  content?: McpContentItem[];
  isError?: boolean;
}

export interface McpClient {
  readonly serverName: string;
  initialize(timeoutMs?: number): Promise<void>;
  listTools(timeoutMs?: number): Promise<McpToolInfo[]>;
  callTool(name: string, args: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<McpCallToolResult>;
  close(): Promise<void>;
}

export interface StdioMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpMcpServerConfig {
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export function isHttpMcpConfig(cfg: McpServerConfig): cfg is HttpMcpServerConfig {
  return "url" in cfg && typeof cfg.url === "string" && cfg.url.length > 0;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export function createStdioMcpClient(
  serverName: string,
  config: StdioMcpServerConfig,
  log: (msg: string) => void = () => {},
): McpClient {
  const proc = Bun.spawn([config.command, ...(config.args ?? [])], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    cwd: config.cwd,
    env: { ...process.env, ...(config.env ?? {}) },
  });

  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  const rejectAll = (err: Error) => {
    for (const [id, item] of pending) {
      if (item.timer) clearTimeout(item.timer);
      pending.delete(id);
      item.reject(err);
    }
  };

  void (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) handleLine(line);
          idx = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) handleLine(tail);
    } catch (err) {
      if (!closed) log(`[MCP:${serverName}] stdout 读取异常: ${String(err)}`);
    } finally {
      if (!closed) {
        closed = true;
        rejectAll(new Error(`MCP 服务 ${serverName} 已退出`));
      }
    }
  })();

  void (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true }).trim();
        if (text) log(`[MCP:${serverName}:stderr] ${text}`);
      }
    } catch {
      // ignore stderr close errors
    }
  })();

  function handleLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const item = pending.get(msg.id);
    if (!item) return;
    pending.delete(msg.id);
    if (item.timer) clearTimeout(item.timer);
    if (msg.error) {
      item.reject(new Error(msg.error.message || `MCP 错误 ${msg.error.code ?? ""}`));
    } else {
      item.resolve(msg.result);
    }
  }

  function writeJson(payload: Record<string, unknown>): void {
    if (closed) throw new Error(`MCP 服务 ${serverName} 已关闭`);
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
    proc.stdin.flush();
  }

  function request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (closed) return Promise.reject(new Error(`MCP 服务 ${serverName} 已关闭`));
    if (options?.signal?.aborted) {
      return Promise.reject(new Error(`MCP 请求 ${method} 已取消`));
    }

    const id = nextId++;
    const timeoutMs = options?.timeoutMs ?? 10_000;

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanup();
        reject(new Error(`MCP 请求 ${method} 已取消`));
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!pending.has(id)) return;
              pending.delete(id);
              cleanup();
              reject(new Error(`MCP 请求 ${method} 超时 (${timeoutMs}ms)`));
            }, timeoutMs)
          : undefined;

      options?.signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      try {
        writeJson({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined && { params }),
        });
      } catch (err) {
        pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  return {
    serverName,
    async initialize(timeoutMs = 10_000) {
      await request(
        "initialize",
        {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "wow-realtime-voice", version: "0.1.0" },
        },
        { timeoutMs },
      );
      writeJson({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    async listTools(timeoutMs = 10_000) {
      const res = (await request("tools/list", {}, { timeoutMs })) as { tools?: McpToolInfo[] } | undefined;
      return Array.isArray(res?.tools) ? res.tools : [];
    },
    async callTool(name, args, options) {
      const res = await request(
        "tools/call",
        { name, arguments: (args ?? {}) as Record<string, unknown> },
        options,
      );
      return (res ?? {}) as McpCallToolResult;
    },
    async close() {
      if (closed) return;
      closed = true;
      rejectAll(new Error(`MCP 服务 ${serverName} 已关闭`));
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
      await proc.exited.catch(() => {});
    },
  };
}

export function createHttpMcpClient(serverName: string, config: HttpMcpServerConfig): McpClient {
  let nextId = 1;
  let sessionId: string | undefined;
  let closed = false;

  async function postJsonRpc(
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JsonRpcResponse | undefined> {
    if (closed) throw new Error(`MCP 服务 ${serverName} 已关闭`);
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal =
      options?.signal && timeoutSignal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : (options?.signal ?? timeoutSignal);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(config.headers ?? {}),
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    };

    const res = await fetch(config.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    });

    const newSessionId = res.headers.get("mcp-session-id");
    if (newSessionId) sessionId = newSessionId;

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP MCP ${serverName} 返回 ${res.status}: ${text}`);
    }

    if (res.status === 202 || res.status === 204) return undefined;

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const body = await res.text();
      return parseSseJsonRpc(body);
    }

    const text = await res.text();
    if (!text.trim()) return undefined;
    return JSON.parse(text) as JsonRpcResponse;
  }

  async function request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const id = nextId++;
    const msg = await postJsonRpc(
      { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) },
      options,
    );
    if (msg?.error) {
      throw new Error(msg.error.message || `MCP 错误 ${msg.error.code ?? ""}`);
    }
    return msg?.result;
  }

  return {
    serverName,
    async initialize(timeoutMs = 10_000) {
      await request(
        "initialize",
        {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "wow-realtime-voice", version: "0.1.0" },
        },
        { timeoutMs },
      );
      await postJsonRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { timeoutMs }).catch(() => {});
    },
    async listTools(timeoutMs = 10_000) {
      const res = (await request("tools/list", {}, { timeoutMs })) as { tools?: McpToolInfo[] } | undefined;
      return Array.isArray(res?.tools) ? res.tools : [];
    },
    async callTool(name, args, options) {
      const res = await request(
        "tools/call",
        { name, arguments: (args ?? {}) as Record<string, unknown> },
        options,
      );
      return (res ?? {}) as McpCallToolResult;
    },
    async close() {
      closed = true;
    },
  };
}

function parseSseJsonRpc(sseText: string): JsonRpcResponse | undefined {
  let last: JsonRpcResponse | undefined;
  for (const rawLine of sseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      last = JSON.parse(data) as JsonRpcResponse;
    } catch {
      // ignore non-JSON data events
    }
  }
  return last;
}
