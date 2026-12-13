import type { Engine, TerminalLink } from "@voxengine/core";
import type { AudioFormat, Downlink, ToolSpec, Uplink } from "@voxengine/protocol";
import { decode, encodeAudio, helloAck, type DeviceMessage } from "./codec.ts";
import { DeviceMcp } from "./mcp.ts";

/** 网关给适配器的一条 WebSocket，和具体服务器实现无关。 */
export interface XiaozhiSocket {
  send(data: string | Uint8Array): void;
  close(): void;
}

/** 来自升级请求的头：Device-Id、Protocol-Version。 */
export interface XiaozhiHeaders {
  deviceId: string;
  version: number;
}

export interface XiaozhiOptions {
  /** 下行格式。默认和设备上行相同（回声直通）；接豆包实时一般是 opus 24000 Hz / 20 ms。 */
  audioOut?: AudioFormat;
  /** 设备钟表时区，分钟。默认取网关所在时区。 */
  timezoneOffsetMinutes?: number;
  /** 设备 MCP 请求超时。默认 5 秒。 */
  mcpTimeoutMs?: number;
  /** hello 声明 mcp 时，等待工具列表就绪的最长时间。默认 500 毫秒。 */
  mcpReadyTimeoutMs?: number;
}

const PROACTIVE_PROMPT_PREFIXES = [
  "基于以下事实简短回答一两句，不要空喊口号：",
  "[游戏动态播报，请用自然简短的一两句陪玩口吻回应，不要复述括号内容]",
];

function cleanProactiveText(raw: string | undefined): string {
  let text = (raw ?? "").trim();
  for (const prefix of PROACTIVE_PROMPT_PREFIXES) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length).trim();
      break;
    }
  }
  return text;
}

/**
 * 小智 `/chat` 的一条连接：设备协议 ↔ 内部协议。
 * 一条 `/chat` 就是一场对话；会话结束时关连接，设备回到待机。
 */
export class XiaozhiConnection {
  private link: TerminalLink | undefined;
  private mcp: DeviceMcp | undefined;
  private mcpReady: Promise<void> | undefined;
  private mcpReadyTimer: ReturnType<typeof setTimeout> | undefined;
  private waitingMcp = false;
  private listenStarted = false;
  private readonly pendingUplink: Uplink[] = [];
  private readonly toolAliasMap = new Map<string, string>();
  private audioIn: AudioFormat | undefined;
  private readonly sessionId = crypto.randomUUID();
  private seq = 0;
  private closed = false;

  constructor(
    private readonly engine: Engine,
    private readonly socket: XiaozhiSocket,
    private readonly headers: XiaozhiHeaders,
    private readonly options: XiaozhiOptions = {},
  ) {}

  receive(data: string | Uint8Array): void {
    if (this.closed) return;
    const msg = decode(data, this.headers.version);
    if (msg.type === "hello") return this.hello(msg);
    if (msg.type === "ping") return this.json({ type: "ping" });
    if (msg.type === "mcp") return this.mcp?.handle(msg.payload);
    if (!this.link || !this.audioIn) return;

    const link = this.link;
    switch (msg.type) {
      case "audio":
        this.dispatchUplink(link, { type: "audio.in", frame: { format: this.audioIn, seq: this.seq++, data: msg.data } });
        break;
      case "listen":
        this.listen(link, msg);
        break;
      case "abort":
        this.dispatchUplink(link, { type: "user.interrupt", reason: msg.reason });
        break;
      case "text": {
        const text = cleanProactiveText(msg.text);
        if (text) this.dispatchUplink(link, { type: "user.text", text, oneShot: true });
        break;
      }
    }
  }

  /** 设备断开。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.mcpReadyTimer);
    this.mcpReadyTimer = undefined;
    this.waitingMcp = false;
    this.pendingUplink.length = 0;
    this.mcp?.close();
    this.link?.send({ type: "terminal.bye", reason: "socket closed" });
  }

  private hello(msg: Extract<DeviceMessage, { type: "hello" }>): void {
    if (msg.purpose) {
      this.socket.close();
      return;
    }
    this.audioIn = msg.audioIn;
    this.link = this.engine.connect((down) => this.downlink(down));
    this.link.send({
      type: "terminal.hello",
      deviceId: this.headers.deviceId,
      capabilities: {
        audioIn: msg.audioIn,
        audioOut: [this.options.audioOut ?? msg.audioIn],
        vad: false,
        wakeOnly: true,
        tools: msg.mcp,
      },
    });
    if (msg.mcp) this.startMcp(this.link);
  }

  private listen(link: TerminalLink, msg: Extract<DeviceMessage, { type: "listen" }>): void {
    switch (msg.state) {
      case "detect": {
        const text = cleanProactiveText(msg.text);
        if (this.listenStarted) {
          if (text) this.dispatchUplink(link, { type: "user.text", text, oneShot: true });
        } else {
          this.dispatchUplink(link, { type: "session.start", trigger: "wake", wakeWord: text || msg.text });
        }
        break;
      }
      case "start":
        this.listenStarted = true;
        this.dispatchUplink(link, { type: "session.start", trigger: "button", listenMode: msg.mode });
        break;
      case "stop":
      case "vad_end":
        this.dispatchUplink(link, { type: "speech.end" });
        break;
      // 不转 vad_start：固件播放时也在跑本地 VAD，会被自己的喇叭触发，当成插话就会自己打断自己。
      // 插话交给 Runtime（服务端或级联的 VAD）和设备按键。
    }
  }

  private dispatchUplink(link: TerminalLink, uplink: Uplink): void {
    if (this.waitingMcp) {
      this.pendingUplink.push(uplink);
      return;
    }
    link.send(uplink);
  }

  private downlink(msg: Downlink): void {
    if (this.closed) return;
    switch (msg.type) {
      case "terminal.ready":
        this.json(helloAck(this.sessionId, msg.audioOut, this.options.timezoneOffsetMinutes ?? -new Date().getTimezoneOffset()));
        break;
      case "listen.set":
        if (msg.state === "wake_only") this.json({ type: "listen", state: "wake_only" });
        break;
      case "play.start":
        this.json({ type: "tts", state: "start" });
        break;
      case "audio.out":
        this.socket.send(encodeAudio(msg.frame.data, this.headers.version));
        break;
      case "caption":
        if (msg.role === "user") this.json({ type: "stt", text: msg.text });
        else this.json({ type: "tts", state: "sentence_start", text: msg.text });
        break;
      case "play.stop":
        this.json(msg.reason === "interrupted" ? { type: "tts", state: "stop", reason: "interrupt" } : { type: "tts", state: "stop" });
        break;
      case "tool.call":
        this.callTool(msg.callId, msg.name, msg.args);
        break;
      case "session.ended":
        queueMicrotask(() => {
          this.close();
          this.socket.close();
        });
        break;
    }
  }

  private startMcp(link: TerminalLink): void {
    const mcp = new DeviceMcp((payload) => this.json({ type: "mcp", payload }), this.options.mcpTimeoutMs);
    this.mcp = mcp;
    this.waitingMcp = true;
    const readyTimeoutMs = this.options.mcpReadyTimeoutMs ?? 500;
    let settled = false;
    const flush = () => {
      if (settled || this.closed) return;
      settled = true;
      clearTimeout(this.mcpReadyTimer);
      this.mcpReadyTimer = undefined;
      this.waitingMcp = false;
      const queued = this.pendingUplink.splice(0);
      for (const item of queued) link.send(item);
    };
    this.mcpReadyTimer = setTimeout(flush, readyTimeoutMs);
    this.mcpReady = mcp.listTools().then(
      (tools) => {
        if (this.closed) return;
        this.recordToolAliases(tools);
        link.send({ type: "tool.list", tools });
        flush();
      },
      () => {
        flush();
      },
    );
  }

  private recordToolAliases(tools: ToolSpec[]): void {
    this.toolAliasMap.clear();
    for (const spec of tools) {
      const safeName = spec.name.replaceAll(".", "_");
      if (safeName !== spec.name && !this.toolAliasMap.has(safeName)) {
        this.toolAliasMap.set(safeName, spec.name);
      }
    }
  }

  private callTool(callId: string, name: string, args: unknown): void {
    const link = this.link;
    if (!this.mcp || !link) return;
    const targetName = this.toolAliasMap.get(name) ?? name;
    this.mcp.call(targetName, args).then(
      (content) => link.send({ type: "tool.result", callId, ok: true, content }),
      (err: Error) => link.send({ type: "tool.result", callId, ok: false, content: err.message }),
    );
  }

  private json(message: object): void {
    this.socket.send(JSON.stringify(message));
  }
}
