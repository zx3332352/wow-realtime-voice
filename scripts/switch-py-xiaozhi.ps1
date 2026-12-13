<#
.SYNOPSIS
    一键切换 py-xiaozhi 连接到本地 wow-realtime-voice（豆包 1.2.6.1）或回滚到小智官方云端。
.DESCRIPTION
    py-xiaozhi 默认启动会执行 ActivationService -> fetch_ota_config() 请求小智 OTA 接口，
    并将 SYSTEM_OPTIONS.NETWORK.WEBSOCKET_URL 覆盖回官方云端地址。
    因此切到 doubao 模式时必须以 --skip-activation 启动，才能保留本地网关地址。
#>
param(
    [ValidateSet("doubao", "cloud")]
    [string]$Target = "doubao",
    [string]$GatewayUrl = "ws://127.0.0.1:18989/chat",
    [switch]$NoLaunch,
    [string]$ConfigPath = "$env:LOCALAPPDATA\py-xiaozhi\py-xiaozhi\config\config.json",
    [string]$DeployRoot = "F:\ai-workspace\xiaozhi-wow-companion",
    [string]$WuxianExe = "C:\Users\charl\tools\WuxianWorkshop\current\wuxian.exe"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ConfigPath)) {
    throw "未找到 py-xiaozhi 配置文件: $ConfigPath"
}

$ConfigDir = Split-Path -Parent $ConfigPath
$BackupPath = Join-Path $ConfigDir "config.json.bak-cloud"
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Update-WebSocketUrl {
    param(
        [string]$Path,
        [string]$Url
    )
    $raw = [System.IO.File]::ReadAllText($Path, $Utf8NoBom)
    $json = $raw | ConvertFrom-Json
    if ($null -eq $json.SYSTEM_OPTIONS) {
        $json | Add-Member -NotePropertyName "SYSTEM_OPTIONS" -NotePropertyValue ([pscustomobject]@{})
    }
    if ($null -eq $json.SYSTEM_OPTIONS.NETWORK) {
        $json.SYSTEM_OPTIONS | Add-Member -NotePropertyName "NETWORK" -NotePropertyValue ([pscustomobject]@{})
    }
    if ($null -eq $json.SYSTEM_OPTIONS.NETWORK.WEBSOCKET_URL) {
        $json.SYSTEM_OPTIONS.NETWORK | Add-Member -NotePropertyName "WEBSOCKET_URL" -NotePropertyValue $Url
    } else {
        $json.SYSTEM_OPTIONS.NETWORK.WEBSOCKET_URL = $Url
    }
    $updated = $json | ConvertTo-Json -Depth 32
    [System.IO.File]::WriteAllText($Path, $updated, $Utf8NoBom)
}

if ($Target -eq "doubao") {
    $legacyTask = Get-ScheduledTask -TaskName "XiaozhiWowCompanionWatchdog" -ErrorAction SilentlyContinue
    $legacyProc = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*xiaozhi_plan_a*watchdog.ps1*" }
    if (($legacyTask -and $legacyTask.State -eq "Running") -or ($null -ne $legacyProc -and @($legacyProc).Count -gt 0)) {
        Write-Host "[switch-py-xiaozhi] 警告：检测到旧版看门狗 XiaozhiWowCompanionWatchdog 仍在运行，可能会在 60 秒内把 py-xiaozhi 重启并覆盖回小智云端地址！请先执行 scripts/install-watchdog.ps1 接管或卸载旧版看门狗。" -ForegroundColor Yellow
    }
    if (-not (Test-Path $BackupPath)) {
        Copy-Item -Path $ConfigPath -Destination $BackupPath
        Write-Host "[switch-py-xiaozhi] 已备份原始云端配置到: $BackupPath" -ForegroundColor Cyan
    } else {
        Write-Host "[switch-py-xiaozhi] 保留已有云端备份: $BackupPath" -ForegroundColor DarkGray
    }
    Update-WebSocketUrl -Path $ConfigPath -Url $GatewayUrl
    Write-Host "[switch-py-xiaozhi] 已切换 WEBSOCKET_URL -> $GatewayUrl" -ForegroundColor Green
} else {
    if (Test-Path $BackupPath) {
        Copy-Item -Path $BackupPath -Destination $ConfigPath -Force
        Write-Host "[switch-py-xiaozhi] 已从备份还原云端配置: $BackupPath" -ForegroundColor Green
    } else {
        $cloudUrl = "wss://api.tenclass.net/xiaozhi/v1/"
        Update-WebSocketUrl -Path $ConfigPath -Url $cloudUrl
        Write-Host "[switch-py-xiaozhi] 未找到备份文件，已将 WEBSOCKET_URL 还原为 $cloudUrl" -ForegroundColor Yellow
    }
}

if ($NoLaunch) {
    Write-Host "[switch-py-xiaozhi] 已指定 -NoLaunch，仅更新配置，不重启 py-xiaozhi。" -ForegroundColor Yellow
    exit 0
}

$PyXiaozhiDir = Join-Path $DeployRoot "py-xiaozhi"
$VenvPython = Join-Path $PyXiaozhiDir ".venv\Scripts\python.exe"
if (-not (Test-Path $VenvPython)) {
    throw "未找到 py-xiaozhi 虚拟环境: $VenvPython"
}

$stalePyProcs = Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*py-xiaozhi*main.py*" }
foreach ($p in $stalePyProcs) {
    Write-Host "[switch-py-xiaozhi] 结束现有 py-xiaozhi 进程 PID=$($p.ProcessId)" -ForegroundColor Yellow
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($stalePyProcs) {
    Start-Sleep -Milliseconds 500
}

$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
$env:WUXIAN_EXE = $WuxianExe
$env:WOW_EVENT_CONFIG = Join-Path $PyXiaozhiDir "config\wow_event_config.json"
$env:WOW_ENRICHER_SCRIPT = Join-Path $DeployRoot "xiaozhi-client\wow_event_enricher.mjs"
$env:WOW_EVENT_PLUGIN_ENABLED = "1"

if ([string]::IsNullOrWhiteSpace($env:XIAOZHI_PROXY)) {
    $env:XIAOZHI_PROXY = "http://127.0.0.1:7897"
}
$proxyLower = $env:XIAOZHI_PROXY.Trim().ToLowerInvariant()
if ($proxyLower -notin @("direct", "none", "off", "false", "0", "system")) {
    if ([string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) { $env:HTTPS_PROXY = $env:XIAOZHI_PROXY }
    if ([string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) { $env:HTTP_PROXY = $env:XIAOZHI_PROXY }
}

$noProxyItems = @()
if (-not [string]::IsNullOrWhiteSpace($env:NO_PROXY)) {
    $noProxyItems += ($env:NO_PROXY -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
foreach ($localHost in @(
    "localhost", "127.0.0.1", "::1",
    ".kuwo.cn", "kuwo.cn",
    ".126.net", ".163.com", ".gdstudio.xyz",
    ".bilivideo.com", ".bilivideo.cn", ".bilibili.com", ".hdslb.com", ".acgvideo.com", ".biliapi.net",
    ".kugou.com", ".qq.com", ".gtimg.cn", ".migu.cn"
)) {
    if ($noProxyItems -notcontains $localHost) {
        $noProxyItems += $localHost
    }
}
$env:NO_PROXY = ($noProxyItems -join ",")
$env:no_proxy = $env:NO_PROXY

$pyArgs = @("main.py", "--mode", "gui")
if ($Target -eq "doubao") {
    $pyArgs += "--skip-activation"
}

Write-Host "[switch-py-xiaozhi] 正在启动 py-xiaozhi (target=$Target, args=$($pyArgs -join ' '))..." -ForegroundColor Cyan
$proc = Start-Process -FilePath $VenvPython -ArgumentList $pyArgs -WorkingDirectory $PyXiaozhiDir -PassThru
try {
    $proc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::AboveNormal
} catch {
    Write-Host "[switch-py-xiaozhi] 设置 AboveNormal 优先级失败: $($_.Exception.Message)" -ForegroundColor DarkYellow
}
Write-Host "[switch-py-xiaozhi] 已启动 py-xiaozhi PID=$($proc.Id) (Priority=$($proc.PriorityClass))" -ForegroundColor Green
