import type { Profile, Tool } from "@voxengine/core";
import { logEvents, startGateway, type Gateway } from "@voxengine/gateway";
import type { ToolSpec } from "@voxengine/protocol";
import type { RealtimeModel } from "@voxengine/providers";
import { DOUBAO_REALTIME_FORMAT, doubaoRealtime } from "@voxengine/providers/doubao";
import { realtimeRuntime } from "@voxengine/runtimes/realtime";
import { requireDoubaoApiKey, type WowGatewayConfig } from "./config.ts";
import { GameEventRouter, type GameEventInput, type StoredGameEvent } from "./events.ts";

export interface WowGatewayOptions {
  config: WowGatewayConfig;
  mcpTools?: Tool[];
  model?: RealtimeModel;
  onProactiveSpeak?: (event: StoredGameEvent) => void | Promise<void>;
  onLocalAlert?: (event: GameEventInput) => void | Promise<void>;
  log?: (line: string) => void;
}

export interface WowGatewayInstance {
  gateway: Gateway;
  port: number;
  eventRouter: GameEventRouter;
  stop(): Promise<void>;
}

export function buildSessionInstructions(baseInstructions: string, eventRouter: GameEventRouter): string {
  const recent = eventRouter.listContextEvents(5);
  if (recent.length === 0) return baseInstructions;
  const lines = recent.map((e) => `- [${e.kind}] ${e.summary}`).join("\n");
  return `${baseInstructions}\n\n[最近游戏事件上下文]\n${lines}`;
}

export function filterDeviceTools(tools: ToolSpec[]): ToolSpec[] {
  return tools
    .filter((spec) => spec.name.startsWith("music.") || spec.name.includes("volume") || spec.name.includes("audio_speaker"))
    .map((spec) => ({
      ...spec,
      name: spec.name.replaceAll(".", "_"),
    }));
}

export function createEndSessionTool(): Tool {
  return {
    name: "end_session",
    description:
      "仅当用户明确对你说休息吧、退下、再见、先挂了、不用了时调用，结束本次语音会话（不要在用户说自己在游戏里休息回蓝时误触发）。",
    parameters: { type: "object", properties: {} },
    async invoke() {
      return {
        content: "会话将在道别播报完成后自动结束。",
        media: {
          frames: (async function* () {})(),
          after: "end",
          title: "end_session",
        },
      };
    },
  };
}

export function createWowGateway(options: WowGatewayOptions): WowGatewayInstance {
  const { config } = options;
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));

  const model =
    options.model ??
    doubaoRealtime({
      apiKey: requireDoubaoApiKey(config),
      model: config.doubaoModel,
      voice: config.doubaoVoice,
      muteIdleMs: config.muteIdleMs,
    });

  const eventRouter = new GameEventRouter({
    localAlertUrl: config.localAlertUrl,
    eventToken: config.eventToken,
    onProactiveSpeak: options.onProactiveSpeak,
    onLocalAlert: options.onLocalAlert,
    log,
  });

  const tools: Tool[] = [...(options.mcpTools ?? []), eventRouter.createRecentEventsTool(), createEndSessionTool()];

  const profileFor = (): Profile => ({
    runtime: realtimeRuntime({ model }),
    instructions: buildSessionInstructions(config.instructions, eventRouter),
    tools,
    deviceTools: (rawDeviceTools) => {
      const selected = filterDeviceTools(rawDeviceTools);
      const schemaPayload = [
        ...tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })),
        ...selected.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })),
      ];
      const schemaBytes = Buffer.byteLength(JSON.stringify(schemaPayload), "utf8");
      log(`[session.create] serverTools=${tools.length} deviceTools=${selected.length} schemaBytes=${schemaBytes}`);
      return selected;
    },
    idleTimeoutMs: config.idleTimeoutMs,
    bargeIn: config.bargeIn,
  });

  const gateway = startGateway({
    port: config.port,
    hostname: config.hostname,
    profile: profileFor,
    xiaozhi: { audioOut: DOUBAO_REALTIME_FORMAT },
    fetch: (req) => eventRouter.handleHttp(req),
    sockets: {
      "/events/ws": eventRouter.createWsRoute(),
    },
    log,
  });

  logEvents(gateway.engine);

  return {
    gateway,
    port: gateway.port,
    eventRouter,
    async stop() {
      await gateway.stop();
    },
  };
}
