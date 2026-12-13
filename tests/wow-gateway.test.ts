import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { ToolContext } from "@voxengine/core";
import type { AudioFormat } from "@voxengine/protocol";
import type { RealtimeEvent, RealtimeModel } from "@voxengine/providers";
import { DOUBAO_REALTIME_FORMAT, doubaoRealtime } from "@voxengine/providers/doubao";
import { loadConfig, requireDoubaoApiKey, requireGeminiApiKey, requireMossApiKey } from "../apps/wow-gateway/src/config.ts";
import { GameEventRouter } from "../apps/wow-gateway/src/events.ts";
import { buildSessionInstructions, createRealtimeModel, createWowGateway } from "../apps/wow-gateway/src/gateway.ts";
import { createMcpBridge, formatMcpResult, loadMcpServersFromConfig } from "../apps/wow-gateway/src/mcp-bridge.ts";
import type { McpClient } from "../apps/wow-gateway/src/mcp-client.ts";
import { runProbe } from "../apps/wow-gateway/src/probe.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function dummyToolCtx(): ToolContext {
  return {
    sessionId: "sess-1",
    deviceId: "dev-1",
    output: DOUBAO_REALTIME_FORMAT,
    signal: new AbortController().signal,
  };
}

function createFakeRealtimeModel(): RealtimeModel {
  return {
    name: "fake-doubao-realtime",
    format: DOUBAO_REALTIME_FORMAT,
    liveTranscripts: true,
    connect(_config, _emit: (event: RealtimeEvent) => void) {
      return {
        pushAudio() {},
        commit: () => true,
        cancel() {},
        submitToolResults() {},
        close() {},
      };
    },
  };
}

describe("wow-gateway config & probe", () => {
  test("默认配置与环境变量覆盖", () => {
    const def = loadConfig({});
    expect(def.port).toBe(18989);
    expect(def.doubaoModel).toBe("1.2.6.1");
    expect(def.doubaoVoice).toBe("zh_female_vv_jupiter_bigtts");
    expect(def.idleTimeoutMs).toBe(30_000);
    expect(def.muteIdleMs).toBe(800);
    expect(def.bargeIn).toBe(true);
    expect(() => requireDoubaoApiKey(def)).toThrow("DOUBAO_API_KEY");

    const custom = loadConfig({
      PORT: "19001",
      DOUBAO_API_KEY: "test-key",
      DOUBAO_MODEL: "1.2.6.1",
      DOUBAO_VOICE: "custom_voice",
      IDLE_TIMEOUT_MS: "0",
      MUTE_IDLE_MS: "1200",
      BARGE_IN: "0",
    });
    expect(custom.port).toBe(19001);
    expect(requireDoubaoApiKey(custom)).toBe("test-key");
    expect(custom.doubaoVoice).toBe("custom_voice");
    expect(custom.idleTimeoutMs).toBe(0);
    expect(custom.muteIdleMs).toBe(1200);
    expect(custom.bargeIn).toBe(false);
  });

  test("VOICE_PROVIDER 默认 doubao，可切到 moss 并读取 MOSS 配置", () => {
    const def = loadConfig({});
    expect(def.voiceProvider).toBe("doubao");
    expect(createRealtimeModel({ ...def, doubaoApiKey: "doubao-key" }).name).toBe("doubao-realtime");

    const moss = loadConfig({
      VOICE_PROVIDER: "moss",
      MOSS_API_KEY: "moss-key",
      MOSS_VOICE_ID: "voice-id",
      MOSS_REALTIME_URL: "wss://custom.example/realtime",
      MOSS_ONESHOT_MODE: "speech",
      MOSS_WAKE_POLICY: "speech_and_vision",
      MOSS_IDLE_TIMEOUT_S: "12",
    });
    expect(moss.voiceProvider).toBe("moss");
    expect(moss.mossModel).toBe("moss-live-1.1");
    expect(moss.mossVoice).toBe("voice-id");
    expect(moss.mossUrl).toBe("wss://custom.example/realtime");
    expect(moss.mossOneShotMode).toBe("speech");
    expect(moss.mossWakePolicy).toBe("speech_and_vision");
    expect(moss.mossIdleTimeoutS).toBe(12);
    expect(() => requireMossApiKey(loadConfig({ VOICE_PROVIDER: "moss" }))).toThrow("MOSS_API_KEY");

    const model = createRealtimeModel(moss);
    expect(model.name).toBe("moss-realtime");
    expect(model.format).toEqual({ codec: "opus", sampleRate: 24000, channels: 1, frameMs: 20 });
  });

  test("未知 VOICE_PROVIDER 回退到 doubao，避免误切线上供应商", () => {
    expect(loadConfig({ VOICE_PROVIDER: "moss-live" }).voiceProvider).toBe("doubao");
    expect(loadConfig({ VOICE_PROVIDER: "MOSS" }).voiceProvider).toBe("moss");
    expect(loadConfig({ VOICE_PROVIDER: "GEMINI" }).voiceProvider).toBe("gemini");
  });

  test("VOICE_PROVIDER=gemini 读取 Gemini 配置与代理并创建 gemini-realtime", () => {
    const missing = loadConfig({ VOICE_PROVIDER: "gemini" });
    expect(missing.voiceProvider).toBe("gemini");
    expect(missing.geminiModel).toBe("gemini-4-live");
    expect(() => requireGeminiApiKey(missing)).toThrow("GEMINI_API_KEY");

    const withHttpsProxy = loadConfig({
      VOICE_PROVIDER: "gemini",
      GEMINI_API_KEY: "gem-key",
      HTTPS_PROXY: "http://127.0.0.1:7897",
    });
    expect(withHttpsProxy.geminiProxy).toBe("http://127.0.0.1:7897");

    const custom = loadConfig({
      VOICE_PROVIDER: "gemini",
      GEMINI_API_KEY: "gem-key",
      GEMINI_MODEL: "gemini-2.5-flash-native-audio-preview-12-2025",
      GEMINI_VOICE: "Puck",
      GEMINI_REALTIME_URL: "wss://proxy.example/live",
      GEMINI_PROXY: "http://127.0.0.1:8888",
      HTTPS_PROXY: "http://127.0.0.1:7897",
    });
    expect(requireGeminiApiKey(custom)).toBe("gem-key");
    expect(custom.geminiModel).toBe("gemini-2.5-flash-native-audio-preview-12-2025");
    expect(custom.geminiVoice).toBe("Puck");
    expect(custom.geminiUrl).toBe("wss://proxy.example/live");
    expect(custom.geminiProxy).toBe("http://127.0.0.1:8888");

    const model = createRealtimeModel(custom);
    expect(model.name).toBe("gemini-realtime");
    expect(model.format).toEqual({ codec: "opus", sampleRate: 24000, channels: 1, frameMs: 20 });
  });

  test("忽略 Shell 默认 HOSTNAME 机器名，优先使用 WOW_GATEWAY_HOST / HOST", () => {
    const withShellHostname = loadConfig({ HOSTNAME: "charles_windwos" });
    expect(withShellHostname.hostname).toBe("0.0.0.0");

    const withHost = loadConfig({ HOSTNAME: "charles_windwos", HOST: "127.0.0.1" });
    expect(withHost.hostname).toBe("127.0.0.1");

    const withGatewayHost = loadConfig({
      HOSTNAME: "charles_windwos",
      HOST: "127.0.0.1",
      WOW_GATEWAY_HOST: "192.168.1.10",
    });
    expect(withGatewayHost.hostname).toBe("192.168.1.10");
  });

  test("probe 未配置 DOUBAO_API_KEY 时安全跳过实连", async () => {
    const res = await runProbe({ apiKey: "" });
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe("missing_api_key");
  });
});

describe("wow-gateway MCP bridge", () => {
  test("stdio MCP 子进程连接、tools/list 转换与 tools/call 调用", async () => {
    const serverScript = `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (raw) => {
        const line = raw.trim();
        if (!line) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                { name: "wk_sense_position", description: "查询角色位置", inputSchema: { type: "object", properties: {} } },
                { name: "wk_fail_tool", description: "模拟失败", inputSchema: { type: "object", properties: {} } }
              ]
            }
          }) + "\\n");
        } else if (msg.method === "tools/call") {
          if (msg.params.name === "wk_fail_tool") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "角色不在线" }] } }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "艾尔文森林 (42.1, 65.8)" }] } }) + "\\n");
          }
        }
      });
    `;

    const bridge = await createMcpBridge({
      wuxian: {
        command: process.execPath,
        args: ["-e", serverScript],
      },
    });
    cleanups.push(() => bridge.close());

    expect(bridge.serverCount).toBe(1);
    expect(bridge.toolCount).toBe(2);

    const posTool = bridge.tools.find((t) => t.name === "wk_sense_position")!;
    expect(posTool).toBeDefined();
    const posOut = await posTool.invoke({}, dummyToolCtx());
    expect(posOut).toBe("艾尔文森林 (42.1, 65.8)");

    const failTool = bridge.tools.find((t) => t.name === "wk_fail_tool")!;
    let caught: Error | undefined;
    try {
      await failTool.invoke({}, dummyToolCtx());
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.message).toContain("角色不在线");
  });

  test("多 MCP 服务重名工具自动加前缀去重并截断超长输出", async () => {
    const fakeClient = (serverName: string): McpClient => ({
      serverName,
      async initialize() {},
      async listTools() {
        return [{ name: "status", description: `${serverName} status` }];
      },
      async callTool() {
        return { content: [{ type: "text", text: `${serverName}:ok` }] };
      },
      async close() {},
    });

    const bridge = await createMcpBridge(
      {
        alpha: { command: "noop" },
        beta: { command: "noop" },
      },
      { clientFactory: (name) => fakeClient(name) },
    );
    cleanups.push(() => bridge.close());

    expect(bridge.tools.map((t) => t.name)).toEqual(["status", "beta_status"]);
    const longText = formatMcpResult({ content: [{ type: "text", text: "a".repeat(50) }] }, 20);
    expect(longText).toContain("...[已截断，共 50 字]");
  });

  test("从 mcp.config.example.json 与代理脚本环境变量装配 MCP 配置", () => {
    const fromFile = loadMcpServersFromConfig(loadConfig({ WOW_MCP_CONFIG: "mcp.config.example.json" }));
    expect(fromFile.wuxian).toBeDefined();

    const fromEnv = loadMcpServersFromConfig(
      loadConfig({
        WOW_MCP_PROXY_SCRIPT: "C:/proxy.mjs",
        WUXIAN_EXE: "C:/wuxian.exe",
      }),
    );
    expect(fromEnv.wuxian).toEqual({
      command: "node",
      args: ["C:/proxy.mjs"],
      env: { WUXIAN_EXE: "C:/wuxian.exe" },
    });
  });
});

describe("wow-gateway game events & idle/mute control", () => {
  test("高优紧急告警走 local_alert，普通事件进上下文与冷却控制", async () => {
    let nowMs = 10_000;
    const localAlerts: string[] = [];
    const proactive: string[] = [];

    const router = new GameEventRouter({
      now: () => nowMs,
      dedupWindowMs: 5_000,
      proactiveCooldownMs: 10_000,
      onLocalAlert: (e) => {
        localAlerts.push(e.kind);
      },
      onProactiveSpeak: (e) => {
        proactive.push(e.summary);
      },
    });

    const pvp = router.dispatch({ kind: "pvp_targeted", summary: "敌对盗贼正在瞄准你" });
    expect(pvp.route).toBe("local_alert");
    expect(localAlerts).toEqual(["pvp_targeted"]);
    expect(router.listContextEvents()).toHaveLength(0);

    const lvl1 = router.dispatch({ kind: "level_up", summary: "升到 35 级了", speak: true });
    expect(lvl1.route).toBe("gateway_proactive");
    expect(proactive).toEqual(["升到 35 级了"]);

    // 同内容在 5 秒去重窗口内被去重
    nowMs += 1_000;
    const dup = router.dispatch({ kind: "level_up", summary: "升到 35 级了", speak: true });
    expect(dup.route).toBe("deduplicated");

    // 冷却期内不再触发主动播报，但写入上下文
    nowMs += 6_000;
    const loot = router.dispatch({ kind: "loot_notable", summary: "拾取蓝装：残酷倒钩", speak: true });
    expect(loot.route).toBe("context_feed");
    expect(proactive).toHaveLength(1);

    const instructions = buildSessionInstructions("基础提示词", router);
    expect(instructions).toContain("拾取蓝装：残酷倒钩");

    const toolRes = await router.createRecentEventsTool().invoke({ limit: 5 }, dummyToolCtx());
    expect(toolRes).toContain("level_up");
    expect(toolRes).toContain("loot_notable");
  });

  test("网关 HTTP /events、WS /events/ws 与 /chat 握手联调", async () => {
    const config = loadConfig({
      PORT: "0",
      WOW_GATEWAY_HOST: "127.0.0.1",
      DOUBAO_API_KEY: "fake-key",
      WOW_EVENT_TOKEN: "secret-token",
    });

    const gw = createWowGateway({
      config,
      model: createFakeRealtimeModel(),
      log: () => {},
    });
    cleanups.push(() => gw.stop());

    const baseHttp = `http://127.0.0.1:${gw.port}`;
    const baseWs = `ws://127.0.0.1:${gw.port}`;

    // 1. /health
    const health = await fetch(`${baseHttp}/health`);
    expect(health.status).toBe(200);

    // 2. /events 鉴权与路由
    const unauth = await fetch(`${baseHttp}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "level_up", summary: "升级" }),
    });
    expect(unauth.status).toBe(401);

    const postRes = await fetch(`${baseHttp}/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-token",
      },
      body: JSON.stringify({
        events: [
          { kind: "pvp_nearby", summary: "附近发现敌对玩家" },
          { kind: "quest_progress", summary: "迪菲亚兄弟会任务完成" },
        ],
      }),
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as { results: Array<{ route: string }> };
    expect(postJson.results.map((r) => r.route)).toEqual(["local_alert", "context_feed"]);

    // 3. /events/ws 实时推送
    const eventAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`${baseWs}/events/ws`, {
        headers: { "X-Event-Token": "secret-token" },
      });
      ws.onopen = () => {
        ws.send(JSON.stringify({ kind: "adds_danger", summary: "周围引到 3 只怪" }));
      };
      ws.onmessage = (e) => {
        const data = JSON.parse(String(e.data)) as Record<string, unknown>;
        ws.close();
        resolve(data);
      };
      ws.onerror = () => reject(new Error("events ws error"));
    });
    expect(eventAck.type).toBe("event_ack");

    // 4. /chat 小智协议握手
    const helloAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`${baseWs}/chat`, {
        headers: { "Device-Id": "wow-py-xiaozhi-1", "Protocol-Version": "1" },
      });
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            version: 1,
            transport: "websocket",
            audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
          }),
        );
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        const msg = JSON.parse(e.data) as Record<string, unknown>;
        if (msg.type === "hello") {
          ws.close();
          resolve(msg);
        }
      };
      ws.onerror = () => reject(new Error("chat ws error"));
    });
    expect(helloAck.type).toBe("hello");
    expect((helloAck.audio_params as { sample_rate: number }).sample_rate).toBe(24000);
  });

  test("上行静音控流 muteIdleMs 自动发送 mute/unmute 避免挂机浪费额度", async () => {
    const sentEvents: string[] = [];
    let handlers: { open(): void; message(text: string): void; close(code: number, reason: string): void } | undefined;

    const model = doubaoRealtime({
      apiKey: "fake-key",
      model: "1.2.6.1",
      muteIdleMs: 40,
      socket(_url, _headers, on) {
        handlers = on;
        queueMicrotask(() => {
          on.open();
          on.message(JSON.stringify({ type: "session.created" }));
        });
        return {
          send(text) {
            const parsed = JSON.parse(text) as { type: string };
            sentEvents.push(parsed.type);
          },
          close() {},
        };
      },
    });

    const format: AudioFormat = { codec: "pcm16", sampleRate: 16000, channels: 1, frameMs: 20 };
    const conn = model.connect({ instructions: "test", tools: [], input: format }, () => {});
    await Bun.sleep(10);

    conn.pushAudio({ format, seq: 0, data: new Uint8Array(640) });
    await Bun.sleep(70);
    conn.pushAudio({ format, seq: 1, data: new Uint8Array(640) });
    conn.close();
    handlers?.close(1000, "done");

    expect(sentEvents).toContain("input_audio_buffer.append");
    expect(sentEvents).toContain("input_audio_mute.commit");
    expect(sentEvents).toContain("input_audio_unmute.commit");
  });
});

describe("wow-gateway PowerShell scripts", () => {
  test("所有 .ps1 脚本均包含 UTF-8 BOM 且通过 PowerShell AST 语法解析", () => {
    const scriptsDir = path.resolve(import.meta.dir, "../scripts");
    const files = fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".ps1")).sort();
    expect(files).toEqual([
      "install-watchdog.ps1",
      "start-gateway.ps1",
      "switch-py-xiaozhi.ps1",
      "uninstall-watchdog.ps1",
      "watchdog.ps1",
    ]);

    for (const file of files) {
      const fullPath = path.join(scriptsDir, file);
      const buf = fs.readFileSync(fullPath);
      expect(buf[0]).toBe(0xef);
      expect(buf[1]).toBe(0xbb);
      expect(buf[2]).toBe(0xbf);
    }

    if (process.platform === "win32") {
      const checkCmd = [
        "$ErrorActionPreference = 'Stop';",
        `$dir = '${scriptsDir.replace(/'/g, "''")}';`,
        "Get-ChildItem -Path $dir -Filter '*.ps1' | ForEach-Object {",
        "  $errors = $null;",
        "  [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$null, [ref]$errors) | Out-Null;",
        "  if ($errors -and $errors.Count -gt 0) {",
        "    $msg = ($errors | ForEach-Object { $_.ToString() }) -join '; ';",
        "    throw \"$($_.Name): $msg\";",
        "  }",
        "}",
      ].join(" ");
      const res = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", checkCmd], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
    }
  });

  test("Windows PowerShell 5.1 下 Get-GatewayProcesses 在 0/1/2 个匹配进程时均返回正确数组计数", () => {
    if (process.platform !== "win32") return;

    const scriptsDir = path.resolve(import.meta.dir, "../scripts");
    const psTest = `
      $ErrorActionPreference = 'Stop'
      $RepoRoot = 'F:\\ai-workspace\\wow-realtime-voice'

      foreach ($scriptName in @('watchdog.ps1', 'start-gateway.ps1')) {
        $scriptPath = Join-Path '${scriptsDir.replace(/'/g, "''")}' $scriptName
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$null, [ref]$null)
        $fnAst = $ast.Find({
          param($node)
          $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-GatewayProcesses'
        }, $true)
        if ($null -eq $fnAst) { throw "Missing Get-GatewayProcesses in $scriptName" }

        Invoke-Expression $fnAst.Extent.Text

        # 1) 0 个匹配进程
        function Get-CimInstance { return @() }
        $r0 = @(Get-GatewayProcesses -Root $RepoRoot)
        if ($r0.Count -ne 0) { throw "$scriptName 0-proc wrapped Count=$($r0.Count)" }
        if ((Get-GatewayProcesses -Root $RepoRoot).Count -ne 0) { throw "$scriptName 0-proc direct Count!=0" }

        # 2) 1 个匹配进程（模拟 CimInstance 标量对象，显式不带 Count 属性）
        function Get-CimInstance {
          return [pscustomobject]@{ ProcessId = 17928; CommandLine = 'bun.exe run apps/wow-gateway/src/index.ts' }
        }
        $r1 = @(Get-GatewayProcesses -Root $RepoRoot)
        if ($r1.Count -ne 1) { throw "$scriptName 1-proc wrapped Count=$($r1.Count)" }
        if ((Get-GatewayProcesses -Root $RepoRoot).Count -ne 1) { throw "$scriptName 1-proc direct Count!=1" }

        # 3) 2 个匹配进程（1 个匹配 + 1 个不匹配）
        function Get-CimInstance {
          return @(
            [pscustomobject]@{ ProcessId = 17928; CommandLine = 'bun.exe run apps/wow-gateway/src/index.ts' },
            [pscustomobject]@{ ProcessId = 17929; CommandLine = 'bun.exe run start' }
          )
        }
        $r2 = @(Get-GatewayProcesses -Root $RepoRoot)
        if ($r2.Count -ne 1) { throw "$scriptName mixed-proc wrapped Count=$($r2.Count)" }
      }
    `;

    const res = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", psTest], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`PS 5.1 test failed: ${res.stderr.toString()} ${res.stdout.toString()}`);
    }
    expect(res.exitCode).toBe(0);
  });
});
