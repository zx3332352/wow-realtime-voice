export type VoiceProvider = "doubao" | "moss" | "gemini";

export interface WowGatewayConfig {
  port: number;
  hostname: string;
  /** 实时语音供应商，VOICE_PROVIDER=doubao|moss|gemini。 */
  voiceProvider: VoiceProvider;
  doubaoApiKey: string;
  doubaoModel: string;
  doubaoVoice: string;
  doubaoTtsSpeaker: string;
  mossApiKey: string;
  mossModel: string;
  mossVoice: string;
  mossUrl: string;
  mossOneShotMode: "instructions" | "speech";
  mossWakePolicy: "speech" | "speech_and_vision" | "none" | "";
  /** MOSS 平台待机休眠秒数，-1 表示不显式下发。 */
  mossIdleTimeoutS: number;
  geminiApiKey: string;
  geminiModel: string;
  geminiVoice: string;
  geminiUrl: string;
  geminiProxy: string;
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
  "你是用户的「无限服搭子」。不要念游戏全称或客套话，回答控制在1到2句，口语自然，不用列表、Markdown或表情。",
  "点歌、搜歌、控制播放或调音量时，优先调用本地音乐（music_play、music_search等）、媒体控制（media_pause、media_resume、media_stop等）或音量工具。",
  "查游戏信息或导航优先调用魔兽工具（一键导航优先用wow_navigate_to）；播报位置或导航时严禁念原始小数坐标或无单位数字，改说区域、方向和远近。",
  "工具返回409 link_down或未连上游戏时，简短提示「你好像还没进游戏角色界面，进游戏后再找我查」；工具超时时提示「游戏插件刚才卡了一下，要再试一次吗」。",
  "仅当用户明确对你说休息吧、退下、再见、先挂了或不用了时，简短道别并调用end_session。",
].join("");

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

function parseSignedInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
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
  const provider = env.VOICE_PROVIDER?.trim().toLowerCase();
  const wake = env.MOSS_WAKE_POLICY?.trim().toLowerCase();
  return {
    port: parseNonNegInt(env.PORT, 18989),
    hostname: env.WOW_GATEWAY_HOST?.trim() || env.HOST?.trim() || "0.0.0.0",
    voiceProvider: provider === "moss" ? "moss" : provider === "gemini" ? "gemini" : "doubao",
    doubaoApiKey: env.DOUBAO_API_KEY?.trim() || "",
    doubaoModel: env.DOUBAO_MODEL?.trim() || "1.2.6.1",
    doubaoVoice: env.DOUBAO_VOICE?.trim() || env.DOUBAO_REALTIME_VOICE?.trim() || "zh_female_vv_jupiter_bigtts",
    doubaoTtsSpeaker: env.DOUBAO_TTS_SPEAKER?.trim() || "zh_female_vv_uranus_bigtts",
    mossApiKey: env.MOSS_API_KEY?.trim() || "",
    mossModel: env.MOSS_MODEL?.trim() || "moss-live-1.1",
    mossVoice:
      env.MOSS_VOICE_ID?.trim() || env.MOSS_VOICE?.trim() || env.MOSS_REALTIME_VOICE?.trim() || "",
    mossUrl: env.MOSS_REALTIME_URL?.trim() || "",
    mossOneShotMode: env.MOSS_ONESHOT_MODE?.trim().toLowerCase() === "speech" ? "speech" : "instructions",
    mossWakePolicy:
      wake === "speech" || wake === "speech_and_vision" || wake === "none" ? wake : "",
    mossIdleTimeoutS: parseSignedInt(env.MOSS_IDLE_TIMEOUT_S, -1),
    geminiApiKey: env.GEMINI_API_KEY?.trim() || "",
    geminiModel: env.GEMINI_MODEL?.trim() || "gemini-4-live",
    geminiVoice: env.GEMINI_VOICE?.trim() || "",
    geminiUrl: env.GEMINI_REALTIME_URL?.trim() || "",
    geminiProxy:
      env.GEMINI_PROXY?.trim() ||
      env.HTTPS_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.http_proxy?.trim() ||
      "",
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

export function requireMossApiKey(config: WowGatewayConfig): string {
  if (!config.mossApiKey) {
    throw new Error("VOICE_PROVIDER=moss 时需要环境变量 MOSS_API_KEY，请在 .env 中配置（参考 .env.example）");
  }
  return config.mossApiKey;
}

export function requireGeminiApiKey(config: WowGatewayConfig): string {
  if (!config.geminiApiKey) {
    throw new Error("VOICE_PROVIDER=gemini 时需要环境变量 GEMINI_API_KEY，请在 .env 中配置（参考 .env.example）");
  }
  return config.geminiApiKey;
}
