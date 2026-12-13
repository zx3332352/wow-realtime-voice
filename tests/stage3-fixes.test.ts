import { afterEach, describe, expect, test } from "bun:test";
import { XiaozhiConnection, type XiaozhiSocket } from "@voxengine/adapters/xiaozhi";
import { createEngine, type Runtime, type RuntimeTool } from "@voxengine/core";
import { startGateway, type Gateway } from "@voxengine/gateway";
import type { EngineEvent, Uplink } from "@voxengine/protocol";
import type { RealtimeEvent, RealtimeModel, RealtimeOptions } from "@voxengine/providers";
import { DOUBAO_REALTIME_FORMAT, doubaoRealtime, type SocketHandlers } from "@voxengine/providers/doubao";
import { realtimeRuntime } from "@voxengine/runtimes/realtime";
import { loadConfig } from "../apps/wow-gateway/src/config.ts";
import { createWowGateway, filterDeviceTools } from "../apps/wow-gateway/src/gateway.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("阶段3修复单元测试", () => {
  test("1. XiaozhiConnection 等待 mcp.listTools() 就绪并缓冲期间的 listen/audio", async () => {
    let capturedTools: RuntimeTool[] = [];
    const receivedFrames: number[] = [];
    const runtime: Runtime = {
      name: "capture",
      open(ctx) {
        capturedTools = ctx.tools;
        return {
          capabilities: { liveTranscripts: true, tools: true, bargeIn: true },
          pushAudio(frame) {
            receivedFrames.push(frame.data[1]!);
          },
          pushText() {},
          endOfSpeech() {},
          interrupt() {},
          close() {},
        };
      },
    };

    const gateway = startGateway({ port: 0, profile: { runtime } });
    cleanups.push(() => gateway.stop());

    const sentJson: Record<string, any>[] = [];
    let closed = false;
    const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/chat`, {
      headers: { "Device-Id": "dev-mcp-race", "Protocol-Version": "1" },
    } as any);
    ws.onmessage = (e) => {
      if (typeof e.data === "string") sentJson.push(JSON.parse(e.data));
    };
    ws.onclose = () => {
      closed = true;
    };
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));

    // 1) hello 声明支持 mcp
    ws.send(
      JSON.stringify({
        type: "hello",
        version: 1,
        features: { mcp: true },
        transport: "websocket",
        audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
      }),
    );

    // 2) 模拟 py-xiaozhi 在 MCP tools/list 返回前（3ms 内）立即发送 listen:start 和首帧音频
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
    ws.send(new Uint8Array([0xf8, 11]));
    ws.send(new Uint8Array([0xf8, 22]));

    // 等待 initialize 请求发出并应答
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const timer = setInterval(() => {
        const init = sentJson.find((m) => m.type === "mcp" && m.payload?.method === "initialize");
        if (init) {
          clearInterval(timer);
          ws.send(JSON.stringify({ type: "mcp", payload: { jsonrpc: "2.0", id: init.payload.id, result: {} } }));
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("未收到 initialize"));
        }
      }, 5);
    });

    // 此时 tools/list 尚未返回，会话不应提前打开
    expect(capturedTools).toEqual([]);

    // 等待 tools/list 请求并应答
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const timer = setInterval(() => {
        const list = sentJson.find((m) => m.type === "mcp" && m.payload?.method === "tools/list");
        if (list) {
          clearInterval(timer);
          ws.send(
            JSON.stringify({
              type: "mcp",
              payload: {
                jsonrpc: "2.0",
                id: list.payload.id,
                result: {
                  tools: [{ name: "music.play", description: "播歌", inputSchema: { type: "object" } }],
                },
              },
            }),
          );
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("未收到 tools/list"));
        }
      }, 5);
    });

    await Bun.sleep(30);
    // MCP 就绪后才打开会话，deviceTools 完整且缓冲的音频帧按顺序投递
    expect(capturedTools.map((t) => t.name)).toEqual(["music.play"]);
    expect(receivedFrames).toEqual([11, 22]);
    expect(closed).toBe(false);
    ws.close();
  });

  test("1b. XiaozhiConnection 等待 MCP 超时后兜底放行缓冲消息", async () => {
    const engine = createEngine({ profile: { runtime: { name: "noop", open: () => ({ capabilities: { liveTranscripts: true, tools: true, bargeIn: true }, pushAudio() {}, pushText() {}, endOfSpeech() {}, interrupt() {}, close() {} }) } } });
    const received: Uplink[] = [];
    const origConnect = engine.connect.bind(engine);
    engine.connect = (onDownlink) => {
      const link = origConnect(onDownlink);
      const origSend = link.send.bind(link);
      link.send = (msg) => {
        received.push(msg);
        origSend(msg);
      };
      return link;
    };

    const socket: XiaozhiSocket = { send() {}, close() {} };
    const conn = new XiaozhiConnection(
      engine,
      socket,
      { deviceId: "dev-timeout", version: 1 },
      { mcpReadyTimeoutMs: 50, mcpTimeoutMs: 200 },
    );

    conn.receive(
      JSON.stringify({
        type: "hello",
        version: 1,
        features: { mcp: true },
        transport: "websocket",
        audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
      }),
    );
    conn.receive(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
    conn.receive(new Uint8Array([0xf8, 99]));

    // 超时前还未投递 session.start / audio.in
    expect(received.some((m) => m.type === "session.start")).toBe(false);

    await Bun.sleep(80);
    // 超时后自动放行
    expect(received.map((m) => m.type)).toEqual(["terminal.hello", "session.start", "audio.in"]);
    conn.close();
  });

  test("2. gateway.ts deviceTools 白名单过滤 + 点号下划线映射调用还原", async () => {
    const filtered = filterDeviceTools([
      { name: "music.play", description: "play", parameters: {} },
      { name: "music.search", description: "search", parameters: {} },
      { name: "media.pause", description: "pause", parameters: {} },
      { name: "media.resume", description: "resume", parameters: {} },
      { name: "media.stop", description: "stop", parameters: {} },
      { name: "media.seek", description: "seek", parameters: {} },
      { name: "media.get_status", description: "media status", parameters: {} },
      { name: "self.audio_speaker.set_volume", description: "vol", parameters: {} },
      { name: "self.audio_speaker.get_status", description: "status", parameters: {} },
      { name: "self.screen.set_brightness", description: "redundant", parameters: {} },
    ]);
    expect(filtered.map((t) => t.name)).toEqual([
      "music_play",
      "music_search",
      "media_pause",
      "media_resume",
      "media_stop",
      "media_seek",
      "media_get_status",
      "self_audio_speaker_set_volume",
      "self_audio_speaker_get_status",
    ]);

    let capturedOptions: RealtimeOptions | undefined;
    let emitEvent: ((e: RealtimeEvent) => void) | undefined;
    const logs: string[] = [];
    const fakeModel: RealtimeModel = {
      name: "fake-doubao",
      format: DOUBAO_REALTIME_FORMAT,
      liveTranscripts: true,
      connect(options, emit) {
        capturedOptions = options;
        emitEvent = emit;
        return {
          pushAudio() {},
          commit: () => true,
          cancel() {},
          submitToolResults() {},
          close() {},
        };
      },
    };

    const gw = createWowGateway({
      config: loadConfig({ PORT: "0", DOUBAO_API_KEY: "secret-key-never-logged" }),
      model: fakeModel,
      log: (line) => logs.push(line),
    });
    cleanups.push(() => gw.stop());

    const sentJson: Record<string, any>[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/chat`, {
      headers: { "Device-Id": "dev-map", "Protocol-Version": "1" },
    } as any);
    ws.onmessage = (e) => {
      if (typeof e.data === "string") sentJson.push(JSON.parse(e.data));
    };
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));

    ws.send(
      JSON.stringify({
        type: "hello",
        version: 1,
        features: { mcp: true },
        transport: "websocket",
        audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
      }),
    );

    // 应答 initialize 与 tools/list
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        const init = sentJson.find((m) => m.type === "mcp" && m.payload?.method === "initialize");
        if (init) {
          clearInterval(t);
          ws.send(JSON.stringify({ type: "mcp", payload: { jsonrpc: "2.0", id: init.payload.id, result: {} } }));
          resolve();
        }
      }, 5);
    });
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        const list = sentJson.find((m) => m.type === "mcp" && m.payload?.method === "tools/list");
        if (list) {
          clearInterval(t);
          ws.send(
            JSON.stringify({
              type: "mcp",
              payload: {
                jsonrpc: "2.0",
                id: list.payload.id,
                result: {
                  tools: [
                    { name: "music.play", description: "播歌", inputSchema: { type: "object" } },
                    { name: "media.pause", description: "暂停", inputSchema: { type: "object" } },
                    { name: "media.stop", description: "停止", inputSchema: { type: "object" } },
                    { name: "self.audio_speaker.set_volume", description: "音量", inputSchema: { type: "object" } },
                    { name: "self.screen.set_brightness", description: "冗余", inputSchema: { type: "object" } },
                  ],
                },
              },
            }),
          );
          resolve();
        }
      }, 5);
    });

    await Bun.sleep(20);
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
    await Bun.sleep(20);

    // 模型侧看到的是下划线名称，且放行了 media.pause / media.stop、过滤掉了 self.screen.set_brightness
    const toolNames = capturedOptions!.tools.map((t) => t.name);
    expect(toolNames).toContain("music_play");
    expect(toolNames).toContain("media_pause");
    expect(toolNames).toContain("media_stop");
    expect(toolNames).toContain("self_audio_speaker_set_volume");
    expect(toolNames).toContain("end_session");
    expect(toolNames).not.toContain("self_screen_set_brightness");
    expect(toolNames).not.toContain("self.screen.set_brightness");

    // 摘要日志已打印且不含 API Key
    const summaryLog = logs.find((l) => l.includes("[session.create]"));
    expect(summaryLog).toBeDefined();
    expect(summaryLog).toContain("serverTools=2");
    expect(summaryLog).toContain("deviceTools=4");
    expect(summaryLog).toContain("schemaBytes=");
    expect(logs.join("\n")).not.toContain("secret-key-never-logged");

    // 模型调用 music_play / media_pause / media_stop，网关应还原为点号名称发给设备
    emitEvent!({
      type: "tool_calls",
      calls: [
        { id: "call-1", name: "music_play", arguments: JSON.stringify({ song: "夜曲" }) },
        { id: "call-2", name: "media_pause", arguments: "{}" },
        { id: "call-3", name: "media_stop", arguments: "{}" },
      ],
    });

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1000;
      const t = setInterval(() => {
        const calls = sentJson.filter((m) => m.type === "mcp" && m.payload?.method === "tools/call");
        if (calls.length >= 3) {
          clearInterval(t);
          expect(calls.map((c) => c.payload.params)).toEqual([
            { name: "music.play", arguments: { song: "夜曲" } },
            { name: "media.pause", arguments: {} },
            { name: "media.stop", arguments: {} },
          ]);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(t);
          reject(new Error(`未收到全部 tools/call，实际收到 ${calls.length} 条`));
        }
      }, 5);
    });

    ws.close();
  });

  test("3. idleTimer 在空转写与 transcription.failed 后恢复并按 idleTimeoutMs 结束会话", async () => {
    let serverHandlers: SocketHandlers | undefined;
    const model = doubaoRealtime({
      apiKey: "test-key",
      socket(_url, _headers, on) {
        serverHandlers = on;
        queueMicrotask(() => {
          on.open();
          on.message(JSON.stringify({ type: "session.created" }));
        });
        return { send() {}, close() {} };
      },
    });

    const engine = createEngine({
      profile: {
        runtime: realtimeRuntime({ model }),
        idleTimeoutMs: 80,
      },
    });
    const events: EngineEvent[] = [];
    engine.on((e) => events.push(e));

    const link = engine.connect(() => {});
    link.send({
      type: "terminal.hello",
      deviceId: "dev-idle",
      capabilities: {
        audioIn: { codec: "pcm16", sampleRate: 16000, channels: 1, frameMs: 20 },
        audioOut: [DOUBAO_REALTIME_FORMAT],
        vad: false,
        wakeOnly: true,
        tools: false,
      },
    });
    link.send({ type: "session.start", trigger: "wake" });
    await Bun.sleep(20);

    // 杂音触发 speech.started 清掉了 idleTimer，随后返回空转写
    serverHandlers!.message(JSON.stringify({ type: "conversation.item.input_audio_transcription.started" }));
    await Bun.sleep(10);
    serverHandlers!.message(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", text: "   " }));

    // 再次杂音触发 speech.started，随后 transcription.failed
    await Bun.sleep(20);
    serverHandlers!.message(JSON.stringify({ type: "conversation.item.input_audio_transcription.started" }));
    await Bun.sleep(10);
    serverHandlers!.message(JSON.stringify({ type: "conversation.item.input_audio_transcription.failed" }));

    // 等待 idleTimeoutMs (80ms) 到期，应正常结束会话
    await Bun.sleep(130);
    expect(events.find((e) => e.type === "session.ended")).toMatchObject({ reason: "idle" });
    link.send({ type: "terminal.bye", reason: "done" });
  });

  test("4. end_session 工具触发 after: end 并自动结束会话断开 /chat", async () => {
    let emitEvent: ((e: RealtimeEvent) => void) | undefined;
    let submitted: Array<{ callId: string; content: string }> = [];
    const fakeModel: RealtimeModel = {
      name: "fake-doubao",
      format: DOUBAO_REALTIME_FORMAT,
      liveTranscripts: true,
      connect(_options, emit) {
        emitEvent = emit;
        return {
          pushAudio() {},
          commit: () => true,
          cancel() {},
          submitToolResults(results) {
            submitted = results;
          },
          close() {},
        };
      },
    };

    const gw = createWowGateway({
      config: loadConfig({ PORT: "0", DOUBAO_API_KEY: "test-key" }),
      model: fakeModel,
      log() {},
    });
    cleanups.push(() => gw.stop());

    const events: EngineEvent[] = [];
    gw.gateway.engine.on((e) => events.push(e));

    let wsClosed = false;
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/chat`, {
      headers: { "Device-Id": "dev-end-session", "Protocol-Version": "1" },
    } as any);
    ws.onclose = () => {
      wsClosed = true;
    };
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));

    ws.send(
      JSON.stringify({
        type: "hello",
        version: 1,
        features: { mcp: false },
        transport: "websocket",
        audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
      }),
    );
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
    await Bun.sleep(20);

    // 模型触发 end_session 工具并说完道别语（reply.started -> reply.done）
    emitEvent!({ type: "tool_calls", calls: [{ id: "end-1", name: "end_session", arguments: "{}" }] });
    await Bun.sleep(20);
    expect(submitted.length).toBe(1);

    emitEvent!({ type: "reply.started" });
    emitEvent!({ type: "reply.text", text: "好的，那我先退下了。" });
    emitEvent!({ type: "reply.done" });

    // 等待 after: "end" 触发 session.ended 并断开 /chat
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const t = setInterval(() => {
        if (wsClosed) {
          clearInterval(t);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(t);
          reject(new Error("WebSocket 未断开"));
        }
      }, 10);
    });

    expect(wsClosed).toBe(true);
    expect(events.find((e) => e.type === "session.ended")).toMatchObject({ reason: "done" });
  });
});
