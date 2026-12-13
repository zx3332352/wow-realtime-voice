import { describe, expect, test } from "bun:test";
import {
  MOSS_REALTIME_FORMAT,
  PcmResampler,
  mossRealtime,
  mossToolName,
} from "../src/moss/index.ts";
import type { AudioFormat } from "@voxengine/protocol";
import type { MossSocketHandlers, MossRealtimeOptions } from "../src/moss/realtime.ts";
import type { RealtimeConnection, RealtimeEvent } from "../src/types.ts";

const PCM_16K: AudioFormat = { codec: "pcm16", sampleRate: 16000, channels: 1, frameMs: 20 };
const OPUS_16K: AudioFormat = { codec: "opus", sampleRate: 16000, channels: 1, frameMs: 60 };

type Sent = { json?: Record<string, any>; binary?: Uint8Array };

function setup(options: Partial<MossRealtimeOptions> = {}, input: AudioFormat = PCM_16K) {
  const sent: Sent[] = [];
  const events: RealtimeEvent[] = [];
  let handlers: MossSocketHandlers | undefined;
  let url = "";
  let headers: Record<string, string> = {};
  const model = mossRealtime({
    apiKey: "test-key",
    voice: "voice-a",
    socket: (socketUrl, socketHeaders, on) => {
      url = socketUrl;
      headers = socketHeaders;
      handlers = on;
      return {
        send(data) {
          if (typeof data === "string") sent.push({ json: JSON.parse(data) });
          else sent.push({ binary: data });
        },
        close() {
          on.close(1000, "closed");
        },
      };
    },
    ...options,
  });
  const connection = model.connect(
    {
      instructions: "你是测试助手",
      tools: [
        {
          name: "music.play",
          description: "播放音乐",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
      input,
    },
    (event) => events.push(event),
  );

  function server(event: Record<string, unknown>): void {
    handlers!.message(JSON.stringify(event));
  }
  function binary(bytes: Uint8Array): void {
    handlers!.message(bytes);
  }
  async function ready(): Promise<void> {
    handlers!.open();
    server({ action: "session_attached", data: { session_id: "s1" } });
    server({ action: "session.updated", data: { error: null } });
    server({
      action: "media.configured",
      data: { output_audio: { format: "pcm16", sample_rate: 48000 }, input_audio: { format: "pcm16" } },
    });
  }
  return {
    model,
    connection,
    sent,
    events,
    url: () => url,
    headers: () => headers,
    server,
    binary,
    open: () => handlers!.open(),
    ready,
    sentTypes: () => sent.map((item) => item.json?.action).filter(Boolean),
    binaries: () => sent.filter((item) => item.binary).map((item) => item.binary!),
    json: () => sent.filter((item) => item.json).map((item) => item.json!),
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function pcmBytes(samples: number): Uint8Array {
  return new Uint8Array(samples * 2);
}

function pcm48k(ms: number): Uint8Array {
  const frames = Math.round((48_000 * ms) / 1000);
  const bytes = new Uint8Array(frames * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < frames; i += 1) {
    const value = Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
    view.setInt16(i * 2, value, true);
  }
  return bytes;
}

describe("moss realtime handshake", () => {
  test("attaches, configures session and media, then flushes queued audio", async () => {
    const h = setup({ idleTimeoutS: 2, wakePolicy: "speech_and_vision" });
    expect(h.url()).toBe("wss://api.mosi.cn/v1/realtime?model=moss-live-1.1");
    expect(h.headers()).toEqual({ Authorization: "Bearer test-key" });
    expect(h.model.name).toBe("moss-realtime");
    expect(h.model.liveTranscripts).toBe(true);
    expect(h.model.format).toEqual(MOSS_REALTIME_FORMAT);
    expect(MOSS_REALTIME_FORMAT).toEqual({ codec: "opus", sampleRate: 24000, channels: 1, frameMs: 20 });

    h.open();
    h.connection.pushAudio({ format: PCM_16K, seq: 0, data: pcmBytes(320) });
    expect(h.binaries()).toHaveLength(0);

    h.server({ action: "session_attached", data: { session_id: "s1" } });
    expect(h.sentTypes()).toEqual(["attach_session", "change_voice", "session.update", "media.configure"]);
    const update = h.json().find((item) => item.action === "session.update")!;
    expect(update.session.instructions).toBe("你是测试助手");
    expect(update.session.idle_timeout_s).toBe(5);
    expect(update.session.wake_policy).toEqual({ type: "speech_and_vision" });
    expect(update.session.tools).toEqual([
      {
        type: "function",
        name: "music_play",
        description: "播放音乐",
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    ]);
    const media = h.json().find((item) => item.action === "media.configure")!;
    expect(media).toMatchObject({
      output_audio: { format: "pcm16", sample_rate: 48000 },
      input_audio: { format: "pcm16" },
      playback: "client",
    });

    h.server({ action: "session.updated", data: { error: null } });
    expect(h.binaries()).toHaveLength(0);
    h.server({
      action: "media.configured",
      data: { output_audio: { format: "pcm16", sample_rate: 48000 } },
    });
    expect(h.sentTypes()).toContain("mic_state");
    expect(h.json().find((item) => item.action === "mic_state")!.enabled).toBe(true);
    expect(h.binaries()).toHaveLength(1);
    expect(h.binaries()[0]!.length).toBe(640);
  });

  test("honours a custom endpoint and skips change_voice without a voice", () => {
    const h = setup({ url: "wss://cluster.example/v1/realtime?model=moss-live-1.1", voice: "" });
    expect(h.url()).toBe("wss://cluster.example/v1/realtime?model=moss-live-1.1");
    h.open();
    h.server({ action: "session_attached", data: { session_id: "s1" } });
    expect(h.sentTypes()).toEqual(["attach_session", "session.update", "media.configure"]);
  });

  test("drops the oldest queued audio beyond three seconds", async () => {
    const h = setup();
    h.connection.pushAudio({ format: PCM_16K, seq: 0, data: pcmBytes(320 * 200) });
    h.server({ action: "session_attached", data: { session_id: "s1" } });
    h.server({ action: "session.updated", data: {} });
    h.server({ action: "media.configured", data: { output_audio: { format: "pcm16", sample_rate: 48000 } } });
    expect(h.binaries()).toHaveLength(150);
  });

  test("rejects input formats MOSS cannot take", async () => {
    const h = setup({}, { codec: "pcm16", sampleRate: 44100, channels: 1, frameMs: 20 });
    expect(h.url()).toBe("");
    await sleep(0);
    expect(h.events).toHaveLength(1);
    const event = h.events[0]!;
    expect(event.type).toBe("error");
    if (event.type === "error") {
      expect(event.error.message).toContain("44100");
      expect(event.recoverable).toBeUndefined();
    }
  });
});

describe("moss realtime replies", () => {
  test("streams transcript, emits 24 kHz opus frames and acknowledges playback chunks", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r1", turn_id: "t1" } });
    h.server({ action: "output.transcript.updated", data: { run_id: "r1", turn_id: "t1", text: "你好" } });
    h.server({ action: "output.transcript.updated", data: { run_id: "r1", turn_id: "t1", text: "你好呀" } });
    h.server({ action: "response.audio.started", data: { run_id: "r1", turn_id: "t1" } });
    h.server({
      action: "response.audio.context",
      data: { run_id: "r1", turn_id: "t1", chunk_id: "c1", duration_ms: 40 },
    });
    h.binary(pcm48k(40));

    expect(h.events.filter((event) => event.type === "reply.started")).toHaveLength(1);
    expect(
      h.events
        .filter((event) => event.type === "reply.text")
        .map((event) => (event.type === "reply.text" ? event.text : "")),
    ).toEqual(["你好", "呀"]);
    const audio = h.events.filter((event) => event.type === "audio");
    expect(audio).toHaveLength(2);
    for (const event of audio) {
      if (event.type !== "audio") continue;
      expect(event.frame.format).toEqual(MOSS_REALTIME_FORMAT);
      expect(event.frame.data.length).toBeGreaterThan(0);
    }
    expect(h.json().some((item) => item.action === "playback.chunk.completed")).toBe(false);

    await sleep(60);
    expect(h.json().find((item) => item.action === "playback.chunk.completed")).toMatchObject({
      run_id: "r1",
      turn_id: "t1",
      chunk_id: "c1",
    });

    h.server({ action: "response.audio.done", data: { run_id: "r1", turn_id: "t1" } });
    expect(h.json().find((item) => item.action === "playback.completed")).toMatchObject({
      run_id: "r1",
      turn_id: "t1",
    });
    expect(h.events.filter((event) => event.type === "reply.done")).toHaveLength(1);
  });

  test("waits for every chunk receipt before playback.completed", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r1" } });
    for (const id of ["c1", "c2"]) {
      h.server({ action: "response.audio.context", data: { run_id: "r1", chunk_id: id, duration_ms: 20 } });
      h.binary(pcm48k(20));
    }
    h.server({ action: "response.audio.done", data: { run_id: "r1" } });
    expect(h.json().some((item) => item.action === "playback.completed")).toBe(false);
    await sleep(50);
    const chunks = h.json().filter((item) => item.action === "playback.chunk.completed");
    expect(chunks.map((item) => item.chunk_id)).toEqual(["c1", "c2"]);
    expect(h.json().some((item) => item.action === "playback.completed")).toBe(true);
  });

  test("interruption stops pending receipts and reports played milliseconds", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r1", turn_id: "t1" } });
    h.server({ action: "output.transcript.updated", data: { run_id: "r1", turn_id: "t1", text: "一段很长的回答" } });
    h.server({
      action: "response.audio.context",
      data: { run_id: "r1", turn_id: "t1", chunk_id: "c1", duration_ms: 400 },
    });
    h.binary(pcm48k(400));
    await sleep(40);
    const framesBefore = h.events.filter((event) => event.type === "audio").length;

    h.server({ action: "response.interrupted", data: { run_id: "r1", turn_id: "t1" } });
    const stopped = h.json().find((item) => item.action === "playback.stopped")!;
    expect(stopped.run_id).toBe("r1");
    expect(stopped.chunk_id).toBeUndefined();
    expect(stopped.played_audio_ms).toBeGreaterThan(0);
    expect(stopped.played_audio_ms).toBeLessThanOrEqual(400);
    expect(h.events.filter((event) => event.type === "reply.done")).toHaveLength(1);

    await sleep(450);
    expect(h.json().some((item) => item.action === "playback.chunk.completed")).toBe(false);
    h.binary(pcm48k(20));
    expect(h.events.filter((event) => event.type === "audio")).toHaveLength(framesBefore);
  });

  test("response.audio.stop closes the reply without playback.completed", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r2" } });
    h.server({ action: "response.audio.started", data: { run_id: "r2" } });
    h.server({ action: "response.audio.stop", data: { run_id: "r2" } });
    expect(h.json().find((item) => item.action === "playback.stopped")).toMatchObject({
      run_id: "r2",
      played_audio_ms: 0,
    });
    expect(h.events.filter((event) => event.type === "reply.done")).toHaveLength(1);
  });

  test("server speech starts barge-in and cancel stops the active run", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "input.speech.started", data: {} });
    expect(h.events).toContainEqual({ type: "speech.started" });

    h.server({ action: "response.created", data: { run_id: "r1", turn_id: "t1" } });
    h.server({ action: "response.audio.context", data: { run_id: "r1", chunk_id: "c1", duration_ms: 100 } });
    h.binary(pcm48k(100));

    h.connection.cancel();
    expect(h.json().find((item) => item.action === "response.cancel")).toMatchObject({
      run_id: "r1",
    });
    expect(h.events.filter((event) => event.type === "reply.done")).toHaveLength(1);
  });

  test("empty input transcript cancels the utterance", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "input.speech.stopped", data: {} });
    h.server({ action: "input.transcript.done", data: { text: "  " } });
    expect(h.events.filter((event) => event.type === "speech.cancelled")).toHaveLength(1);
    expect(h.connection.commit()).toBe(false);
  });

  test("commit only reports after the server heard speech", async () => {
    const h = setup();
    await h.ready();
    expect(h.connection.commit()).toBe(false);
    h.server({ action: "input.speech.started", data: {} });
    expect(h.connection.commit()).toBe(true);
    expect(h.connection.commit()).toBe(false);
  });

  test("commit flushes the trailing partial frame before silence", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "input.speech.started", data: {} });
    h.connection.pushAudio({ format: PCM_16K, seq: 0, data: pcmBytes(160) });
    expect(h.binaries()).toHaveLength(0);
    expect(h.connection.commit()).toBe(true);
    const frames = h.binaries();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(320 * 2);
  });

  test("keeps the uplink alive with silence after speech ends", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "input.speech.started", data: {} });
    h.connection.commit();
    await sleep(180);
    const silence = h
      .binaries()
      .filter((bytes) => bytes.length === 320 * 2 && bytes.every((value) => value === 0));
    expect(silence.length).toBeGreaterThanOrEqual(2);
  });
});

describe("moss realtime tools", () => {
  test("maps sanitized tool names back and submits results together", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r1" } });
    h.server({
      action: "response.function_call_arguments.done",
      data: { run_id: "r1", call_id: "call_1", name: "music_play", arguments: '{"q":"稻香"}' },
    });
    h.server({ action: "response.done", data: { run_id: "r1", response: { status: "completed" } } });

    const toolEvent = h.events.find((event) => event.type === "tool_calls");
    expect(toolEvent).toBeDefined();
    if (toolEvent?.type === "tool_calls") {
      expect(toolEvent.calls).toEqual([{ id: "call_1", name: "music.play", arguments: '{"q":"稻香"}' }]);
    }

    h.connection.submitToolResults([{ callId: "call_1", content: "已开始播放" }]);
    const item = h.json().find((entry) => entry.action === "conversation.item.create")!;
    expect(item.item).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "已开始播放",
    });
    expect(h.json().some((entry) => entry.action === "response.create")).toBe(false);

    h.server({ action: "conversation.item.created", data: { item: { type: "function_call_output", call_id: "call_1" } } });
    await sleep(60);
    expect(h.json().find((entry) => entry.action === "response.create")).toMatchObject({
      response: { call_ids: ["call_1"] },
    });
  });

  test("submits after the confirmation timeout when no item event arrives", async () => {
    const h = setup();
    await h.ready();
    h.connection.submitToolResults([{ callId: "call_2", content: "ok" }]);
    await sleep(900);
    expect(h.json().find((entry) => entry.action === "response.create")).toMatchObject({
      response: { call_ids: ["call_2"] },
    });
  });

  test("reads function calls from response.done and deduplicates", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "response.created", data: { run_id: "r1" } });
    const call = { type: "function_call", call_id: "call_3", name: "music_play", arguments: '{"q":"x"}' };
    h.server({ action: "response.done", data: { response: { output: [call] } } });
    h.server({ action: "response.done", data: { response: { output: [call] } } });
    const toolEvents = h.events.filter((event) => event.type === "tool_calls");
    expect(toolEvents).toHaveLength(1);
  });
});

describe("moss realtime proactive speech", () => {
  test("queues sendText until the session is ready", async () => {
    const h = setup();
    h.server({ action: "session_attached", data: { session_id: "s1" } });
    h.connection.sendText!("游戏里有人偷袭你");
    expect(h.json().some((entry) => entry.action === "response.create")).toBe(false);
    h.server({ action: "session.updated", data: {} });
    h.server({ action: "media.configured", data: { output_audio: { format: "pcm16", sample_rate: 48000 } } });
    const create = h.json().find((entry) => entry.action === "response.create")!;
    expect(create.response).toEqual({ instructions: "游戏里有人偷袭你" });
    expect(typeof create.event_id).toBe("string");
  });

  test("speech mode uses the speech field and truncates long text", async () => {
    const h = setup({ oneShotMode: "speech" });
    await h.ready();
    h.connection.sendText!("播报".repeat(1500));
    const create = h.json().find((entry) => entry.action === "response.create")!;
    expect(typeof create.response.speech).toBe("string");
    expect(create.response.speech.length).toBe(2000);
    expect(create.response.instructions).toBeUndefined();
  });

  test("ignores blank and post-close text", async () => {
    const h = setup();
    await h.ready();
    h.connection.sendText!("   ");
    expect(h.json().some((entry) => entry.action === "response.create")).toBe(false);
    h.connection.close();
    h.connection.sendText!("bye");
    expect(h.json().some((entry) => entry.action === "response.create")).toBe(false);
  });
});

describe("moss realtime lifecycle", () => {
  test("closes the session and reports final usage without an error", async () => {
    const h = setup();
    await h.ready();
    h.connection.close();
    expect(h.sentTypes()).toContain("session.close");
    h.server({
      action: "session.closed",
      data: { usage: { audio_duration_ms: 1200, web_search_count: 2 } },
    });
    expect(h.events).toContainEqual({
      type: "usage",
      usage: [
        { provider: "moss-realtime", model: "moss-live-1.1", unit: "audio_ms", units: 1200, estimated: false },
        { provider: "moss-realtime", model: "moss-live-1.1", unit: "web_search", units: 2, estimated: false },
      ],
    });
    expect(h.events.some((event) => event.type === "error")).toBe(false);
  });

  test("reports an unexpected socket close as a fatal error", async () => {
    const h = setup();
    await h.ready();
    let handlers: MossSocketHandlers | undefined;
    // A close is injected through a fresh connection so the shared helper stays simple.
    const model = mossRealtime({
      apiKey: "k",
      socket: (_url, _headers, on) => {
        handlers = on;
        return { send() {}, close() {} };
      },
    });
    const events: RealtimeEvent[] = [];
    model.connect({ instructions: "", tools: [], input: PCM_16K }, (event) => events.push(event));
    handlers!.close(1006, "network");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error" });
    if (events[0]?.type === "error") expect(events[0].recoverable).toBeUndefined();
  });

  test("session.update error stays recoverable", async () => {
    const h = setup();
    await h.ready();
    h.server({ action: "session.update", data: { error: { message: "bad session" } } });
    h.server({ action: "session.updated", data: { error: { message: "bad session" } } });
    const errors = h.events.filter((event) => event.type === "error");
    expect(errors.length).toBeGreaterThan(0);
    for (const event of errors) {
      if (event.type === "error") expect(event.recoverable).toBe(true);
    }
  });
});

describe("moss tool names and resampling", () => {
  test("sanitizes tool names and resolves collisions", () => {
    const used = new Set<string>();
    expect(mossToolName("music.play", used)).toBe("music_play");
    expect(mossToolName("1 volume", used)).toBe("_1_volume");
    expect(mossToolName("music.play", used)).toBe("music_play_2");
    expect(mossToolName("", used)).toBe("tool");
    expect(mossToolName("a".repeat(80), used)).toHaveLength(64);
  });

  test("decimates 48 kHz to 24 kHz by averaging pairs", () => {
    const resampler = new PcmResampler(48_000, 24_000);
    const output = resampler.push(Int16Array.from([100, 300, -100, 100, 7, 9]));
    expect([...output]).toEqual([200, 0, 8]);
    expect(resampler.push(Int16Array.from([1, 3]))).toEqual(Int16Array.from([2]));
  });

  test("upsamples 16 kHz to 24 kHz while keeping carry between chunks", () => {
    const resampler = new PcmResampler(16_000, 24_000);
    const first = resampler.push(Int16Array.from([0, 30, 60, 90]));
    expect(first.length).toBeGreaterThan(0);
    expect(first[0]).toBe(0);
    const second = resampler.push(Int16Array.from([120, 150, 180, 210]));
    expect(second.length).toBeGreaterThan(0);
  });

  test("passes through equal sample rates", () => {
    const resampler = new PcmResampler(16_000, 16_000);
    expect([...resampler.push(Int16Array.from([1, 2, 3]))]).toEqual([1, 2, 3]);
  });
});
