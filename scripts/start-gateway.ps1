<#
.SYNOPSIS
    一键启动 wow-realtime-voice 本地实时语音网关（豆包 1.2.6.1 + WoW MCP + 游戏事件接口）。
.DESCRIPTION
    1. 自动补充 Bun PATH（若刚安装未重启终端）；
    2. 检查 .env 与 mcp.config.json（若缺少 .env 则提示从 .env.example 复制）；
    3. 可选传入 -Probe 先执行豆包 1.2.6.1 连通性自检；
    4. 启动网关（默认监听 ws://0.0.0.0:18989/chat）。
#>
param(
    [switch]$Probe,
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BunBin = Join-Path $env:USERPROFILE ".bun\bin"
if ((Test-Path $BunBin) -and ($env:PATH -notlike "*$BunBin*")) {
    $env:PATH = "$BunBin;$env:PATH"
}

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    throw "未找到 bun，请先安装 Bun（https://bun.sh）或重启终端后重试。"
}

Push-Location $RepoRoot
try {
    $envFile = Join-Path $RepoRoot ".env"
    if (-not (Test-Path $envFile)) {
        throw "未找到 .env 文件，请先复制 .env.example 为 .env 并填入 DOUBAO_API_KEY。"
    }

    if (-not $SkipInstall -and -not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
        Write-Host "[wow-gateway] 首次运行，正在执行 bun install..." -ForegroundColor Cyan
        & bun install
        if ($LASTEXITCODE -ne 0) { throw "bun install 失败" }
    }

    if ($Probe) {
        Write-Host "[wow-gateway] 正在运行豆包 1.2.6.1 连通性自检 (bun run probe)..." -ForegroundColor Cyan
        & bun run probe
        if ($LASTEXITCODE -ne 0) { throw "bun run probe 失败" }
    }

    Write-Host "[wow-gateway] 正在启动 wow-realtime-voice 网关..." -ForegroundColor Green
    & bun run start
} finally {
    Pop-Location
}
