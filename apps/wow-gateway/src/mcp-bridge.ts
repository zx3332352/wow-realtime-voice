import fs from "node:fs";
import type { Tool } from "@voxengine/core";
import type { WowGatewayConfig } from "./config.ts";
import {
  createHttpMcpClient,
  createStdioMcpClient,
  isHttpMcpConfig,
  type McpCallToolResult,
  type McpClient,
  type McpServerConfig,
  type McpToolInfo,
} from "./mcp-client.ts";

export interface McpBridge {
  readonly tools: Tool[];
  readonly serverCount: number;
  readonly toolCount: number;
  close(): Promise<void>;
}

export interface McpBridgeOptions {
  defaultTimeoutMs?: number;
  snapTimeoutMs?: number;
  maxResultChars?: number;
  log?: (msg: string) => void;
  clientFactory?: (serverName: string, config: McpServerConfig) => McpClient;
}

export function loadMcpServersFromConfig(config: WowGatewayConfig): Record<string, McpServerConfig> {
  if (config.mcpConfigPath) {
    const raw = fs.readFileSync(config.mcpConfigPath, "utf-8");
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, McpServerConfig> } | Record<string, McpServerConfig>;
    if ("mcpServers" in parsed && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      return parsed.mcpServers as Record<string, McpServerConfig>;
    }
    return parsed as Record<string, McpServerConfig>;
  }

  if (config.mcpProxyScript) {
    const env: Record<string, string> = {};
    if (config.wuxianExe) env.WUXIAN_EXE = config.wuxianExe;
    if (config.mcpWhitelistPath) env.WUXIAN_MCP_WHITELIST = config.mcpWhitelistPath;
    return {
      wuxian: {
        command: "node",
        args: [config.mcpProxyScript],
        env,
      },
    };
  }

  if (config.wuxianExe) {
    return {
      wuxian: {
        command: config.wuxianExe,
        args: ["mcp"],
      },
    };
  }

  return {};
}

export function formatMcpResult(result: McpCallToolResult, maxChars = 4000): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push("[图片内容已省略]");
    } else if (item.type === "resource" && item.resource) {
      parts.push(item.resource.text ?? `[资源: ${item.resource.uri ?? "unknown"}]`);
    }
  }
  const joined = parts.join("\n").trim() || (result.isError ? "工具执行失败" : "执行成功");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n...[已截断，共 ${joined.length} 字]`;
}

export function mcpToolToVoxTool(
  client: McpClient,
  spec: McpToolInfo,
  exposedName: string,
  options: { timeoutMs: number; maxResultChars: number },
): Tool {
  return {
    name: exposedName,
    description: spec.description || spec.name,
    parameters: spec.inputSchema ?? { type: "object", properties: {} },
    timeoutMs: options.timeoutMs,
    async invoke(args, ctx) {
      const result = await client.callTool(spec.name, args, {
        timeoutMs: options.timeoutMs,
        signal: ctx.signal,
      });
      const text = formatMcpResult(result, options.maxResultChars);
      if (result.isError) {
        throw new Error(text);
      }
      return text;
    },
  };
}

export async function createMcpBridge(
  servers: Record<string, McpServerConfig>,
  options: McpBridgeOptions = {},
): Promise<McpBridge> {
  const log = options.log ?? (() => {});
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
  const snapTimeoutMs = options.snapTimeoutMs ?? 15_000;
  const maxResultChars = options.maxResultChars ?? 4000;
  const makeClient =
    options.clientFactory ??
    ((name, cfg) => (isHttpMcpConfig(cfg) ? createHttpMcpClient(name, cfg) : createStdioMcpClient(name, cfg, log)));

  const clients: McpClient[] = [];
  const tools: Tool[] = [];
  const usedNames = new Set<string>();

  for (const [serverName, serverConfig] of Object.entries(servers)) {
    const client = makeClient(serverName, serverConfig);
    try {
      await client.initialize(defaultTimeoutMs);
      const list = await client.listTools(defaultTimeoutMs);
      clients.push(client);
      for (const spec of list) {
        let exposedName = spec.name;
        if (usedNames.has(exposedName)) {
          exposedName = `${serverName}_${spec.name}`;
        }
        usedNames.add(exposedName);
        const timeoutMs = spec.name === "snap" ? snapTimeoutMs : defaultTimeoutMs;
        tools.push(mcpToolToVoxTool(client, spec, exposedName, { timeoutMs, maxResultChars }));
      }
      log(`[MCP:${serverName}] 已连接并注册 ${list.length} 个工具`);
    } catch (err) {
      log(`[MCP:${serverName}] 初始化失败，已跳过: ${err instanceof Error ? err.message : String(err)}`);
      await client.close().catch(() => {});
    }
  }

  return {
    tools,
    serverCount: clients.length,
    toolCount: tools.length,
    async close() {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
    },
  };
}
