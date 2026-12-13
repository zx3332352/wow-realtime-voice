import {
  OpusDecoder,
  OpusEncoder,
  bytesToPcm,
  concat,
  concatPcm,
  pcmToBytes,
} from "@voxengine/audio";
import type { AudioFormat, AudioFrame, ToolSpec, Usage } from "@voxengine/protocol";
import { PcmResampler } from "../moss/realtime.ts";
import type { RealtimeConnection, RealtimeEvent, RealtimeModel, RealtimeOptions, ToolCall } from "../types.ts";

/** 下行格式：网关和小智终端统一使用 Opus 24 kHz 单声道 20 ms。 */
export const GEMINI_REALTIME_FORMAT: AudioFormat = { codec: "opus", sampleRate: 24000, channels: 1, frameMs: 20 };

const DEFAULT_MODEL = "gemini-4-live";
const DEFAULT_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const UPLINK_RATE = 16000;
const UPLINK_FRAME_SAMPLES = UPLINK_RATE * 0.02;
const DOWNLINK_DEFAULT_RATE = 24000;
const DOWNLINK_FRAME_SAMPLES = GEMINI_REALTIME_FORMAT.sampleRate * 0.02;
/** 建连完成前最多缓冲 3 秒上行音频，setupComplete 后补发。 */
const MAX_PENDING_MS = 3000;

export interface GeminiSocketHandlers {
  open(): void;
  message(text: string): void;
  close(code: number, reason: string): void;
}

export interface GeminiSocket {
  send(text: string): void;
  close(): void;
}

export interface GeminiSocketConnectOptions {
  headers: Record<string, string>;
  proxy?: string;
}

export interface GeminiRealtimeOptions {
  /** Gemini API Key（传给 ?key= 与 x-goog-api-key 请求头）。 */
  apiKey: string;
  /** 模型 ID，默认 gemini-4-live。 */
  model?: string;
  /** 预置音色名（如 Kore、Puck、Zephyr 等）。 */
  voice?: string;
  /** 可选：覆盖 WebSocket 地址。 */
  url?: string;
  /** 可选：HTTP/HTTPS 代理地址，未传时自动读取 GEMINI_PROXY / HTTPS_PROXY / HTTP_PROXY。 */
  proxy?: string;
  /** 换掉 WebSocket 实现，测试用。 */
  socket?: (url: string, options: GeminiSocketConnectOptions, on: GeminiSocketHandlers) => GeminiSocket;
}

interface InputPlan {
  codec: "opus" | "pcm16";
  sampleRate: number;
  decoder?: OpusDecoder;
  resampler: PcmResampler;
}

/**
 * Gemini Live API（BidiGenerateContent）端到端实时语音适配器。
 *
 * 上行统一重采样为 16 kHz 单声道 PCM S16LE（base64 `realtimeInput.audio`）；
 * 下行接收 24 kHz 单声道 PCM S16LE，编码为 20 ms Opus 帧推送给网关播放器。
 */
export function geminiRealtime(options: GeminiRealtimeOptions): RealtimeModel {
  const model = (options.model?.trim() || DEFAULT_MODEL).replace(/^models\//, "");
  const modelResource = `models/${model}`;
  const url = buildWsUrl(options.url, options.apiKey);
  const proxy = resolveProxy(options.proxy);
  const openSocket = options.socket ?? webSocket;

  return {
    name: "gemini-realtime",
    format: GEMINI_REALTIME_FORMAT,
    liveTranscripts: true,
    connect(config: RealtimeOptions, emit: (event: RealtimeEvent) => void): RealtimeConnection {
      const plan = inputPlan(config.input);
      if (!plan) {
        queueMicrotask(() =>
          emit({
            type: "error",
            error: new Error(`Gemini 实时收不了 ${config.input.codec}/${config.input.sampleRate}`),
          }),
        );
        return noopConnection();
      }

      let ready = false;
      let closing = false;
      let closed = false;
      let seq = 0;

      const pendingAudio: Uint8Array[] = [];
      let pendingMs = 0;
      const pendingTexts: string[] = [];

      let upBuffer: Int16Array = new Int16Array(0);
      let downBuffer: Int16Array = new Int16Array(0);
      let downOddByte: Uint8Array | undefined;
      let downResampler = new PcmResampler(DOWNLINK_DEFAULT_RATE, GEMINI_REALTIME_FORMAT.sampleRate);
      const downEncoder = new OpusEncoder(24_000, GEMINI_REALTIME_FORMAT.channels);

      let replyOpen = false;
      let replyInterrupted = false;
      let speechSeen = false;
      let speechEmitted = false;
      let pendingInputTranscript = "";

      /** sanitizedName -> originalName */
      const toolNames = new Map<string, string>();
      const usedToolNames = new Set<string>();
      /** callId -> sanitizedName（用于回传 functionResponses.name） */
      const callSanitizedNames = new Map<string, string>();
      const cancelledCallIds = new Set<string>();

      const headers: Record<string, string> = {};
      if (options.apiKey) headers["x-goog-api-key"] = options.apiKey;

      function send(payload: Record<string, unknown>): void {
        if (!closed) socket.send(JSON.stringify(payload));
      }

      const socket = openSocket(url, { headers, ...(proxy ? { proxy } : {}) }, {
        open() {
          send(buildSetupMessage());
        },
        message(text) {
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(text) as Record<string, unknown>;
          } catch {
            return;
          }
          onServer(event);
        },
        close(code, reason) {
          closed = true;
          downEncoder.destroy();
          plan.decoder?.destroy();
          if (!closing) {
            emit({ type: "error", error: new Error(`Gemini 实时连接断开 ${code} ${reason}`.trim()) });
          }
        },
      });

      function buildSetupMessage(): Record<string, unknown> {
        const generationConfig: Record<string, unknown> = {
          responseModalities: ["AUDIO"],
        };
        if (options.voice?.trim()) {
          generationConfig.speechConfig = {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: options.voice.trim() },
            },
          };
        }

        const setup: Record<string, unknown> = {
          model: modelResource,
          generationConfig,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        };

        if (config.instructions.trim()) {
          setup.systemInstruction = {
            parts: [{ text: config.instructions.trim() }],
          };
        }

        if (config.tools.length > 0) {
          setup.tools = [
            {
              functionDeclarations: geminiTools(config.tools, toolNames, usedToolNames),
            },
          ];
        }

        return { setup };
      }

      function sendAudioChunk(pcmBytes: Uint8Array): void {
        send({
          realtimeInput: {
            audio: {
              mimeType: `audio/pcm;rate=${UPLINK_RATE}`,
              data: Buffer.from(pcmBytes).toString("base64"),
            },
          },
        });
      }

      function sendTextNow(text: string): void {
        const trimmed = text.trim();
        if (!trimmed || closing) return;
        send({
          clientContent: {
            turns: [
              {
                role: "user",
                parts: [{ text: trimmed }],
              },
            ],
            turnComplete: true,
          },
        });
      }

      function ensureSpeechStarted(): void {
        speechSeen = true;
        if (speechEmitted) return;
        speechEmitted = true;
        emit({ type: "speech.started" });
      }

      function flushInputTranscript(): void {
        const text = pendingInputTranscript.trim();
        pendingInputTranscript = "";
        if (!text) return;
        speechSeen = true;
        emit({ type: "transcript", text, final: true });
      }

      function ensureReplyStarted(): void {
        if (replyOpen) return;
        replyOpen = true;
        replyInterrupted = false;
        emit({ type: "reply.started" });
      }

      function closeReply(notify: boolean): void {
        if (!replyOpen) return;
        replyOpen = false;
        if (notify) emit({ type: "reply.done" });
      }

      function resetDownlinkAudio(): void {
        downBuffer = new Int16Array(0);
        downOddByte = undefined;
        downResampler.reset();
      }

      function flushDownFrames(partial = false): void {
        while (downBuffer.length >= DOWNLINK_FRAME_SAMPLES) {
          encodeAndEmit(downBuffer.subarray(0, DOWNLINK_FRAME_SAMPLES));
          downBuffer = downBuffer.slice(DOWNLINK_FRAME_SAMPLES);
        }
        if (partial && downBuffer.length > 0) {
          const padded = new Int16Array(DOWNLINK_FRAME_SAMPLES);
          padded.set(downBuffer);
          downBuffer = new Int16Array(0);
          encodeAndEmit(padded);
        }
      }

      function encodeAndEmit(pcm: Int16Array): void {
        let data: Uint8Array;
        try {
          data = downEncoder.encode(pcm);
        } catch (err) {
          emit({ type: "error", error: errorOf(err), recoverable: true });
          return;
        }
        if (data.length === 0) return;
        emit({
          type: "audio",
          frame: { format: GEMINI_REALTIME_FORMAT, seq: seq++, data },
        });
      }

      function pushDownlinkPcm(base64Data: string, mimeType: string): void {
        const rate = parsePcmRate(mimeType) ?? DOWNLINK_DEFAULT_RATE;
        if (rate !== downResampler.from) {
          downResampler = new PcmResampler(rate, GEMINI_REALTIME_FORMAT.sampleRate);
        }
        let data: Uint8Array = Buffer.from(base64Data, "base64");
        if (downOddByte) data = concat([downOddByte, data]);
        if (data.length % 2 === 1) {
          downOddByte = data.slice(-1);
          data = data.subarray(0, data.length - 1);
        }
        if (data.length < 2) return;
        const pcm = bytesToPcm(data);
        downBuffer = concatPcm([downBuffer, downResampler.push(pcm)]);
        flushDownFrames();
      }

      function onServer(event: Record<string, unknown>): void {
        if (closing || closed) return;

        if ("setupComplete" in event) {
          ready = true;
          for (const chunk of pendingAudio) sendAudioChunk(chunk);
          pendingAudio.length = 0;
          pendingMs = 0;
          for (const text of pendingTexts) sendTextNow(text);
          pendingTexts.length = 0;
        }

        if (isRecord(event.serverContent)) {
          handleServerContent(event.serverContent);
        }

        if (isRecord(event.toolCall)) {
          handleToolCall(event.toolCall);
        }

        if (isRecord(event.toolCallCancellation)) {
          handleToolCallCancellation(event.toolCallCancellation);
        }

        if (isRecord(event.usageMetadata)) {
          const usage = readUsage(event.usageMetadata, model);
          if (usage.length > 0) emit({ type: "usage", usage });
        }

        if (isRecord(event.error)) {
          const code = event.error.code ?? event.error.status ?? "";
          const msg = event.error.message ?? "";
          emit({
            type: "error",
            error: new Error(`Gemini 实时出错 ${String(code)} ${String(msg)}`.trim()),
            recoverable: true,
          });
        }
      }

      function handleServerContent(sc: Record<string, unknown>): void {
        if (isRecord(sc.voiceActivity) && sc.voiceActivity.voiceActivityType === "ACTIVITY_START") {
          ensureSpeechStarted();
        }

        if (sc.interrupted === true) {
          replyInterrupted = true;
          resetDownlinkAudio();
          closeReply(true);
          ensureSpeechStarted();
        }

        if (isRecord(sc.inputTranscription)) {
          const text = typeof sc.inputTranscription.text === "string" ? sc.inputTranscription.text : "";
          if (text) {
            ensureSpeechStarted();
            pendingInputTranscript += text;
          }
          if (sc.inputTranscription.finished === true) {
            flushInputTranscript();
          }
        }

        if (isRecord(sc.modelTurn) && Array.isArray(sc.modelTurn.parts)) {
          flushInputTranscript();
          for (const part of sc.modelTurn.parts) {
            if (!isRecord(part)) continue;
            if (isRecord(part.inlineData) && typeof part.inlineData.data === "string") {
              const mime = typeof part.inlineData.mimeType === "string" ? part.inlineData.mimeType : "audio/pcm";
              if (mime.startsWith("audio/pcm") && !replyInterrupted) {
                ensureReplyStarted();
                pushDownlinkPcm(part.inlineData.data, mime);
              }
            }
          }
        }

        if (isRecord(sc.outputTranscription)) {
          const text = typeof sc.outputTranscription.text === "string" ? sc.outputTranscription.text : "";
          if (text && !replyInterrupted) {
            flushInputTranscript();
            ensureReplyStarted();
            emit({ type: "reply.text", text });
          }
        }

        if (sc.generationComplete === true && !replyInterrupted) {
          flushDownFrames(true);
        }

        if (sc.turnComplete === true) {
          if (!replyInterrupted) {
            flushDownFrames(true);
          }
          if (pendingInputTranscript.trim()) {
            flushInputTranscript();
          } else if (speechEmitted && !replyOpen && !replyInterrupted) {
            emit({ type: "speech.cancelled" });
          }
          closeReply(true);
          replyInterrupted = false;
          speechEmitted = false;
        }
      }

      function handleToolCall(tc: Record<string, unknown>): void {
        const rawCalls = Array.isArray(tc.functionCalls) ? tc.functionCalls : [];
        const calls: ToolCall[] = [];
        for (const item of rawCalls) {
          if (!isRecord(item)) continue;
          const sanitizedName = stringOf(item.name);
          if (!sanitizedName) continue;
          const id = stringOf(item.id) ?? crypto.randomUUID();
          cancelledCallIds.delete(id);
          callSanitizedNames.set(id, sanitizedName);
          calls.push({
            id,
            name: toolNames.get(sanitizedName) ?? sanitizedName,
            arguments: argumentsOf(item.args),
          });
        }
        if (calls.length > 0) {
          flushInputTranscript();
          emit({ type: "tool_calls", calls });
        }
      }

      function handleToolCallCancellation(cancel: Record<string, unknown>): void {
        const ids = Array.isArray(cancel.ids) ? cancel.ids : [];
        for (const id of ids) {
          if (typeof id === "string" && id) cancelledCallIds.add(id);
        }
      }

      return {
        pushAudio(frame) {
          if (closing || closed) return;
          const pcm = decodeInput(frame, plan);
          if (!pcm) return;
          const resampled = plan.resampler.push(pcm);
          if (resampled.length === 0) return;
          upBuffer = concatPcm([upBuffer, resampled]);
          while (upBuffer.length >= UPLINK_FRAME_SAMPLES) {
            const chunk = pcmToBytes(upBuffer.subarray(0, UPLINK_FRAME_SAMPLES)).slice();
            upBuffer = upBuffer.slice(UPLINK_FRAME_SAMPLES);
            if (ready) {
              sendAudioChunk(chunk);
            } else {
              pendingAudio.push(chunk);
              pendingMs += 20;
              while (pendingMs > MAX_PENDING_MS && pendingAudio.length > 0) {
                pendingAudio.shift();
                pendingMs -= 20;
              }
            }
          }
        },
        commit() {
          if (!ready || closing || !speechSeen) return false;
          speechSeen = false;
          if (upBuffer.length > 0) {
            const padded = new Int16Array(UPLINK_FRAME_SAMPLES);
            padded.set(upBuffer);
            upBuffer = new Int16Array(0);
            sendAudioChunk(pcmToBytes(padded).slice());
          }
          plan.resampler.reset();
          send({ realtimeInput: { audioStreamEnd: true } });
          return true;
        },
        cancel() {
          resetDownlinkAudio();
          replyInterrupted = true;
          closeReply(true);
        },
        submitToolResults(results) {
          if (closing || closed || !ready) return;
          const functionResponses: Record<string, unknown>[] = [];
          for (const result of results) {
            if (!result.callId) continue;
            if (cancelledCallIds.has(result.callId)) {
              cancelledCallIds.delete(result.callId);
              callSanitizedNames.delete(result.callId);
              continue;
            }
            const name = callSanitizedNames.get(result.callId) ?? "";
            callSanitizedNames.delete(result.callId);
            if (!name) continue;
            functionResponses.push({
              id: result.callId,
              name,
              response: { result: result.content },
            });
          }
          if (functionResponses.length > 0) {
            send({ toolResponse: { functionResponses } });
          }
        },
        sendText(text) {
          const trimmed = text.trim();
          if (!trimmed || closing || closed) return;
          replyInterrupted = false;
          if (ready) sendTextNow(trimmed);
          else pendingTexts.push(trimmed);
        },
        close() {
          if (closing || closed) return;
          closing = true;
          closeReply(false);
          resetDownlinkAudio();
          socket.close();
        },
      };
    },
  };
}

function buildWsUrl(customUrl: string | undefined, apiKey: string): string {
  const base = customUrl?.trim() || DEFAULT_WS_URL;
  if (!apiKey) return base;
  try {
    const parsed = new URL(base);
    if (!parsed.searchParams.has("key") && !parsed.searchParams.has("access_token")) {
      parsed.searchParams.set("key", apiKey);
    }
    return parsed.toString();
  } catch {
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}key=${encodeURIComponent(apiKey)}`;
  }
}

function resolveProxy(explicit: string | undefined): string | undefined {
  const candidates = [
    explicit,
    process.env.GEMINI_PROXY,
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function parsePcmRate(mimeType: string): number | undefined {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match) return undefined;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

function inputPlan(format: AudioFormat): InputPlan | undefined {
  const rates = [8000, 12000, 16000, 24000, 48000] as const;
  if (format.channels !== 1 || !rates.includes(format.sampleRate as (typeof rates)[number])) return undefined;
  if (format.codec !== "opus" && format.codec !== "pcm16") return undefined;
  const decoder = format.codec === "opus" ? new OpusDecoder(format.sampleRate as (typeof rates)[number], 1) : undefined;
  return {
    codec: format.codec,
    sampleRate: format.sampleRate,
    decoder,
    resampler: new PcmResampler(format.sampleRate, UPLINK_RATE),
  };
}

function decodeInput(frame: AudioFrame, plan: InputPlan): Int16Array | undefined {
  if (plan.codec === "opus") {
    try {
      return plan.decoder!.decode(frame.data);
    } catch {
      return undefined;
    }
  }
  let bytes = frame.data;
  if (bytes.length % 2 === 1) bytes = bytes.slice(0, bytes.length - 1);
  return bytes.length >= 2 ? bytesToPcm(bytes) : undefined;
}

function geminiTools(tools: ToolSpec[], names: Map<string, string>, used: Set<string>): Record<string, unknown>[] {
  return tools.map((tool) => {
    const name = geminiToolName(tool.name, used);
    names.set(name, tool.name);
    const parameters = tool.parameters ? sanitizeGeminiSchema(tool.parameters) : undefined;
    const hasObjectWithoutProps =
      parameters &&
      parameters.type === "object" &&
      !isRecord(parameters.properties) &&
      !Array.isArray(parameters.anyOf);
    const decl: Record<string, unknown> = {
      name,
      description: tool.description.trim() || `调用工具 ${tool.name}`,
    };
    if (parameters && !hasObjectWithoutProps && Object.keys(parameters).length > 0) {
      decl.parameters = parameters;
    }
    return decl;
  });
}

/** 递归清洗 JSON Schema，仅保留 Gemini Schema 支持的字段，剔除 additionalProperties/$schema 等不支持字段。 */
export function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  if (typeof schema.type === "string" && schema.type.trim()) {
    out.type = schema.type.trim();
  } else if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t): t is string => typeof t === "string" && t.trim() !== "");
    if (types.includes("null")) out.nullable = true;
    const nonNull = types.find((t) => t !== "null");
    if (nonNull) out.type = nonNull;
  }

  if (typeof schema.description === "string" && schema.description !== "") {
    out.description = schema.description;
  }
  if (typeof schema.format === "string" && schema.format !== "") {
    out.format = schema.format;
  }
  if (typeof schema.nullable === "boolean") {
    out.nullable = schema.nullable;
  }

  if (Array.isArray(schema.enum)) {
    const values = schema.enum.filter((v) => v !== undefined && v !== null);
    if (values.length > 0) out.enum = values;
  }

  if (typeof schema.minimum === "number" && Number.isFinite(schema.minimum)) out.minimum = schema.minimum;
  if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum)) out.maximum = schema.maximum;
  if (typeof schema.minLength === "number" && Number.isFinite(schema.minLength)) out.minLength = schema.minLength;
  if (typeof schema.maxLength === "number" && Number.isFinite(schema.maxLength)) out.maxLength = schema.maxLength;
  if (typeof schema.minItems === "number" && Number.isFinite(schema.minItems)) out.minItems = schema.minItems;
  if (typeof schema.maxItems === "number" && Number.isFinite(schema.maxItems)) out.maxItems = schema.maxItems;
  if (typeof schema.pattern === "string" && schema.pattern !== "") out.pattern = schema.pattern;

  if (isRecord(schema.items)) {
    out.items = sanitizeGeminiSchema(schema.items);
  }

  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .map((item) => sanitizeGeminiSchema(item))
      .filter((item) => Object.keys(item).length > 0);
    if (branches.length > 0) out.anyOf = branches;
  }

  let propKeys: Set<string> | undefined;
  if (isRecord(schema.properties)) {
    const cleanProps: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema.properties)) {
      if (isRecord(val)) {
        cleanProps[key] = sanitizeGeminiSchema(val);
      }
    }
    const keys = Object.keys(cleanProps);
    if (keys.length > 0) {
      out.properties = cleanProps;
      propKeys = new Set(keys);
    }
  }

  if (Array.isArray(schema.required)) {
    const req = schema.required.filter(
      (item): item is string => typeof item === "string" && (!propKeys || propKeys.has(item)),
    );
    if (req.length > 0) out.required = req;
  }

  return out;
}

/** Gemini 工具名只能包含字母、数字、下划线，且以字母或下划线开头（最长 64 字符）。 */
export function geminiToolName(raw: string, used: Set<string>): string {
  let name = raw.replaceAll(/[^A-Za-z0-9_]/g, "_");
  if (!name) name = "tool";
  if (!/^[A-Za-z_]/.test(name)) name = `_${name}`;
  name = name.slice(0, 64);
  let candidate = name;
  let index = 2;
  while (used.has(candidate)) {
    const suffix = `_${index}`;
    candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

function argumentsOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "{}";
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

function readUsage(usage: Record<string, unknown>, model: string): Usage[] {
  const entries: [string, unknown][] = [
    ["input_tokens", usage.promptTokenCount],
    ["output_tokens", usage.responseTokenCount ?? usage.candidatesTokenCount],
  ];
  return entries
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0)
    .map(([unit, units]) => ({
      provider: "gemini-realtime",
      model,
      unit,
      units,
      estimated: false,
    }));
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function noopConnection(): RealtimeConnection {
  return {
    pushAudio() {},
    commit: () => false,
    cancel() {},
    submitToolResults() {},
    sendText() {},
    close() {},
  };
}

function webSocket(
  url: string,
  connectOptions: GeminiSocketConnectOptions,
  on: GeminiSocketHandlers,
): GeminiSocket {
  let ws: WebSocket;
  try {
    const wsOpts: { headers: Record<string, string>; proxy?: string } = {
      headers: connectOptions.headers,
    };
    if (connectOptions.proxy) wsOpts.proxy = connectOptions.proxy;
    ws = new WebSocket(url, wsOpts as unknown as string[]);
  } catch (err) {
    queueMicrotask(() => on.close(1006, errorOf(err).message));
    return { send() {}, close() {} };
  }
  ws.onopen = () => on.open();
  ws.onmessage = (e) => {
    const data: unknown = e.data;
    if (typeof data === "string") {
      on.message(data);
    } else if (data instanceof ArrayBuffer) {
      on.message(new TextDecoder().decode(data));
    } else if (ArrayBuffer.isView(data)) {
      on.message(new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
    } else if (data instanceof Blob) {
      void data.text().then((text) => on.message(text));
    }
  };
  ws.onclose = (e) => on.close(e.code, e.reason);
  return {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => ws.close(1000, "closed"),
  };
}
