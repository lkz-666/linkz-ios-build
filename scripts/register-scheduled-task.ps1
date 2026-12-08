<# 注册 Windows 计划任务：每天自动拉取最新 IPA 并用 Sideloadly 重签安装
   用法（管理员 PowerShell 执行一次即可）：
     powershell -ExecutionPolicy Bypass -File scripts\register-scheduled-task.ps1
#>
$ErrorActionPreference = "Stop"

$TaskName = "LinkZ-AutoInstall"
$ScriptPath = Join-Path $PSScriptRoot "auto-install.ps1"
if (-not (Test-Path $ScriptPath)) { throw "找不到 $ScriptPath" }

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ScriptPath`"" `
  -WorkingDirectory (Split-Path $ScriptPath -Parent)

# 每天 09:30 跑一次；另外开机后 10 分钟也跑一次（覆盖电脑关机的日子）
$triggers = @(
  (New-ScheduledTaskTrigger -Daily -At 9:30am),
  (New-ScheduledTaskTrigger -AtLogOn)
)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
  -Description "每 6 天 CI 产出 LinkZ 未签名 IPA，本任务每天拉取最新版本并用 Sideloadly 自动重签安装到手机" -Force | Out-Null

Write-Output "已注册计划任务：$TaskName"
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize

# 立刻试跑一次（下载 + 安装）
Write-Output "立即试跑一次…"
Start-ScheduledTask -TaskName $TaskName
Write-Output "已触发，日志：C:\Users\Lenovo\LinkZ\auto-install.log"
