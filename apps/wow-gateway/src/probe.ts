import { concatPcm, OpusDecoder, pcmToBytes } from "@voxengine/audio";
import type { AudioFormat } from "@voxengine/protocol";
import type { RealtimeEvent } from "@voxengine/providers";
import { doubaoRealtime, doubaoTts } from "@voxengine/providers/doubao";
import { loadConfig } from "./config.ts";

const PCM_16K: AudioFormat = { codec: "pcm16", sampleRate: 16000, channels: 1, frameMs: 20 };

export interface ProbeOptions {
  apiKey?: string;
  model?: string;
  voice?: string;
  ttsSpeaker?: string;
  muteIdleMs?: number;
  question?: string;
}

export async function runProbe(options: ProbeOptions = {}): Promise<{ skipped: boolean; reason?: string }> {
  const config = loadConfig();
  const apiKey = options.apiKey ?? config.doubaoApiKey;
  if (!apiKey) {
    console.log("[probe] 未配置 DOUBAO_API_KEY，跳过豆包实时语音实连测试（配置 .env 后可一键实测）。");
    return { skipped: true, reason: "missing_api_key" };
  }

  const modelName = options.model ?? config.doubaoModel;
  const voice = options.voice ?? config.doubaoVoice;
  const ttsSpeaker = options.ttsSpeaker ?? config.doubaoTtsSpeaker;
  const muteIdleMs = options.muteIdleMs ?? config.muteIdleMs;
  const question = options.question ?? "你好，魔兽世界语音搭子已就绪，请用一句话回应我。";

  console.log(`[probe] 开始探测豆包实时语音 model=${modelName} voice=${voice} muteIdleMs=${muteIdleMs}`);

  const tts = doubaoTts({ apiKey, speaker: ttsSpeaker });
  const decoder = new OpusDecoder(16000);
  const parts: Int16Array[] = [];
  for await (const chunk of tts.synthesize(question, AbortSignal.timeout(15_000))) {
    if (chunk.type === "audio") parts.push(decoder.decode(chunk.frame.data));
  }
  decoder.destroy();

  const speech = concatPcm([concatPcm(parts), new Int16Array(16000 * 3)]);
  console.log(`[probe] 合成提问音频 ${Math.round(parts.reduce((n, p) => n + p.length, 0) / 16)} ms，附带 3 秒静音`);

  const started = Date.now();
  const at = () => `${Date.now() - started} ms`;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });

  let reply = "";
  let audioMs = 0;
  let firstAudio = "";
  let hadFatalError = false;

  const model = doubaoRealtime({
    apiKey,
    model: modelName,
    voice,
    muteIdleMs,
  });

  const connection = model.connect(
    { instructions: "回答简短口语化，一两句话。", tools: [], input: PCM_16K },
    (event: RealtimeEvent) => {
      switch (event.type) {
        case "speech.started":
          console.log(`[probe] ${at()} 服务端检测到开口`);
          break;
        case "transcript":
          console.log(`[probe] ${at()} 识别 ✓「${event.text}」`);
          break;
        case "reply.text":
          reply += event.text;
          break;
        case "audio":
          firstAudio ||= at();
          audioMs += event.frame.format.frameMs;
          break;
        case "reply.done":
          console.log(`[probe] ${at()} 回复 ✓「${reply}」首个音频 ${firstAudio}，共 ${audioMs} ms`);
          break;
        case "usage":
          console.log(`[probe] ${at()} 用量 ✓ ${event.usage.map((u) => `${u.unit}=${u.units}`).join(" ")}`);
          finished();
          break;
        case "error":
          console.error(`[probe] ${at()} 出错: ${event.error.message}`);
          if (!event.recoverable) {
            hadFatalError = true;
            finished();
          }
          break;
      }
    },
  );

  const samples = 320;
  for (let i = 0; i < speech.length; i += samples) {
    connection.pushAudio({
      format: PCM_16K,
      seq: i / samples,
      data: pcmToBytes(speech.subarray(i, i + samples)),
    });
    await Bun.sleep(20);
  }

  await Promise.race([done, Bun.sleep(30_000)]);
  connection.close();
  await Bun.sleep(300);

  if (hadFatalError) {
    throw new Error("豆包实时语音探测失败");
  }
  return { skipped: false };
}

if (import.meta.main) {
  try {
    await runProbe();
    process.exit(0);
  } catch (err) {
    console.error("[probe] 失败:", err);
    process.exit(1);
  }
}
