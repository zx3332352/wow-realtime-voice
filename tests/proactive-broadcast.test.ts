import { afterEach, describe, expect, test } from "bun:test";
import type { Runtime } from "@voxengine/core";
import { startGateway, type Gateway } from "@voxengine/gateway";
import type { EngineEvent } from "@voxengine/protocol";
import { DOUBAO_REALTIME_FORMAT } from "@voxengine/providers/doubao";

const gateways: Gateway[] = [];

afterEach(async () => {
  while (gateways.length > 0) {
    await gateways.pop()!.stop();
  }
});

function createTextTestRuntime(onAudio?: () => void) {
  const pushedTexts: string[] = [];
  const runtime: Runtime = {
    name: "proactive-test",
    open(ctx) {
      return {
        capabilities: { liveTranscripts: true, tools: false, bargeIn: false },
        pushAudio() {
          onAudio?.();
        },
        pushText(text) {
          pushedTexts.push(text);
          queueMicrotask(() => {
            ctx.emit({ type: "reply.text", text });
            ctx.emit({
              type: "audio",
              frame: { format: DOUBAO_REALTIME_FORMAT, seq: 0, data: new Uint8Array([0xf8, 1, 2]) },
            });
            ctx.emit({ type: "reply.done" });
          });
        },
        endOfSpeech() {},
        interrupt() {},
        close() {},
      };
    },
  };
  return { runtime, pushedTexts };
}

async function openDevice(port: number, deviceId: string) {
  const json: Record<string, any>[] = [];
  const audio: Uint8Array[] = [];
  let closed = false;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/chat`, {
    headers: { "Device-Id": deviceId, "Protocol-Version": "1" },
  } as any);
  ws.binaryType = "arraybuffer";
  ws.onmessage = (e) => {
    if (typeof e.data === "string") json.push(JSON.parse(e.data));
    else audio.push(new Uint8Array(e.data));
  };
  ws.onclose = () => {
    closed = true;
  };
  await new Promise<void>((resolve) => (ws.onopen = () => resolve()));

  const waitFor = async (pred: () => boolean, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`超时；已收到: ${JSON.stringify(json)}`);
      await Bun.sleep(10);
    }
  };

  ws.send(
    JSON.stringify({
      type: "hello",
      version: 1,
      features: { mcp: false },
      transport: "websocket",
      audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
    }),
  );
  await waitFor(() => json.some((m) => m.type === "hello"));
  return { ws, json, audio, isClosed: () => closed, waitFor };
}

describe("魔兽事件主动播报（无静默开麦）", () => {
  test("type=text 主动播报：不接收上行音频，播完立即结束会话(done)并关闭 /chat", async () => {
    let audioPushed = 0;
    const { runtime, pushedTexts } = createTextTestRuntime(() => {
      audioPushed++;
    });
    const events: EngineEvent[] = [];
    const gateway = startGateway({
      port: 0,
      profile: { runtime, idleTimeoutMs: 30_000 },
      xiaozhi: { audioOut: DOUBAO_REALTIME_FORMAT },
    });
    gateways.push(gateway);
    gateway.engine.on((e) => events.push(e));

    const dev = await openDevice(gateway.port, "dev-proactive-text");
    dev.ws.send(JSON.stringify({ type: "text", text: "背包快满了，只剩2格空位" }));
    // 即使客户端意外发来上行音频帧，oneShot 会话也不得送给 Runtime
    dev.ws.send(new Uint8Array([0xf8, 9, 9]));

    await dev.waitFor(() => dev.isClosed());

    expect(pushedTexts).toEqual(["背包快满了，只剩2格空位"]);
    expect(audioPushed).toBe(0);
    expect(dev.json.some((m) => m.type === "tts" && m.state === "start")).toBe(true);
    expect(dev.json.some((m) => m.type === "tts" && m.state === "sentence_start" && m.text === "背包快满了，只剩2格空位")).toBe(true);
    expect(dev.json.some((m) => m.type === "tts" && m.state === "stop")).toBe(true);
    expect(dev.audio.length).toBeGreaterThanOrEqual(1);
    expect(events.find((e) => e.type === "session.ended")).toMatchObject({ reason: "done" });
  });

  test("兼容旧客户端 listen(start) + listen(detect)：剥离提示前缀、触发播报并立即结束会话", async () => {
    let audioPushed = 0;
    const { runtime, pushedTexts } = createTextTestRuntime(() => {
      audioPushed++;
    });
    const events: EngineEvent[] = [];
    const gateway = startGateway({
      port: 0,
      profile: { runtime, idleTimeoutMs: 30_000 },
      xiaozhi: { audioOut: DOUBAO_REALTIME_FORMAT },
    });
    gateways.push(gateway);
    gateway.engine.on((e) => events.push(e));

    const dev = await openDevice(gateway.port, "dev-proactive-legacy");
    dev.ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
    dev.ws.send(
      JSON.stringify({
        type: "listen",
        state: "detect",
        text: "基于以下事实简短回答一两句，不要空喊口号：任务「试炼」可交了",
      }),
    );
    dev.ws.send(new Uint8Array([0xf8, 7, 7]));

    await dev.waitFor(() => dev.isClosed());

    expect(pushedTexts).toEqual(["任务「试炼」可交了"]);
    expect(audioPushed).toBe(0);
    expect(dev.json.some((m) => m.type === "tts" && m.state === "stop")).toBe(true);
    expect(events.find((e) => e.type === "session.ended")).toMatchObject({ reason: "done" });
  });
});
