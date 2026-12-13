<#
.SYNOPSIS
    安装并启用「魔兽实时语音搭子 (wow-realtime-voice)」登录自启看门狗计划任务。
.DESCRIPTION
    默认会自动停止并卸载旧版 XiaozhiWowCompanionWatchdog 计划任务及残留进程，
    避免旧版看门狗在后台把 py-xiaozhi 重启并覆盖回小智官方云端（可传 -KeepLegacy 保留）。
#>
param(
    [string]$TaskName = "WowRealtimeVoiceWatchdog",
    [string]$LegacyTaskName = "XiaozhiWowCompanionWatchdog",
    [switch]$KeepLegacy,
    [switch]$StartNow
)

$ErrorActionPreference = "Stop"
$WatchdogScript = (Resolve-Path (Join-Path $PSScriptRoot "watchdog.ps1")).Path

if (-not $KeepLegacy) {
    $legacyTask = Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
    if ($legacyTask) {
        Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
        Disable-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue | Out-Null
        Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false
        Write-Host "[Watchdog] 已停止并卸载旧版计划任务: $LegacyTaskName" -ForegroundColor Yellow
    }
    $legacyProcs = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*xiaozhi_plan_a*watchdog.ps1*" }
    foreach ($p in $legacyProcs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "[Watchdog] 已停止旧版看门狗残留进程 PID=$($p.ProcessId)" -ForegroundColor Yellow
    }
}

$action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchdogScript`""

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "每 60 秒守护 wow-gateway 与 py-xiaozhi 进程（wow-realtime-voice 豆包 1.2.6.1）" `
    -Force | Out-Null

Write-Host "[Watchdog] 已注册登录自启计划任务: $TaskName" -ForegroundColor Green
Write-Host "[Watchdog] 卸载命令: powershell -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'uninstall-watchdog.ps1')`"" -ForegroundColor DarkGray

if ($StartNow) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "[Watchdog] 已立即启动计划任务。" -ForegroundColor Green
}
