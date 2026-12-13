import { describe, expect, test } from "bun:test";
import { OpusDecoder, OpusEncoder, pcmToBytes } from "@voxengine/audio";
import type { AudioFormat } from "@voxengine/protocol";
import {
  GEMINI_REALTIME_FORMAT,
  geminiRealtime,
  geminiToolName,
  sanitizeGeminiSchema,
  type GeminiSocketConnectOptions,
  type GeminiSocketHandlers,
} from "../src/gemini/index.ts";
import type { RealtimeEvent } from "../src/types.ts";

const PCM_16K: AudioFormat = { codec: "pcm16", sampleRate: 16000, channels: 1, frameMs: 20 };
const OPUS_16K: AudioFormat = { codec: "opus", sampleRate: 16000, channels: 1, frameMs: 20 };

function pcmChunkBytes(samples: number, value = 1200): Uint8Array {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = i % 2 === 0 ? value : -value;
  return pcmToBytes(pcm);
}

function setup(
  options: Partial<Parameters<typeof geminiRealtime>[0]> = {},
  input: AudioFormat = PCM_16K,
) {
  const sent: Record<string, any>[] = [];
  const events: RealtimeEvent[] = [];
  let handlers: GeminiSocketHandlers | undefined;
  let capturedUrl = "";
  let capturedConnectOpts: GeminiSocketConnectOptions | undefined;
  let closedByClient = false;

  const model = geminiRealtime({
    apiKey: "test-gemini-key",
    voice: "Kore",
    proxy: "http://127.0.0.1:7897",
    socket: (url, connectOpts, on) => {
      capturedUrl = url;
      capturedConnectOpts = connectOpts;
      handlers = on;
      return {
        send(text) {
          sent.push(JSON.parse(text));
        },
        close() {
          closedByClient = true;
          on.close(1000, "closed");
        },
      };
    },
    ...options,
  });

  const connection = model.connect(
    {
      instructions: "你是魔兽实时语音搭子",
      tools: [
        {
          name: "music.play",
          description: "播放音乐",
          parameters: { type: "object", properties: { song: { type: "string" } }, required: ["song"] },
        },
      ],
      input,
    },
    (event) => events.push(event),
  );

  function server(payload: Record<string, unknown>): void {
    handlers!.message(JSON.stringify(payload));
  }

  function ready(): void {
    handlers!.open();
    server({ setupComplete: {} });
  }

  return {
    model,
    connection,
    sent,
    events,
    url: () => capturedUrl,
    connectOpts: () => capturedConnectOpts,
    closedByClient: () => closedByClient,
    open: () => handlers!.open(),
    closeFromServer: (code: number, reason: string) => handlers!.close(code, reason),
    server,
    ready,
  };
}

describe("gemini realtime handshake & config", () => {
  test("connects with key/proxy, sends BidiGenerateContentSetup, and flushes queued audio/text on setupComplete", () => {
    const s = setup();
    expect(s.url()).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=test-gemini-key",
    );
    expect(s.connectOpts()?.headers["x-goog-api-key"]).toBe("test-gemini-key");
    expect(s.connectOpts()?.proxy).toBe("http://127.0.0.1:7897");

    // 建连前推入 2 帧 20ms 音频和 1 条 sendText
    s.connection.pushAudio({ format: PCM_16K, seq: 0, data: pcmChunkBytes(320, 500) });
    s.connection.pushAudio({ format: PCM_16K, seq: 1, data: pcmChunkBytes(320, 600) });
    s.connection.sendText?.("你好，准备开团了");
    expect(s.sent.length).toBe(0);

    s.open();
    expect(s.sent.length).toBe(1);
    const setupMsg = s.sent[0]!.setup;
    expect(setupMsg.model).toBe("models/gemini-4-live");
    expect(setupMsg.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
      },
    });
    expect(setupMsg.systemInstruction).toEqual({ parts: [{ text: "你是魔兽实时语音搭子" }] });
    expect(setupMsg.tools[0].functionDeclarations[0].name).toBe("music_play");
    expect(setupMsg.inputAudioTranscription).toEqual({});
    expect(setupMsg.outputAudioTranscription).toEqual({});

    // 未收到 setupComplete 前不放行缓冲
    expect(s.sent.length).toBe(1);

    s.server({ setupComplete: {} });
    // setup + 2 audio chunks + 1 clientContent
    expect(s.sent.length).toBe(4);
    expect(s.sent[1]!.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(s.sent[2]!.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(s.sent[3]!.clientContent).toEqual({
      turns: [{ role: "user", parts: [{ text: "你好，准备开团了" }] }],
      turnComplete: true,
    });
  });

  test("honours custom url without duplicating key and drops queued audio beyond 3s", () => {
    const s = setup({ url: "wss://custom.example/live?access_token=ephemeral-tok", voice: "" });
    expect(s.url()).toBe("wss://custom.example/live?access_token=ephemeral-tok");

    for (let i = 0; i < 160; i += 1) {
      s.connection.pushAudio({ format: PCM_16K, seq: i, data: pcmChunkBytes(320, i + 1) });
    }
    s.ready();
    // 1 setup + at most 150 frames (3000ms / 20ms)
    expect(s.sent.length).toBe(151);
  });

  test("rejects unsupported input audio format with fatal error", async () => {
    let socketCalled = false;
    const events: RealtimeEvent[] = [];
    const model = geminiRealtime({
      apiKey: "k",
      socket: () => {
        socketCalled = true;
        return { send() {}, close() {} };
      },
    });
    model.connect(
      { instructions: "", tools: [], input: { codec: "pcm16", sampleRate: 44100, channels: 1, frameMs: 20 } },
      (e) => events.push(e),
    );
    await Promise.resolve();
    expect(socketCalled).toBe(false);
    expect(events.length).toBe(1);
    expect(events[0]!.type).toBe("error");
    expect((events[0] as Extract<RealtimeEvent, { type: "error" }>).recoverable).toBeUndefined();
  });
});

describe("gemini realtime audio, transcripts & barge-in", () => {
  test("encodes 24kHz PCM downlink into 20ms Opus frames and streams transcripts", () => {
    const s = setup();
    s.ready();

    // 480 samples = 20ms at 24kHz; send 720 samples (30ms) + 240 samples (10ms) = 2 frames of 20ms
    const pcm720 = pcmChunkBytes(720, 1000);
    const pcm240 = pcmChunkBytes(240, 1000);

    s.server({ serverContent: { inputTranscription: { text: "帮我" } } });
    s.server({ serverContent: { inputTranscription: { text: "查一下", finished: true } } });
    s.server({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcm720).toString("base64") } }],
        },
        outputTranscription: { text: "好的，正在帮你" },
      },
    });
    s.server({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcm240).toString("base64") } }],
        },
        outputTranscription: { text: "查询。" },
        turnComplete: true,
      },
    });

    expect(s.events.map((e) => e.type)).toEqual([
      "speech.started",
      "transcript",
      "reply.started",
      "audio",
      "reply.text",
      "audio",
      "reply.text",
      "reply.done",
    ]);

    const transcript = s.events[1] as Extract<RealtimeEvent, { type: "transcript" }>;
    expect(transcript.text).toBe("帮我查一下");
    expect(transcript.final).toBe(true);

    const audioFrames = s.events.filter((e): e is Extract<RealtimeEvent, { type: "audio" }> => e.type === "audio");
    expect(audioFrames.length).toBe(2);
    expect(audioFrames[0]!.frame.format).toEqual(GEMINI_REALTIME_FORMAT);

    // Verify Opus frame decodes cleanly at 24kHz
    const dec = new OpusDecoder(24000, 1);
    const decoded = dec.decode(audioFrames[0]!.frame.data);
    expect(decoded.length).toBe(480);
    dec.destroy();
  });

  test("decodes Opus 16kHz uplink and handles commit() with audioStreamEnd", () => {
    const s = setup({}, OPUS_16K);
    s.ready();

    const enc = new OpusEncoder(16000, 1);
    const opusPacket = enc.encode(new Int16Array(320));
    enc.destroy();

    expect(s.connection.commit()).toBe(false);
    s.connection.pushAudio({ format: OPUS_16K, seq: 0, data: opusPacket });
    expect(s.sent.some((m) => m.realtimeInput?.audio)).toBe(true);

    s.server({ serverContent: { inputTranscription: { text: "测试" } } });
    expect(s.connection.commit()).toBe(true);
    expect(s.sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
  });

  test("interrupted event closes reply, drops trailing audio, and triggers speech.started", () => {
    const s = setup();
    s.ready();

    s.server({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcmChunkBytes(480)).toString("base64") } }],
        },
        outputTranscription: { text: "正在播报" },
      },
    });
    s.server({ serverContent: { interrupted: true } });
    // Residual chunks arriving before turnComplete should be ignored
    s.server({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcmChunkBytes(480)).toString("base64") } }],
        },
        outputTranscription: { text: "残余文本" },
        turnComplete: true,
      },
    });

    expect(s.events.map((e) => e.type)).toEqual([
      "reply.started",
      "audio",
      "reply.text",
      "reply.done",
      "speech.started",
    ]);
  });

  test("client cancel() closes active reply and ignores residual audio until turnComplete", () => {
    const s = setup();
    s.ready();

    s.server({
      serverContent: {
        outputTranscription: { text: "你好" },
      },
    });
    s.connection.cancel();
    s.server({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcmChunkBytes(480)).toString("base64") } }],
        },
        turnComplete: true,
      },
    });

    expect(s.events.map((e) => e.type)).toEqual(["reply.started", "reply.text", "reply.done"]);
  });
});

describe("gemini realtime tools, usage & lifecycle", () => {
  test("maps sanitized tool names back, submits toolResponse, and skips cancelled tool calls", () => {
    const used = new Set<string>();
    expect(geminiToolName("music.play", used)).toBe("music_play");
    expect(geminiToolName("music/play", used)).toBe("music_play_2");

    const s = setup();
    s.ready();

    s.server({
      toolCall: {
        functionCalls: [
          { id: "c1", name: "music_play", args: { song: "夜曲" } },
          { id: "c2", name: "music_play", args: { song: "稻香" } },
        ],
      },
    });

    const tcEvent = s.events.find((e) => e.type === "tool_calls") as Extract<RealtimeEvent, { type: "tool_calls" }>;
    expect(tcEvent.calls).toEqual([
      { id: "c1", name: "music.play", arguments: JSON.stringify({ song: "夜曲" }) },
      { id: "c2", name: "music.play", arguments: JSON.stringify({ song: "稻香" }) },
    ]);

    // Cancel c2 before results are submitted
    s.server({ toolCallCancellation: { ids: ["c2"] } });

    s.connection.submitToolResults([
      { callId: "c1", content: "正在播放夜曲" },
      { callId: "c2", content: "已取消" },
    ]);

    expect(s.sent.at(-1)).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "c1",
            name: "music_play",
            response: { result: "正在播放夜曲" },
          },
        ],
      },
    });
  });

  test("emits usage, recoverable error, and fatal error on unexpected close", () => {
    const s = setup();
    s.ready();

    s.server({
      usageMetadata: { promptTokenCount: 120, responseTokenCount: 45 },
      error: { code: 429, message: "rate limited" },
    });

    expect(s.events).toEqual([
      {
        type: "usage",
        usage: [
          { provider: "gemini-realtime", model: "gemini-4-live", unit: "input_tokens", units: 120, estimated: false },
          { provider: "gemini-realtime", model: "gemini-4-live", unit: "output_tokens", units: 45, estimated: false },
        ],
      },
      {
        type: "error",
        error: new Error("Gemini 实时出错 429 rate limited"),
        recoverable: true,
      },
    ]);

    s.closeFromServer(1008, "policy violation");
    const last = s.events.at(-1) as Extract<RealtimeEvent, { type: "error" }>;
    expect(last.type).toBe("error");
    expect(last.recoverable).toBeUndefined();
    expect(last.error.message).toContain("1008");
  });

  test("clean close() does not emit error and ignores blank/post-close sendText", () => {
    const s = setup();
    s.ready();

    s.connection.sendText?.("   ");
    expect(s.sent.length).toBe(1);

    s.connection.close();
    expect(s.closedByClient()).toBe(true);
    s.connection.sendText?.("ignored");
    expect(s.sent.length).toBe(1);
    expect(s.events).toEqual([]);
  });

  test("sanitizes unsupported JSON Schema keywords recursively and omits empty object parameters", () => {
    const cleaned = sanitizeGeminiSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "urn:tool:cast",
      $defs: { Target: { type: "string" } },
      definitions: { Legacy: { type: "string" } },
      title: "CastSpellParams",
      type: "object",
      additionalProperties: false,
      default: {},
      examples: [{ spell: "Fireball" }],
      properties: {
        spell: {
          type: "string",
          title: "Spell Name",
          description: "技能名称",
          default: "火球术",
          examples: ["寒冰箭"],
        },
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            rank: { type: ["integer", "null"], minimum: 1, maximum: 12 },
            tags: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  key: { type: "string", enum: ["aoe", "dot"] },
                },
                required: ["key", "missingKey"],
              },
            },
          },
          required: ["rank"],
        },
      },
      required: ["spell", "nonExistent"],
    });

    expect(cleaned).toEqual({
      type: "object",
      properties: {
        spell: {
          type: "string",
          description: "技能名称",
        },
        options: {
          type: "object",
          properties: {
            rank: { type: "integer", nullable: true, minimum: 1, maximum: 12 },
            tags: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  key: { type: "string", enum: ["aoe", "dot"] },
                },
                required: ["key"],
              },
            },
          },
          required: ["rank"],
        },
      },
      required: ["spell"],
    });

    // End-to-end setup payload check with parameterless + nested additionalProperties tools
    const sent: Record<string, any>[] = [];
    let openHandler: (() => void) | undefined;
    const model = geminiRealtime({
      apiKey: "k",
      socket: (_url, _opts, on) => {
        openHandler = on.open;
        return {
          send(text) {
            sent.push(JSON.parse(text));
          },
          close() {},
        };
      },
    });
    model.connect(
      {
        instructions: "test",
        tools: [
          {
            name: "no_args_tool",
            description: "无参工具",
            parameters: {
              $schema: "http://json-schema.org/draft-07/schema#",
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
          {
            name: "nested_tool",
            description: "带嵌套属性",
            parameters: {
              type: "object",
              additionalProperties: false,
              properties: {
                target: { type: "string", title: "Target", default: "boss" },
              },
              required: ["target"],
            },
          },
        ],
        input: PCM_16K,
      },
      () => {},
    );
    openHandler!();
    const decls = sent[0]!.setup.tools[0].functionDeclarations;
    expect(decls[0]).toEqual({ name: "no_args_tool", description: "无参工具" });
    expect(decls[1]).toEqual({
      name: "nested_tool",
      description: "带嵌套属性",
      parameters: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
    });
  });
});
