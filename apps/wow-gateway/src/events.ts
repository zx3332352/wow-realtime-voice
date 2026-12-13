import type { Tool } from "@voxengine/core";
import type { SocketRoute } from "@voxengine/gateway";

export interface GameEventInput {
  kind: string;
  summary: string;
  priority?: number;
  urgent?: boolean;
  localTts?: boolean;
  local_tts?: boolean;
  interrupt?: boolean;
  speak?: boolean;
  proactive?: boolean;
  bearing?: string;
  data?: Record<string, unknown>;
  timestamp?: number;
}

export interface StoredGameEvent {
  id: string;
  kind: string;
  summary: string;
  priority: number;
  timestamp: number;
  data?: Record<string, unknown>;
}

export type EventRoute = "local_alert" | "context_feed" | "gateway_proactive" | "deduplicated";

export interface EventDispatchResult {
  ok: boolean;
  kind: string;
  route: EventRoute;
  reason: string;
  localAlertUrl?: string;
}

export interface GameEventRouterOptions {
  maxContextEvents?: number;
  dedupWindowMs?: number;
  proactiveCooldownMs?: number;
  urgentPriorityThreshold?: number;
  localAlertUrl?: string;
  eventToken?: string;
  now?: () => number;
  onProactiveSpeak?: (event: StoredGameEvent) => void | Promise<void>;
  onLocalAlert?: (event: GameEventInput) => void | Promise<void>;
  log?: (msg: string) => void;
}

const URGENT_KINDS = new Set(["pvp_targeted", "pvp_nearby", "pvp.targeted", "pvp.nearby"]);

export function isUrgentGameEvent(event: GameEventInput, urgentPriorityThreshold = 50): boolean {
  const kind = event.kind.trim().toLowerCase();
  if (URGENT_KINDS.has(kind)) return true;
  if (event.urgent === true) return true;
  if (event.localTts === true || event.local_tts === true) return true;
  if (typeof event.priority === "number" && event.priority >= urgentPriorityThreshold) return true;
  return false;
}

export class GameEventRouter {
  private readonly maxContextEvents: number;
  private readonly dedupWindowMs: number;
  private readonly proactiveCooldownMs: number;
  private readonly urgentPriorityThreshold: number;
  private readonly localAlertUrl: string;
  private readonly eventToken: string;
  private readonly now: () => number;
  private readonly onProactiveSpeak?: (event: StoredGameEvent) => void | Promise<void>;
  private readonly onLocalAlert?: (event: GameEventInput) => void | Promise<void>;
  private readonly log: (msg: string) => void;

  private readonly contextEvents: StoredGameEvent[] = [];
  private readonly dedupMap = new Map<string, number>();
  private lastProactiveAt = 0;
  private stats = {
    received: 0,
    localAlerts: 0,
    contextFeeds: 0,
    proactiveTriggered: 0,
    deduplicated: 0,
  };

  constructor(options: GameEventRouterOptions = {}) {
    this.maxContextEvents = options.maxContextEvents ?? 20;
    this.dedupWindowMs = options.dedupWindowMs ?? 5_000;
    this.proactiveCooldownMs = options.proactiveCooldownMs ?? 10_000;
    this.urgentPriorityThreshold = options.urgentPriorityThreshold ?? 50;
    this.localAlertUrl = options.localAlertUrl ?? "http://127.0.0.1:18765/alert";
    this.eventToken = options.eventToken ?? "";
    this.now = options.now ?? (() => Date.now());
    this.onProactiveSpeak = options.onProactiveSpeak;
    this.onLocalAlert = options.onLocalAlert;
    this.log = options.log ?? (() => {});
  }

  dispatch(input: GameEventInput): EventDispatchResult {
    this.stats.received++;
    const ts = typeof input.timestamp === "number" ? input.timestamp : this.now();
    const kind = input.kind.trim();
    const summary = input.summary.trim();

    if (isUrgentGameEvent(input, this.urgentPriorityThreshold)) {
      this.stats.localAlerts++;
      this.log(`[Event:local_alert] ${kind}: ${summary}`);
      if (this.onLocalAlert) {
        void Promise.resolve(this.onLocalAlert(input)).catch((err) =>
          this.log(`[Event:local_alert] 回调异常: ${String(err)}`),
        );
      }
      return {
        ok: true,
        kind,
        route: "local_alert",
        reason: "高优紧急告警保留在客户端本地秒播，不走云端实时语音",
        localAlertUrl: this.localAlertUrl,
      };
    }

    const dedupKey = `${kind.toLowerCase()}:${summary}`;
    const lastSeen = this.dedupMap.get(dedupKey);
    if (lastSeen !== undefined && ts - lastSeen < this.dedupWindowMs) {
      this.stats.deduplicated++;
      return {
        ok: true,
        kind,
        route: "deduplicated",
        reason: `重复事件在去重窗口 (${this.dedupWindowMs}ms) 内已忽略`,
      };
    }
    this.dedupMap.set(dedupKey, ts);
    this.pruneDedup(ts);

    const stored: StoredGameEvent = {
      id: crypto.randomUUID(),
      kind,
      summary,
      priority: typeof input.priority === "number" ? input.priority : 0,
      timestamp: ts,
      ...(input.data && { data: input.data }),
    };

    this.contextEvents.push(stored);
    while (this.contextEvents.length > this.maxContextEvents) {
      this.contextEvents.shift();
    }

    const wantsProactive = input.speak === true || input.proactive === true;
    if (wantsProactive && this.onProactiveSpeak && ts - this.lastProactiveAt >= this.proactiveCooldownMs) {
      this.lastProactiveAt = ts;
      this.stats.proactiveTriggered++;
      this.log(`[Event:proactive] ${kind}: ${summary}`);
      void Promise.resolve(this.onProactiveSpeak(stored)).catch((err) =>
        this.log(`[Event:proactive] 播报触发异常: ${String(err)}`),
      );
      return {
        ok: true,
        kind,
        route: "gateway_proactive",
        reason: "已写入上下文并触发网关主动播报",
      };
    }

    this.stats.contextFeeds++;
    this.log(`[Event:context] ${kind}: ${summary}`);
    return {
      ok: true,
      kind,
      route: "context_feed",
      reason: wantsProactive ? "主动播报冷却中或未就绪，已写入上下文" : "已写入游戏上下文",
    };
  }

  listContextEvents(limit = 10): StoredGameEvent[] {
    if (limit <= 0) return [];
    return this.contextEvents.slice(-limit);
  }

  formatContextSummary(limit = 5): string {
    const recent = this.listContextEvents(limit);
    if (recent.length === 0) return "暂无最近游戏事件。";
    return recent.map((e) => `- [${e.kind}] ${e.summary}`).join("\n");
  }

  getStats() {
    return { ...this.stats, buffered: this.contextEvents.length };
  }

  createRecentEventsTool(): Tool {
    return {
      name: "wow_recent_events",
      description: "查询最近从魔兽世界游戏端推送过来的上下文事件摘要（如升级、击杀、掉落、危险提示等）",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "返回最近几条事件，默认 5" },
        },
      },
      invoke: async (args) => {
        const rawLimit = (args as { limit?: unknown } | undefined)?.limit;
        const limit = typeof rawLimit === "number" && rawLimit > 0 ? Math.min(20, Math.floor(rawLimit)) : 5;
        return this.formatContextSummary(limit);
      },
    };
  }

  isAuthorized(headers: Headers): boolean {
    if (!this.eventToken) return true;
    const xToken = headers.get("x-event-token")?.trim();
    if (xToken === this.eventToken) return true;
    const auth = headers.get("authorization")?.trim() ?? "";
    if (auth.toLowerCase().startsWith("bearer ") && auth.slice(7).trim() === this.eventToken) {
      return true;
    }
    return false;
  }

  async handleHttp(req: Request): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (url.pathname !== "/events") return undefined;

    if (!this.isAuthorized(req.headers)) {
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    if (req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 10) || 10;
      return Response.json({
        ok: true,
        events: this.listContextEvents(limit),
        stats: this.getStats(),
      });
    }

    if (req.method === "POST") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }
      const items = normalizeEventPayload(body);
      if (!items) {
        return Response.json(
          { ok: false, error: "Expected { kind, summary } or { events: [{ kind, summary }] }" },
          { status: 400 },
        );
      }
      const results = items.map((item) => this.dispatch(item));
      return Response.json({ ok: true, results, stats: this.getStats() });
    }

    return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
  }

  createWsRoute(): SocketRoute {
    return (socket) => {
      if (!this.isAuthorized(socket.headers)) {
        socket.send(JSON.stringify({ type: "error", error: "Unauthorized" }));
        socket.close(4001, "Unauthorized");
        return;
      }
      return {
        message: (data) => {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data);
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            socket.send(JSON.stringify({ type: "error", error: "Invalid JSON" }));
            return;
          }
          const items = normalizeEventPayload(body);
          if (!items) {
            socket.send(
              JSON.stringify({ type: "error", error: "Expected { kind, summary } or { events: [...] }" }),
            );
            return;
          }
          const results = items.map((item) => this.dispatch(item));
          socket.send(JSON.stringify({ type: "event_ack", results }));
        },
      };
    };
  }

  private pruneDedup(nowMs: number): void {
    if (this.dedupMap.size <= 100) return;
    for (const [key, seenAt] of this.dedupMap) {
      if (nowMs - seenAt >= this.dedupWindowMs) {
        this.dedupMap.delete(key);
      }
    }
  }
}

function isValidEventInput(value: unknown): value is GameEventInput {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.kind === "string" && obj.kind.trim().length > 0 && typeof obj.summary === "string" && obj.summary.trim().length > 0;
}

function normalizeEventPayload(body: unknown): GameEventInput[] | undefined {
  if (!body || typeof body !== "object") return undefined;
  const obj = body as Record<string, unknown>;
  if (Array.isArray(obj.events)) {
    const valid = obj.events.filter(isValidEventInput);
    return valid.length > 0 && valid.length === obj.events.length ? valid : undefined;
  }
  if (isValidEventInput(body)) return [body];
  return undefined;
}
