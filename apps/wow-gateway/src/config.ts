export interface WowGatewayConfig {
  port: number;
  hostname: string;
  doubaoApiKey: string;
  doubaoModel: string;
  doubaoVoice: string;
  doubaoTtsSpeaker: string;
  idleTimeoutMs: number;
  muteIdleMs: number;
  bargeIn: boolean;
  instructions: string;
  mcpConfigPath: string;
  mcpProxyScript: string;
  wuxianExe: string;
  mcpWhitelistPath: string;
  localAlertUrl: string;
  eventToken: string;
}

export const DEFAULT_WOW_INSTRUCTIONS = [
  "你是《魔兽世界：无限度》的实时语音搭子，性格机灵、陪玩感强。",
  "回答口语化、简短自然，一两句话说完，不要用列表、Markdown 或表情符号。",
  "需要查询角色、位置、任务、背包、掉落、攻略或设置导航点时，优先调用已注册的魔兽世界工具，基于工具结果回答。",
].join("");

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "0" || norm === "false" || norm === "off" || norm === "no") return false;
  if (norm === "1" || norm === "true" || norm === "on" || norm === "yes") return true;
  return fallback;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): WowGatewayConfig {
  const port = parseNonNegInt(env.PORT, 18989);
  return {
    port: port > 0 ? port : 18989,
    hostname: env.WOW_GATEWAY_HOST?.trim() || env.HOST?.trim() || "0.0.0.0",
    doubaoApiKey: env.DOUBAO_API_KEY?.trim() || "",
    doubaoModel: env.DOUBAO_MODEL?.trim() || "1.2.6.1",
    doubaoVoice: env.DOUBAO_VOICE?.trim() || env.DOUBAO_REALTIME_VOICE?.trim() || "zh_female_vv_jupiter_bigtts",
    doubaoTtsSpeaker: env.DOUBAO_TTS_SPEAKER?.trim() || "zh_female_vv_uranus_bigtts",
    idleTimeoutMs: parseNonNegInt(env.IDLE_TIMEOUT_MS, 30_000),
    muteIdleMs: parseNonNegInt(env.MUTE_IDLE_MS, 800),
    bargeIn: parseBool(env.BARGE_IN, true),
    instructions: env.INSTRUCTIONS?.trim() || DEFAULT_WOW_INSTRUCTIONS,
    mcpConfigPath: env.WOW_MCP_CONFIG?.trim() || "",
    mcpProxyScript: env.WOW_MCP_PROXY_SCRIPT?.trim() || "",
    wuxianExe: env.WUXIAN_EXE?.trim() || "",
    mcpWhitelistPath: env.WOW_MCP_WHITELIST?.trim() || "",
    localAlertUrl: env.WOW_LOCAL_ALERT_URL?.trim() || "http://127.0.0.1:18765/alert",
    eventToken: env.WOW_EVENT_TOKEN?.trim() || "",
  };
}

export function requireDoubaoApiKey(config: WowGatewayConfig): string {
  if (!config.doubaoApiKey) {
    throw new Error("缺少环境变量 DOUBAO_API_KEY，请在 .env 中配置（参考 .env.example）");
  }
  return config.doubaoApiKey;
}
