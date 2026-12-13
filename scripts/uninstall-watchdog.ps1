<#
.SYNOPSIS
    停止并卸载「魔兽实时语音搭子 (wow-realtime-voice)」看门狗计划任务。
#>
param(
    [string]$TaskName = "WowRealtimeVoiceWatchdog",
    [switch]$RestoreLegacy
)

$ErrorActionPreference = "Stop"
$WatchdogScript = (Resolve-Path (Join-Path $PSScriptRoot "watchdog.ps1")).Path

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[Watchdog] 已卸载计划任务: $TaskName" -ForegroundColor Green
} else {
    Write-Host "[Watchdog] 未找到计划任务: $TaskName" -ForegroundColor Yellow
}

$procs = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*$WatchdogScript*" -or ($_.CommandLine -like "*wow-realtime-voice*watchdog.ps1*") }
foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "[Watchdog] 已停止残留看门狗进程 PID=$($p.ProcessId)" -ForegroundColor Yellow
}

if ($RestoreLegacy) {
    Write-Host "[Watchdog] 如需切回原版小智云端与旧版看门狗，请依次执行：" -ForegroundColor Cyan
    Write-Host "  1. powershell -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'switch-py-xiaozhi.ps1')`" -Target cloud" -ForegroundColor DarkGray
    Write-Host "  2. powershell -ExecutionPolicy Bypass -File `"F:\ai-workspace\wuxian-voice\xiaozhi_plan_a\scripts\install_watchdog.ps1`" -StartNow" -ForegroundColor DarkGray
}
