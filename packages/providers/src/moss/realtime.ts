import {
  OpusDecoder,
  OpusEncoder,
  bytesToPcm,
  concat,
  concatPcm,
  pcmToBytes,
} from "@voxengine/audio";
import type { AudioFormat, AudioFrame, ToolSpec, Usage } from "@voxengine/protocol";
import type { RealtimeConnection, RealtimeEvent, RealtimeModel, RealtimeOptions, ToolCall } from "../types.ts";

/** 下行格式：网关和终端沿用豆包实时语音的 Opus 24 kHz 单声道 20 ms。 */
export const MOSS_REALTIME_FORMAT: AudioFormat = { codec: "opus", sampleRate: 24000, channels: 1, frameMs: 20 };

/** MOSS-Live 的 PCM 音频，统一按 20 ms 一帧下发/上行。 */
const UPLINK_RATE = 16000;
const UPLINK_FRAME_SAMPLES = UPLINK_RATE * 0.02;
const SILENCE_AFTER_MS = 120;
const DOWNLINK_FRAME_SAMPLES = MOSS_REALTIME_FORMAT.sampleRate * 0.02;
/** 会话建好之前最多攒这么多毫秒上行音频，建好后补发。 */
const MAX_PENDING_MS = 3000;
/** 主动挂断后等 session.closed（顺带收用量）的最长时间。 */
const CLOSE_WAIT_MS = 5000;

export interface MossSocketHandlers {
  open(): void;
  /** 服务端文本事件或二进制音频。 */
  message(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface MossSocket {
  send(data: string | Uint8Array): void;
  close(): void;
}

export type MossOneShotMode = "instructions" | "speech";
export type MossWakePolicy = "speech" | "speech_and_vision" | "none";

export interface MossRealtimeOptions {
  /** MOSS 平台 API Key，只能放在 WebSocket 握手请求头。 */
  apiKey: string;
  /** 音色名，连上后通过 change_voice 设置。 */
  voice?: string;
  model?: string;
  /** 完整 WebSocket 地址；默认按 model 拼官方地址。 */
  url?: string;
  /** sendText 用 response.create.instructions（生成回答）还是 speech（逐字播报）。默认 instructions。 */
  oneShotMode?: MossOneShotMode;
  /** 平台待机休眠秒数。MOSS 只接受 5–60；未设置则不下发。 */
  idleTimeoutS?: number;
  wakePolicy?: MossWakePolicy;
  /** 换掉 WebSocket。测试用。 */
  socket?: (url: string, headers: Record<string, string>, on: MossSocketHandlers) => MossSocket;
}

interface MossCall {
  id: string;
  name: string;
  arguments: string;
}

interface ChunkState {
  id?: string;
  durationMs: number;
  endsAt: number;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface MossRun {
  id: string;
  turnId?: string;
  text: string;
  sentText: string;
  open: boolean;
  audioStarted: boolean;
  audioDone: boolean;
  stopped: boolean;
  startedAt?: number;
  timelineMs: number;
  chunks: ChunkState[];
  pendingChunks: number;
  completedSent: boolean;
  stoppedSent: boolean;
}

interface InputPlan {
  codec: "opus" | "pcm16";
  sampleRate: number;
  decoder?: OpusDecoder;
  resampler: PcmResampler;
}

/**
 * MOSS-Live-1.1 端到端实时语音。
 *
 * 协议是 JSON action/data 事件加独立二进制 PCM 帧。这里把 48 kHz 下行重采样成
 * 24 kHz 再编成 Opus，网关和小智终端不用为 MOSS 单独适配。播放回执按实际音频
 * 时长打表：每个 response.audio.context 对应下一条二进制音频，片段到点才回
 * playback.chunk.completed。
 */
export function mossRealtime(options: MossRealtimeOptions): RealtimeModel {
  const model = options.model ?? "moss-live-1.1";
  const url = options.url ?? `wss://api.mosi.cn/v1/realtime?model=${encodeURIComponent(model)}`;
  const oneShotMode = options.oneShotMode ?? "instructions";
  const openSocket = options.socket ?? webSocket;

  return {
    name: "moss-realtime",
    format: MOSS_REALTIME_FORMAT,
    liveTranscripts: true,
    connect(config: RealtimeOptions, emit: (event: RealtimeEvent) => void): RealtimeConnection {
      const plan = inputPlan(config.input);
      if (!plan) {
        queueMicrotask(() =>
          emit({
            type: "error",
            error: new Error(`MOSS 实时收不了 ${config.input.codec}/${config.input.sampleRate}`),
          }),
        );
        return noopConnection();
      }

      let ready = false;
      let attached = false;
      let sessionConfigured = false;
      let mediaConfigured = false;
      let closing = false;
      let closed = false;
      let sessionId: string | undefined;
      let sessionUpdateSent = false;
      let speechSeen = false;
      let seq = 0;

      const pending: Uint8Array[] = [];
      let pendingMs = 0;
      const pendingTexts: string[] = [];

      let upBuffer: Int16Array = new Int16Array(0);
      let lastUplinkAt = 0;
      let silenceTimer: ReturnType<typeof setInterval> | undefined;
      let downBuffer: Int16Array = new Int16Array(0);
      let downOddByte: Uint8Array | undefined;
      let downResampler = new PcmResampler(48_000, MOSS_REALTIME_FORMAT.sampleRate);
      const downEncoder = new OpusEncoder(24_000, MOSS_REALTIME_FORMAT.channels);
      let pendingContext:
        | { runId?: string; turnId?: string; chunkId?: string; durationMs?: number }
        | undefined;

      const runs = new Map<string, MossRun>();
      const ended = new Set<string>();
      let activeRunId: string | undefined;

      const toolNames = new Map<string, string>();
      const usedToolNames = new Set<string>();
      const seenCalls = new Set<string>();
      let bufferedCalls: MossCall[] = [];
      let callTimer: ReturnType<typeof setTimeout> | undefined;
      const pendingResults = new Map<string, string>();
      const confirmedResults = new Set<string>();
      let toolResponseTimer: ReturnType<typeof setTimeout> | undefined;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      const playbackTimers = new Set<ReturnType<typeof setTimeout>>();

      function send(event: Record<string, unknown>): void {
        if (!closed) socket.send(JSON.stringify(event));
      }

      function sendBinary(data: Uint8Array): void {
        if (!closed) socket.send(data);
      }

      const socket = openSocket(url, { Authorization: `Bearer ${options.apiKey}` }, {
        open() {
          send({ action: "attach_session", session_id: null });
        },
        message(data) {
          if (typeof data === "string") {
            let event: Record<string, unknown>;
            try {
              event = JSON.parse(data) as Record<string, unknown>;
            } catch {
              return;
            }
            onServer(event);
          } else {
            onAudio(data);
          }
        },
        close(code, reason) {
          closed = true;
          clearTimers();
          downEncoder.destroy();
          plan.decoder?.destroy();
          if (!closing) {
            emit({ type: "error", error: new Error(`MOSS 实时连接断开 ${code} ${reason}`) });
          }
        },
      });

      function clearTimers(): void {
        clearTimeout(callTimer);
        clearTimeout(toolResponseTimer);
        clearTimeout(closeTimer);
        stopSilencePump();
        for (const timer of playbackTimers) clearTimeout(timer);
        playbackTimers.clear();
      }

      /** MOSS 依赖连续音频流判断说话结束，设备停止推流后由这里补静音。 */
      function startSilencePump(): void {
        if (silenceTimer) return;
        lastUplinkAt = Date.now();
        const timer = setInterval(() => {
          if (!ready || closing || closed) return;
          if (Date.now() - lastUplinkAt < SILENCE_AFTER_MS) return;
          sendBinary(new Uint8Array(UPLINK_FRAME_SAMPLES * 2));
        }, 20);
        (timer as { unref?: () => void }).unref?.();
        silenceTimer = timer;
      }

      function stopSilencePump(): void {
        if (!silenceTimer) return;
        clearInterval(silenceTimer);
        silenceTimer = undefined;
      }

      function maybeReady(): void {
        if (ready || !attached || !sessionConfigured || !mediaConfigured || closing) return;
        ready = true;
        send({ action: "mic_state", enabled: true });
        startSilencePump();
        for (const frame of pending) sendBinary(frame);
        pending.length = 0;
        pendingMs = 0;
        for (const text of pendingTexts) sendTextNow(text);
        pendingTexts.length = 0;
      }

      function buildSessionUpdate(): Record<string, unknown> {
        const session: Record<string, unknown> = {};
        if (config.instructions.trim()) session.instructions = config.instructions.trim();
        if (config.tools.length > 0) session.tools = mossTools(config.tools, toolNames, usedToolNames);
        if (options.idleTimeoutS !== undefined) {
          const seconds = options.idleTimeoutS === 0 ? 0 : Math.min(60, Math.max(5, Math.round(options.idleTimeoutS)));
          session.idle_timeout_s = seconds;
        }
        if (options.wakePolicy) session.wake_policy = { type: options.wakePolicy };
        return session;
      }

      function onAttached(data: Record<string, unknown>): void {
        attached = true;
        sessionId = typeof data.session_id === "string" ? data.session_id : undefined;
        if (options.voice) send({ action: "change_voice", voice_name: options.voice });
        const session = buildSessionUpdate();
        if (Object.keys(session).length > 0) {
          sessionUpdateSent = true;
          sessionConfigured = false;
          send({ action: "session.update", session });
        } else {
          sessionConfigured = true;
        }
        send({
          action: "media.configure",
          output_audio: { format: "pcm16", sample_rate: 48_000 },
          input_audio: { format: "pcm16" },
          playback: "client",
        });
        maybeReady();
      }

      function onAudio(bytes: Uint8Array): void {
        if (closing || closed) return;
        const context = pendingContext;
        pendingContext = undefined;
        const run = context ? runFor(context, true) : activeRun();
        if (run?.stopped) return;

        const rawSamples = bytes.length / 2;
        const chunkDurationMs = context?.durationMs ?? (rawSamples / downResampler.from) * 1000;

        let data = bytes;
        if (downOddByte) data = concat([downOddByte, data]);
        if (data.length % 2 === 1) {
          downOddByte = data.slice(-1);
          data = data.subarray(0, data.length - 1);
        }
        if (data.length >= 2) {
          const pcm = bytesToPcm(data);
          downBuffer = concatPcm([downBuffer, downResampler.push(pcm)]);
          flushDownFrames();
        }

        if (context && run) {
          run.audioStarted = true;
          ensureReply(run);
          scheduleChunk(run, context.chunkId, chunkDurationMs);
        }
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
          frame: { format: MOSS_REALTIME_FORMAT, seq: seq++, data },
        });
      }

      function runFor(ref: { runId?: string; turnId?: string }, create: boolean): MossRun | undefined {
        const id = ref.runId || activeRunId;
        if (!id) return undefined;
        let run = runs.get(id);
        if (!run && create) {
          run = {
            id,
            turnId: ref.turnId,
            text: "",
            sentText: "",
            open: false,
            audioStarted: false,
            audioDone: false,
            stopped: false,
            timelineMs: 0,
            chunks: [],
            pendingChunks: 0,
            completedSent: false,
            stoppedSent: false,
          };
          runs.set(id, run);
        }
        if (run && ref.turnId) run.turnId = ref.turnId;
        return run;
      }

      function activeRun(): MossRun | undefined {
        return activeRunId ? runs.get(activeRunId) : undefined;
      }

      function ensureReply(run: MossRun): boolean {
        if (run.stopped || ended.has(run.id)) return false;
        if (run.open) return true;
        const previous = activeRun();
        if (previous && previous !== run && previous.open) endRun(previous, true);
        run.open = true;
        activeRunId = run.id;
        emit({ type: "reply.started" });
        return true;
      }

      function endRun(run: MossRun, notify: boolean): void {
        ended.add(run.id);
        if (!run.open) return;
        run.open = false;
        if (notify) emit({ type: "reply.done" });
      }

      function scheduleChunk(run: MossRun, chunkId: string | undefined, durationMs: number): void {
        if (run.stopped) return;
        if (run.startedAt === undefined) run.startedAt = Date.now();
        const start = run.startedAt + run.timelineMs;
        run.timelineMs += Math.max(0, durationMs);
        const chunk: ChunkState = {
          id: chunkId,
          durationMs: Math.max(0, durationMs),
          endsAt: start + Math.max(0, durationMs),
          done: false,
        };
        run.chunks.push(chunk);
        run.pendingChunks += 1;
        const delay = Math.max(0, chunk.endsAt - Date.now());
        const timer = setTimeout(() => {
          playbackTimers.delete(timer);
          if (chunk.done || run.stopped) return;
          chunk.done = true;
          run.pendingChunks = Math.max(0, run.pendingChunks - 1);
          if (chunk.id) {
            send({
              action: "playback.chunk.completed",
              run_id: run.id,
              turn_id: run.turnId ?? "",
              chunk_id: chunk.id,
            });
          }
          maybePlaybackCompleted(run);
        }, delay);
        chunk.timer = timer;
        playbackTimers.add(timer);
      }

      function maybePlaybackCompleted(run: MossRun): void {
        if (!run.audioDone || run.pendingChunks > 0 || run.completedSent || run.stopped) return;
        run.completedSent = true;
        if (!run.audioStarted && run.timelineMs === 0) return;
        send({
          action: "playback.completed",
          run_id: run.id,
          turn_id: run.turnId ?? "",
        });
      }

      /** 先确认已经完整播完的片段，再回报未完成队首片段的播放进度。 */
      function stopPlayback(run: MossRun): void {
        const now = Date.now();
        let played = 0;
        for (const chunk of run.chunks) {
          if (chunk.done) continue;
          if (chunk.endsAt <= now) {
            chunk.done = true;
            run.pendingChunks = Math.max(0, run.pendingChunks - 1);
            if (chunk.id) {
              send({
                action: "playback.chunk.completed",
                run_id: run.id,
                turn_id: run.turnId ?? "",
                chunk_id: chunk.id,
              });
            }
          } else {
            played = Math.max(
              0,
              Math.min(chunk.durationMs, Math.round(now - (chunk.endsAt - chunk.durationMs))),
            );
            break;
          }
        }
        for (const chunk of run.chunks) {
          if (chunk.timer) clearTimeout(chunk.timer);
        }
        run.chunks = [];
        run.pendingChunks = 0;
        run.stopped = true;
        pendingContext = undefined;
        downBuffer = new Int16Array(0);
        downOddByte = undefined;
        downResampler.reset();
        if (run.stoppedSent || (run.startedAt === undefined && !run.audioStarted)) return;
        run.stoppedSent = true;
        send({
          action: "playback.stopped",
          run_id: run.id,
          turn_id: run.turnId ?? "",
          played_audio_ms: played,
        });
      }

      function setText(run: MossRun, text: string, final: boolean): void {
        if (run.stopped || ended.has(run.id)) return;
        let delta = "";
        if (text.startsWith(run.sentText)) delta = text.slice(run.sentText.length);
        else if (!run.sentText) delta = text;
        run.text = text;
        if (!delta) return;
        if (!ensureReply(run)) return;
        run.sentText = text;
        emit({ type: "reply.text", text: delta });
        if (final) maybePlaybackCompleted(run);
      }

      function bufferCall(call: MossCall): void {
        if (!call.id || !call.name || seenCalls.has(call.id)) return;
        seenCalls.add(call.id);
        bufferedCalls.push(call);
        clearTimeout(callTimer);
        callTimer = setTimeout(flushCalls, 30);
      }

      function flushCalls(): void {
        clearTimeout(callTimer);
        if (bufferedCalls.length === 0) return;
        const calls = bufferedCalls;
        bufferedCalls = [];
        const run = activeRun();
        if (run) ensureReply(run);
        emit({
          type: "tool_calls",
          calls: calls.map((call) => ({ ...call, name: toolNames.get(call.name) ?? call.name })),
        });
      }

      function submitToolResultsNow(reason: "confirmed" | "timeout"): void {
        clearTimeout(toolResponseTimer);
        if (pendingResults.size === 0) return;
        const ids = [...pendingResults.keys()];
        if (reason === "confirmed") {
          if (!ids.every((id) => confirmedResults.has(id))) {
            toolResponseTimer = setTimeout(() => submitToolResultsNow("timeout"), 60);
            return;
          }
        }
        for (const id of ids) {
          pendingResults.delete(id);
          confirmedResults.delete(id);
        }
        send({
          action: "response.create",
          event_id: crypto.randomUUID(),
          response: { call_ids: ids },
        });
      }

      function onServer(event: Record<string, unknown>): void {
        const action = typeof event.action === "string" ? event.action : "";
        const data = isRecord(event.data) ? event.data : event;
        switch (action) {
          case "session_attached":
            onAttached(data);
            break;
          case "session.updated": {
            const error = errorText(data.error);
            if (error) emit({ type: "error", error: new Error(`MOSS session.update 失败：${error}`), recoverable: true });
            sessionConfigured = true;
            maybeReady();
            break;
          }
          case "media.configured": {
            const error = errorText(data.error);
            if (error) emit({ type: "error", error: new Error(`MOSS media.configure 失败：${error}`), recoverable: true });
            const output = isRecord(data.output_audio) ? data.output_audio : undefined;
            if (output && typeof output.format === "string" && output.format !== "pcm16") {
              emit({
                type: "error",
                error: new Error(`MOSS 下行音频格式 ${output.format} 不受支持，需要 pcm16`),
                recoverable: true,
              });
            }
            if (output && typeof output.sample_rate === "number" && output.sample_rate > 0) {
              if (output.sample_rate !== downResampler.from) {
                downResampler = new PcmResampler(output.sample_rate, MOSS_REALTIME_FORMAT.sampleRate);
              }
            }
            mediaConfigured = true;
            maybeReady();
            break;
          }
          case "input.speech.started":
            speechSeen = true;
            emit({ type: "speech.started" });
            break;
          case "input.speech.stopped":
            break;
          case "input.transcript.done": {
            const text = typeof data.text === "string" ? data.text : "";
            if (!text.trim()) {
              emit({ type: "speech.cancelled" });
            } else {
              speechSeen = true;
              emit({ type: "transcript", text, final: true });
            }
            break;
          }
          case "input.completed": {
            if (data.outcome === "no_response") emit({ type: "speech.cancelled" });
            break;
          }
          case "response.created": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (run) {
              const previous = activeRun();
              if (previous && previous !== run && previous.open) endRun(previous, true);
              ensureReply(run);
            }
            break;
          }
          case "response.audio.started": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (!run) break;
            run.audioStarted = true;
            ensureReply(run);
            break;
          }
          case "response.audio.context": {
            pendingContext = {
              runId: stringOf(data.run_id),
              turnId: stringOf(data.turn_id),
              chunkId: stringOf(data.chunk_id),
              durationMs: typeof data.duration_ms === "number" ? data.duration_ms : undefined,
            };
            break;
          }
          case "response.audio.done": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (!run) break;
            flushDownFrames(true);
            run.audioDone = true;
            maybePlaybackCompleted(run);
            endRun(run, true);
            break;
          }
          case "response.audio.stop": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (!run) break;
            stopPlayback(run);
            flushCalls();
            endRun(run, true);
            break;
          }
          case "response.interrupted": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (!run) break;
            stopPlayback(run);
            flushCalls();
            endRun(run, true);
            break;
          }
          case "response.ended": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            flushCalls();
            if (!run) break;
            if (data.status === "aborted") stopPlayback(run);
            endRun(run, true);
            break;
          }
          case "output.transcript.updated": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (run && typeof data.text === "string") setText(run, data.text, false);
            break;
          }
          case "output.transcript.done": {
            const run = runFor({ runId: stringOf(data.run_id), turnId: stringOf(data.turn_id) }, true);
            if (run && typeof data.text === "string") setText(run, data.text, true);
            break;
          }
          case "response.function_call_arguments.done": {
            for (const call of readCalls(data)) bufferCall(call);
            break;
          }
          case "response.done": {
            for (const call of readResponseCalls(data)) bufferCall(call);
            flushCalls();
            break;
          }
          case "conversation.item.created": {
            const item = isRecord(data.item) ? data.item : undefined;
            if (item?.type === "function_call_output") {
              const callId = stringOf(item.call_id);
              if (callId && pendingResults.has(callId)) {
                confirmedResults.add(callId);
                clearTimeout(toolResponseTimer);
                toolResponseTimer = setTimeout(() => submitToolResultsNow("confirmed"), 30);
              }
            }
            break;
          }
          case "session.closed": {
            const usage = readUsage(data, model);
            if (usage.length > 0) emit({ type: "usage", usage });
            socket.close();
            break;
          }
          case "error": {
            const error = isRecord(data.error) ? data.error : data;
            const code = error.code ?? error.type ?? "";
            emit({
              type: "error",
              error: new Error(`MOSS 实时出错 ${String(code)} ${String(error.message ?? "")}`.trim()),
              recoverable: true,
            });
            break;
          }
        }
      }

      function sendTextNow(text: string): void {
        const trimmed = text.trim();
        if (!trimmed || closing) return;
        const value = oneShotMode === "speech" ? trimmed.slice(0, 2000) : trimmed.slice(0, 4000);
        send({
          action: "response.create",
          event_id: crypto.randomUUID(),
          response: oneShotMode === "speech" ? { speech: value } : { instructions: value },
        });
      }

      return {
        pushAudio(frame) {
          if (closing || closed) return;
          const pcm = decodeInput(frame, plan);
          if (!pcm) return;
          const resampled = plan.resampler.push(pcm);
          if (resampled.length === 0) return;
          lastUplinkAt = Date.now();
          upBuffer = concatPcm([upBuffer, resampled]);
          while (upBuffer.length >= UPLINK_FRAME_SAMPLES) {
            const chunk = pcmToBytes(upBuffer.slice(0, UPLINK_FRAME_SAMPLES)).slice();
            upBuffer = upBuffer.slice(UPLINK_FRAME_SAMPLES);
            if (ready) {
              sendBinary(chunk);
            } else {
              pending.push(chunk);
              pendingMs += 20;
              while (pendingMs > MAX_PENDING_MS && pending.length > 0) {
                pending.shift();
                pendingMs -= 20;
              }
            }
          }
        },
        commit() {
          if (!ready || closing || !speechSeen) return false;
          speechSeen = false;
          // 补上不足 20 ms 的尾帧并清空重采样残留，避免上一句的尾巴混进下一句。
          if (upBuffer.length > 0) {
            const padded = new Int16Array(UPLINK_FRAME_SAMPLES);
            padded.set(upBuffer);
            upBuffer = new Int16Array(0);
            sendBinary(pcmToBytes(padded).slice());
          }
          plan.resampler.reset();
          // 设备在端点后通常不再推流，立刻补静音让服务端尽快判定说完。
          lastUplinkAt = 0;
          return true;
        },
        cancel() {
          const run = activeRun();
          if (!run) return;
          if (run.open) {
            stopPlayback(run);
            endRun(run, true);
          }
          send({
            action: "response.cancel",
            ...(run.id && { run_id: run.id }),
          });
        },
        submitToolResults(results) {
          if (closing || !attached) return;
          for (const result of results) {
            if (!result.callId) continue;
            pendingResults.set(result.callId, result.content);
            confirmedResults.delete(result.callId);
            send({
              action: "conversation.item.create",
              item: {
                type: "function_call_output",
                call_id: result.callId,
                output: result.content,
              },
            });
          }
          if (pendingResults.size > 0) {
            clearTimeout(toolResponseTimer);
            toolResponseTimer = setTimeout(() => submitToolResultsNow("timeout"), 800);
          }
        },
        sendText(text) {
          const trimmed = text.trim();
          if (!trimmed || closing) return;
          if (ready) sendTextNow(trimmed);
          else pendingTexts.push(trimmed);
        },
        close() {
          if (closing || closed) return;
          closing = true;
          clearTimers();
          const run = activeRun();
          if (run?.open) endRun(run, false);
          for (const chunk of run?.chunks ?? []) {
            if (chunk.timer) clearTimeout(chunk.timer);
          }
          if (!attached) {
            socket.close();
            return;
          }
          send({ action: "session.close" });
          closeTimer = setTimeout(() => socket.close(), CLOSE_WAIT_MS);
        },
      };
    },
  };
}

/** 支持 8/12/16/24/48 kHz 单声道上下行；统一转成 16 kHz 上行。 */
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

/** PCM16 单声道流式重采样。整数降采样取平均，其余线性插值。 */
export class PcmResampler {
  readonly from: number;
  readonly to: number;
  private carry = new Int16Array(0);
  private position = 0;

  constructor(from: number, to: number) {
    this.from = from;
    this.to = to;
  }

  reset(): void {
    this.carry = new Int16Array(0);
    this.position = 0;
  }

  push(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    if (this.from === this.to) return input.slice();
    if (this.from % this.to === 0) return this.decimate(input, this.from / this.to);
    const data = concatPcm([this.carry, input]);
    const step = this.from / this.to;
    const out: number[] = [];
    while (this.position + 1 < data.length) {
      const index = Math.floor(this.position);
      const fraction = this.position - index;
      const a = data[index]!;
      const b = data[index + 1]!;
      out.push(Math.round(a + (b - a) * fraction));
      this.position += step;
    }
    const keepFrom = Math.floor(this.position);
    this.carry = data.slice(keepFrom);
    this.position -= keepFrom;
    return Int16Array.from(out);
  }

  private decimate(input: Int16Array, factor: number): Int16Array {
    const data = concatPcm([this.carry, input]);
    const frames = Math.floor(data.length / factor);
    const out = new Int16Array(frames);
    for (let i = 0; i < frames; i += 1) {
      let sum = 0;
      for (let j = 0; j < factor; j += 1) sum += data[i * factor + j]!;
      out[i] = Math.round(sum / factor);
    }
    this.carry = data.slice(frames * factor);
    return out;
  }
}

function mossTools(tools: ToolSpec[], names: Map<string, string>, used: Set<string>): Record<string, unknown>[] {
  return tools.map((tool) => {
    const name = mossToolName(tool.name, used);
    names.set(name, tool.name);
    return {
      type: "function",
      name,
      description: tool.description.trim() || `调用工具 ${tool.name}`,
      parameters: tool.parameters ?? { type: "object", properties: {} },
    };
  });
}

/** MOSS 工具名只能是字母、数字、下划线，且以字母或下划线开头。 */
export function mossToolName(raw: string, used: Set<string>): string {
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

function readCalls(data: Record<string, unknown>): MossCall[] {
  const callId = stringOf(data.call_id);
  const name = stringOf(data.name);
  if (!callId || !name) return [];
  return [{ id: callId, name, arguments: argumentsOf(data.arguments) }];
}

function readResponseCalls(data: Record<string, unknown>): MossCall[] {
  const response = isRecord(data.response) ? data.response : undefined;
  const output = response && Array.isArray(response.output) ? response.output : [];
  return output
    .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "function_call")
    .map((item) => ({
      id: stringOf(item.call_id) ?? "",
      name: stringOf(item.name) ?? "",
      arguments: argumentsOf(item.arguments),
    }))
    .filter((call) => call.id !== "" && call.name !== "");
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

function readUsage(data: Record<string, unknown>, model: string): Usage[] {
  const usage = isRecord(data.usage) ? data.usage : undefined;
  if (!usage) return [];
  const entries: [string, unknown][] = [
    ["audio_ms", usage.audio_duration_ms],
    ["web_search", usage.web_search_count],
  ];
  return entries
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0)
    .map(([unit, units]) => ({
      provider: "moss-realtime",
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

function errorText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (isRecord(value) && typeof value.message === "string") return value.message.trim();
  return "";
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

/** 默认用 Bun 的 WebSocket：它支持握手请求头，也能收二进制帧。 */
function webSocket(url: string, headers: Record<string, string>, on: MossSocketHandlers): MossSocket {
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, { headers });
  } catch (err) {
    queueMicrotask(() => on.close(1006, errorOf(err).message));
    return { send() {}, close() {} };
  }
  ws.binaryType = "arraybuffer";
  ws.onopen = () => on.open();
  ws.onmessage = (e) => {
    const data: unknown = e.data;
    if (typeof data === "string") {
      on.message(data);
    } else if (data instanceof ArrayBuffer) {
      on.message(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      on.message(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } else if (data instanceof Blob) {
      void data.arrayBuffer().then((buffer) => on.message(new Uint8Array(buffer)));
    }
  };
  ws.onclose = (e) => on.close(e.code, e.reason);
  return {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => ws.close(),
  };
}
