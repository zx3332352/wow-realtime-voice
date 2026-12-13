<#
.SYNOPSIS
    一键启动或停止 wow-realtime-voice 本地实时语音网关（豆包 1.2.6.1 + WoW MCP + 游戏事件接口）。
.DESCRIPTION
    1. 自动补充 Bun PATH（若刚安装未重启终端）；
    2. 检查 .env 与 mcp.config.json（若缺少 .env 则提示从 .env.example 复制）；
    3. 支持 -Probe 先执行豆包 1.2.6.1 连通性自检；
    4. 支持 -Background 后台隐藏窗口启动并轮询 /health 就绪；
    5. 支持 -Stop 干净停止本仓库的 wow-gateway 进程。
#>
param(
    [switch]$Probe,
    [switch]$SkipInstall,
    [switch]$Background,
    [switch]$Stop
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EntryScript = Join-Path $RepoRoot "apps\wow-gateway\src\index.ts"
$BunBin = Join-Path $env:USERPROFILE ".bun\bin"
if ((Test-Path $BunBin) -and ($env:PATH -notlike "*$BunBin*")) {
    $env:PATH = "$BunBin;$env:PATH"
}

function Get-GatewayPort {
    param([string]$Root)
    $envPath = Join-Path $Root ".env"
    if (Test-Path $envPath) {
        foreach ($line in Get-Content -Path $envPath -Encoding UTF8) {
            $trimmed = $line.Trim()
            if ($trimmed -match '^PORT\s*=\s*(\d+)') {
                $p = [int]$Matches[1]
                if ($p -gt 0) { return $p }
            }
        }
    }
    if ($env:PORT -and ($env:PORT -match '^\d+$') -and ([int]$env:PORT -gt 0)) {
        return [int]$env:PORT
    }
    return 18989
}

function Get-GatewayProcesses {
    param([string]$Root)
    $escapedRoot = [regex]::Escape($Root)
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'bun.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $cmd = $_.CommandLine
            if (-not $cmd) { return $false }
            $isEntry = ($cmd -like "*apps/wow-gateway/src/index.ts*" -or $cmd -like "*apps\wow-gateway\src\index.ts*")
            $isRunStart = ($cmd -match "bun(\.exe)?\s+run\s+start" -and $cmd -match $escapedRoot)
            return ($isEntry -or $isRunStart)
        }
    $matched = @($procs | Where-Object { $null -ne $_ })
    if ($matched.Count -eq 0) { return @() }
    return , $matched
}

function Test-GatewayHealth {
    param(
        [int]$Port,
        [int]$TimeoutSec = 2
    )
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec $TimeoutSec -UseBasicParsing -ErrorAction Stop
        return ($resp.StatusCode -eq 200)
    } catch {
        return $false
    }
}

if ($Stop) {
    $procs = @(Get-GatewayProcesses -Root $RepoRoot)
    if ($procs.Count -eq 0) {
        Write-Host "[wow-gateway] 未检测到运行中的 wow-gateway 进程。" -ForegroundColor Yellow
        exit 0
    }
    foreach ($p in $procs) {
        Write-Host "[wow-gateway] 正在停止 wow-gateway 进程 PID=$($p.ProcessId)..." -ForegroundColor Yellow
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Write-Host "[wow-gateway] 已停止 wow-gateway。" -ForegroundColor Green
    exit 0
}

$bunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bunCmd) {
    throw "未找到 bun，请先安装 Bun（https://bun.sh）或重启终端后重试。"
}
$BunExe = $bunCmd.Source

Push-Location $RepoRoot
try {
    $envFile = Join-Path $RepoRoot ".env"
    if (-not (Test-Path $envFile)) {
        throw "未找到 .env 文件，请先复制 .env.example 为 .env 并填入 DOUBAO_API_KEY。"
    }

    if (-not $SkipInstall -and -not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
        Write-Host "[wow-gateway] 首次运行，正在执行 bun install..." -ForegroundColor Cyan
        & $BunExe install
        if ($LASTEXITCODE -ne 0) { throw "bun install 失败" }
    }

    if ($Probe) {
        Write-Host "[wow-gateway] 正在运行豆包 1.2.6.1 连通性自检 (bun run probe)..." -ForegroundColor Cyan
        & $BunExe run probe
        if ($LASTEXITCODE -ne 0) { throw "bun run probe 失败" }
    }

    $port = Get-GatewayPort -Root $RepoRoot

    if ($Background) {
        $existingProcs = @(Get-GatewayProcesses -Root $RepoRoot)
        if ($existingProcs.Count -gt 0 -and (Test-GatewayHealth -Port $port -TimeoutSec 2)) {
            Write-Host "[wow-gateway] 网关已在后台运行 (PID=$($existingProcs[0].ProcessId), port=$port)，跳过重复启动。" -ForegroundColor Green
            exit 0
        }
        if (Test-GatewayHealth -Port $port -TimeoutSec 2) {
            Write-Host "[wow-gateway] 端口 $port 健康检查已就绪，跳过重复启动。" -ForegroundColor Green
            exit 0
        }

        $logDir = Join-Path $RepoRoot "logs"
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
        $outLog = Join-Path $logDir "gateway.out.log"
        $errLog = Join-Path $logDir "gateway.err.log"

        $proc = Start-Process -FilePath $BunExe `
            -ArgumentList @("run", $EntryScript) `
            -WorkingDirectory $RepoRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -PassThru

        $ready = $false
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 500
            if ($proc.HasExited) {
                $errTail = if (Test-Path $errLog) { (Get-Content -Path $errLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n" } else { "" }
                throw "wow-gateway 后台进程提前退出 (exit=$($proc.ExitCode))。`n$errTail"
            }
            if (Test-GatewayHealth -Port $port -TimeoutSec 2) {
                $ready = $true
                break
            }
        }

        if (-not $ready) {
            $errTail = if (Test-Path $errLog) { (Get-Content -Path $errLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n" } else { "" }
            throw "wow-gateway 启动超时（15s 内 http://127.0.0.1:$port/health 未就绪）。`n$errTail"
        }

        Write-Host "[wow-gateway] 已在后台启动 wow-gateway (PID=$($proc.Id), port=$port)。" -ForegroundColor Green
        exit 0
    }

    Write-Host "[wow-gateway] 正在启动 wow-realtime-voice 网关..." -ForegroundColor Green
    & $BunExe run start
} finally {
    Pop-Location
}
