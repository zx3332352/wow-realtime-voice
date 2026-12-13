# wow-realtime-voice

基于 [nangongbee/VoxEngine](https://github.com/nangongbee/VoxEngine)（MIT 协议，见 [LICENSE](LICENSE)）搭建的《魔兽世界：无限度》本地实时语音网关：

- 接入火山引擎 **豆包端到端实时语音 3.0（`1.2.6.1`）**，替代小智云端大脑；
- 兼容现有 `py-xiaozhi` 客户端 `/chat` WebSocket 协议；
- 网关侧直连本地 WoW MCP（如 `mcp_whitelist_proxy.mjs` / `wuxian.exe mcp`），将工具注册为豆包 Function Calling，无需将本地 MCP 暴露到公网；
- 提供本地游戏事件接收接口（HTTP `/events` 与 WS `/events/ws`），区分「高优紧急告警保持客户端本地秒播」与「普通上下文喂入/触发网关主动播报」。

## 目录结构

```text
├── apps/wow-gateway/src/
│   ├── config.ts        # 环境变量与网关配置加载
│   ├── mcp-client.ts    # 本地 stdio / HTTP MCP 客户端
│   ├── mcp-bridge.ts    # MCP 工具转 VoxEngine Tool 注册桥
│   ├── events.ts        # WuxianKit 游戏事件路由（local_alert / context_feed / proactive）
│   ├── gateway.ts       # 网关装配（/chat + /events + /events/ws + /health）
│   ├── index.ts         # 网关启动入口
│   └── probe.ts         # 豆包实时语音连通性自检脚本
├── packages/            # VoxEngine 核心、协议、音频编解码、豆包 Provider 与 Runtime
├── tests/               # 单元测试与集成测试（含 tests/wow-gateway.test.ts）
├── .env.example         # 环境变量模板
└── mcp.config.example.json  # 本地 WoW MCP 配置模板
```

## 快速开始

### 1. 安装依赖与运行测试

```bash
bun install
bun test
bun run check
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env`，填入火山引擎新控制台 `DOUBAO_API_KEY`（实时对话专用 Key）：

```bash
cp .env.example .env
```

常用配置项：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `18989` | 网关监听端口 |
| `WOW_GATEWAY_HOST` | `0.0.0.0` | 网关监听地址（避免使用 `HOSTNAME`，防止被 Shell 默认机器名变量劫持） |
| `DOUBAO_API_KEY` | 空 | 火山引擎豆包语音新控制台 API Key |
| `DOUBAO_MODEL` | `1.2.6.1` | 豆包端到端实时语音模型版本 |
| `DOUBAO_VOICE` | `zh_female_vv_jupiter_bigtts` | 实时对话音色（`*_jupiter_bigtts`） |
| `IDLE_TIMEOUT_MS` | `30000` | 无语音交互自动休眠断开时间（`0` 为不自动断开） |
| `MUTE_IDLE_MS` | `800` | 上行静音超时自动发送 `input_audio_mute.commit` 控流，避免挂机浪费额度 |
| `BARGE_IN` | `1` | 是否允许说话打断（设备回声大时设为 `0`） |
| `WOW_MCP_CONFIG` | 空 | MCP 配置文件路径（可参考 `mcp.config.example.json`） |
| `WOW_EVENT_TOKEN` | 空 | `/events` 与 `/events/ws` 可选鉴权 Token |

如需接入本地 WoW MCP，可复制 `mcp.config.example.json` 为 `mcp.config.json` 并设置 `WOW_MCP_CONFIG=./mcp.config.json`（或直接配置 `WOW_MCP_PROXY_SCRIPT` 与 `WUXIAN_EXE`）。

### 3. 连通性自检（probe）

```bash
bun run probe
```

- 未填写 `DOUBAO_API_KEY` 时会自动跳过实连测试并安全退出；
- 填写 `DOUBAO_API_KEY` 后会使用豆包 TTS 合成一句测试语音并推流至豆包实时语音接口，验证识别、回复音频与用量返回。

### 4. 启动网关

```bash
bun run start
# 或使用 PowerShell 一键启动脚本（支持 -Probe 先自检再启动）：
powershell -ExecutionPolicy Bypass -File scripts/start-gateway.ps1 -Probe
```

启动后暴露以下端点：
- 小智设备语音 WS：`ws://0.0.0.0:18989/chat`
- 游戏事件 HTTP：`http://0.0.0.0:18989/events`（`POST` 推送事件，`GET` 查看缓冲上下文）
- 游戏事件 WS：`ws://0.0.0.0:18989/events/ws`
- 健康检查：`http://0.0.0.0:18989/health`

## 与 `py-xiaozhi` 实机联调

1. 确认 `bun run probe` 通过后，启动本网关：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/start-gateway.ps1
   ```
2. 使用一键切换脚本将 `py-xiaozhi` 切换到本地豆包网关（自动备份原云端配置到 `config.json.bak-cloud`，并以 `--skip-activation` 启动）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/switch-py-xiaozhi.ps1 -Target doubao
   ```
   > **为什么需要 `--skip-activation`**：`py-xiaozhi` 默认启动时会执行 `ActivationService -> fetch_ota_config()` 请求 `https://api.tenclass.net/xiaozhi/ota/`，并将 `SYSTEM_OPTIONS.NETWORK.WEBSOCKET_URL` 覆盖回小智官方云端地址；加上 `--skip-activation` 才会保留自定义 `ws://127.0.0.1:18989/chat`。
3. 如需回滚到小智官方云端：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/switch-py-xiaozhi.ps1 -Target cloud
   ```
   （脚本会优先从 `config.json.bak-cloud` 还原配置，并以正常 `--mode gui` 启动；若只想改配置不重启客户端，可附加 `-NoLaunch`。）
4. 游戏事件推送约定：
   - **高优紧急告警**（`pvp_targeted`、`pvp_nearby` 或 `urgent: true` / `local_tts: true` / `priority >= 50`）：网关返回 `route: "local_alert"`，由客户端本地秒播，不走云端实时语音；
   - **普通游戏事件**（升级、拾取、任务进度等）：写入网关上下文缓冲（可通过 `wow_recent_events` 工具或会话上下文读取），传 `speak: true` 可按冷却策略触发主动播报。

## 登录自启与看门狗

`scripts/watchdog.ps1` 会每 60 秒优先检查 `wow-gateway`（进程存活 + `http://127.0.0.1:<PORT>/health`），再检查 `py-xiaozhi`，缺失或异常时自动拉起，并内置单实例互斥锁（`Local\WowRealtimeVoiceWatchdog`）、日志轮转（`logs/watchdog.log`，超 2MB 自动轮转）与指数退避（60s -> 120s -> ... -> 900s）。

- **安装登录自启计划任务**（默认会停止并卸载旧版 `XiaozhiWowCompanionWatchdog`，避免两边打架；如需保留可加 `-KeepLegacy`）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/install-watchdog.ps1 -StartNow
  ```
- **单次巡检测试**（不驻留后台）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/watchdog.ps1 -Once
  ```
- **查看看门狗与网关日志**：
  ```powershell
  Get-Content logs/watchdog.log -Tail 50
  Get-Content logs/gateway.out.log -Tail 50
  Get-Content logs/gateway.err.log -Tail 50
  ```
- **后台启停网关**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/start-gateway.ps1 -Background
  powershell -ExecutionPolicy Bypass -File scripts/start-gateway.ps1 -Stop
  ```
- **卸载看门狗并切回原版小智云端**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/uninstall-watchdog.ps1 -RestoreLegacy
  powershell -ExecutionPolicy Bypass -File scripts/switch-py-xiaozhi.ps1 -Target cloud
  ```
