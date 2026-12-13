import { loadConfig } from "./config.ts";
import { createWowGateway } from "./gateway.ts";
import { createMcpBridge, loadMcpServersFromConfig, type McpBridge } from "./mcp-bridge.ts";

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

async function main() {
  const config = loadConfig();
  const servers = loadMcpServersFromConfig(config);
  let mcpBridge: McpBridge | undefined;

  if (Object.keys(servers).length > 0) {
    mcpBridge = await createMcpBridge(servers, { log });
    log(`[MCP] 已就绪：连接 ${mcpBridge.serverCount} 个服务，注册 ${mcpBridge.toolCount} 个工具`);
  } else {
    log("[MCP] 未配置本地 MCP 服务（可通过 WOW_MCP_CONFIG 或 WOW_MCP_PROXY_SCRIPT 启用）");
  }

  const instance = createWowGateway({
    config,
    mcpTools: mcpBridge?.tools ?? [],
    log,
  });

  log(`wow-realtime-voice 网关已启动：`);
  log(`  - 小智语音 WS: ws://${config.hostname}:${instance.port}/chat`);
  log(`  - 游戏事件 HTTP: http://${config.hostname}:${instance.port}/events`);
  log(`  - 游戏事件 WS:   ws://${config.hostname}:${instance.port}/events/ws`);
  log(`  - 健康检查:      http://${config.hostname}:${instance.port}/health`);
  log(
    config.voiceProvider === "moss"
      ? `  - MOSS 模型: ${config.mossModel} | 音色: ${config.mossVoice || "(默认)"} | idleTimeoutMs=${config.idleTimeoutMs} | bargeIn=${config.bargeIn}`
      : config.voiceProvider === "gemini"
        ? `  - Gemini 模型: ${config.geminiModel} | 音色: ${config.geminiVoice || "(默认)"} | proxy=${config.geminiProxy || "(直连)"} | idleTimeoutMs=${config.idleTimeoutMs} | bargeIn=${config.bargeIn}`
        : `  - 豆包模型: ${config.doubaoModel} | 音色: ${config.doubaoVoice} | idleTimeoutMs=${config.idleTimeoutMs} | muteIdleMs=${config.muteIdleMs} | bargeIn=${config.bargeIn}`,
  );

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("正在关闭 wow-realtime-voice 网关...");
    await instance.stop();
    await mcpBridge?.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[wow-gateway] 启动失败:", err);
    process.exit(1);
  });
}
