<# Register the Windows scheduled task that pulls the latest IPA and sideloads it.
   NOTE: creating a scheduled task needs admin rights. If Register-ScheduledTask is
   denied, use the Startup-folder fallback instead (no admin needed):
   copy LinkZ-AutoInstall.cmd into
   %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
#>
$ErrorActionPreference = "Stop"
$TaskName = "LinkZ-AutoInstall"
$ScriptPath = Join-Path $PSScriptRoot "auto-install.ps1"
if (-not (Test-Path $ScriptPath)) { throw "Missing $ScriptPath" }

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ScriptPath`"" `
  -WorkingDirectory (Split-Path $ScriptPath -Parent)
$triggers = @(
  (New-ScheduledTaskTrigger -Daily -At 9:30am),
  (New-ScheduledTaskTrigger -AtLogOn)
)
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
  -Description "Pull latest LinkZ unsigned IPA from GitHub Actions and re-sign/install it with Sideloadly" -Force | Out-Null
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize
