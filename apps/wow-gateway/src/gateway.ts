import type { Profile, Tool } from "@voxengine/core";
import { logEvents, startGateway, type Gateway } from "@voxengine/gateway";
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

  const tools: Tool[] = [...(options.mcpTools ?? []), eventRouter.createRecentEventsTool()];

  const profileFor = (): Profile => ({
    runtime: realtimeRuntime({ model }),
    instructions: buildSessionInstructions(config.instructions, eventRouter),
    tools,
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
