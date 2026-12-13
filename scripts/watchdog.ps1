<#
.SYNOPSIS
    魔兽实时语音搭子（wow-realtime-voice）进程看门狗。
.DESCRIPTION
    每 60 秒检查 wow-gateway 与 py-xiaozhi 是否存活，缺失或异常时自动拉起；
    内置单实例互斥锁、日志记录与指数退避防抖（60s -> 120s -> ... -> 900s）。
#>
param(
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$DeployRoot = "F:\ai-workspace\xiaozhi-wow-companion",
    [string]$WuxianExe = "C:\Users\charl\tools\WuxianWorkshop\current\wuxian.exe",
    [int]$IntervalSec = 60,
    [switch]$Once
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path $RepoRoot).Path
$GatewayScript = Join-Path $PSScriptRoot "start-gateway.ps1"
$SwitchScript = Join-Path $PSScriptRoot "switch-py-xiaozhi.ps1"
$LogDir = Join-Path $RepoRoot "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir "watchdog.log"

function Write-WatchdogLog {
    param([string]$Message, [string]$Level = "INFO")
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $line = "[$ts] [$Level] $Message"
    if ((Test-Path $LogFile) -and ((Get-Item $LogFile).Length -gt 2MB)) {
        $bak = "$LogFile.1"
        if (Test-Path $bak) { Remove-Item -Force $bak }
        Move-Item -Force $LogFile $bak
    }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
}

function Get-GatewayPort {
    $envPath = Join-Path $RepoRoot ".env"
    if (Test-Path $envPath) {
        foreach ($line in Get-Content -Path $envPath -Encoding UTF8) {
            $trimmed = $line.Trim()
            if ($trimmed -match '^PORT\s*=\s*(\d+)') {
                $p = [int]$Matches[1]
                if ($p -gt 0) { return $p }
            }
        }
    }
    return 18989
}

function Get-GatewayProcesses {
    $escapedRoot = [regex]::Escape($RepoRoot)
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
    param([int]$Port)
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
        return ($resp.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Test-ClientRunning {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*py-xiaozhi*main.py*" }
    return ($null -ne $procs -and @($procs).Count -gt 0)
}

function Get-BackoffSeconds {
    param([int]$Failures)
    if ($Failures -le 0) { return 0 }
    $sec = [math]::Pow(2, $Failures - 1) * 60
    return [int][math]::Min($sec, 900)
}

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\WowRealtimeVoiceWatchdog", [ref]$createdNew)
if (-not $createdNew) {
    Write-WatchdogLog "已有看门狗实例在运行，本次退出。" "WARN"
    exit 0
}

$state = @{
    gateway = @{ failures = 0; healthFails = 0; nextRetryAt = [datetime]::MinValue }
    client  = @{ failures = 0; nextRetryAt = [datetime]::MinValue }
}

try {
    $port = Get-GatewayPort
    Write-WatchdogLog "看门狗启动 (repo=$RepoRoot, port=$port, interval=${IntervalSec}s, once=$Once)"
    while ($true) {
        $now = Get-Date
        $port = Get-GatewayPort

        # 1. 优先守护 wow-gateway（必须先于 py-xiaozhi 检查/拉起）
        $gwProcs = @(Get-GatewayProcesses)
        $gwProcAlive = ($gwProcs.Count -gt 0)
        $gwHealthy = if ($gwProcAlive) { Test-GatewayHealth -Port $port } else { $false }

        if ($gwProcAlive -and $gwHealthy) {
            if ($state.gateway.failures -gt 0 -or $state.gateway.healthFails -gt 0) {
                Write-WatchdogLog "wow-gateway 已恢复运行，重置退避计数。"
                $state.gateway.failures = 0
                $state.gateway.healthFails = 0
                $state.gateway.nextRetryAt = [datetime]::MinValue
            }
        } else {
            $shouldRestartGateway = $false
            if (-not $gwProcAlive) {
                $shouldRestartGateway = ($now -ge $state.gateway.nextRetryAt)
            } else {
                $state.gateway.healthFails += 1
                Write-WatchdogLog "wow-gateway 进程存在但 /health 检查异常（连续第 $($state.gateway.healthFails) 次）。" "WARN"
                if (($state.gateway.healthFails -ge 2 -or $Once) -and ($now -ge $state.gateway.nextRetryAt)) {
                    $shouldRestartGateway = $true
                }
            }

            if ($shouldRestartGateway) {
                Write-WatchdogLog "尝试重启/拉起 wow-gateway (procAlive=$gwProcAlive, healthFails=$($state.gateway.healthFails))..." "WARN"
                try {
                    if ($gwProcAlive) {
                        & $GatewayScript -Stop | Out-Null
                    }
                    & $GatewayScript -Background -SkipInstall | Out-Null
                    $gwProcsAfter = @(Get-GatewayProcesses)
                    if (($gwProcsAfter.Count -gt 0) -and (Test-GatewayHealth -Port $port)) {
                        Write-WatchdogLog "wow-gateway 拉起成功 (port=$port)。"
                        $state.gateway.failures = 0
                        $state.gateway.healthFails = 0
                        $state.gateway.nextRetryAt = [datetime]::MinValue
                    } else {
                        throw "拉起后未检测到 wow-gateway 进程或健康检查未通过"
                    }
                } catch {
                    $state.gateway.failures += 1
                    $delay = Get-BackoffSeconds -Failures $state.gateway.failures
                    $state.gateway.nextRetryAt = (Get-Date).AddSeconds($delay)
                    Write-WatchdogLog "wow-gateway 拉起失败 (连续第 $($state.gateway.failures) 次): $_；${delay}s 后再试。" "ERROR"
                }
            }
        }

        # 2. 守护 py-xiaozhi（确保使用 --skip-activation 并指向本地网关）
        if (Test-ClientRunning) {
            if ($state.client.failures -gt 0) {
                Write-WatchdogLog "py-xiaozhi 已恢复运行，重置退避计数。"
                $state.client.failures = 0
                $state.client.nextRetryAt = [datetime]::MinValue
            }
        } elseif ($now -ge $state.client.nextRetryAt) {
            Write-WatchdogLog "检测到 py-xiaozhi 未运行，尝试通过 switch-py-xiaozhi.ps1 -Target doubao 拉起..." "WARN"
            try {
                & $SwitchScript -Target doubao -GatewayUrl "ws://127.0.0.1:$port/chat" -DeployRoot $DeployRoot -WuxianExe $WuxianExe | Out-Null
                Start-Sleep -Seconds 5
                if (Test-ClientRunning) {
                    Write-WatchdogLog "py-xiaozhi 拉起成功。"
                    $state.client.failures = 0
                    $state.client.nextRetryAt = [datetime]::MinValue
                } else {
                    throw "拉起 5 秒后未检测到 py-xiaozhi 进程"
                }
            } catch {
                $state.client.failures += 1
                $delay = Get-BackoffSeconds -Failures $state.client.failures
                $state.client.nextRetryAt = (Get-Date).AddSeconds($delay)
                Write-WatchdogLog "py-xiaozhi 拉起失败 (连续第 $($state.client.failures) 次): $_；${delay}s 后再试。" "ERROR"
            }
        }

        if ($Once) {
            break
        }
        Start-Sleep -Seconds $IntervalSec
    }
} finally {
    $mutex.ReleaseMutex() | Out-Null
    $mutex.Dispose()
}
