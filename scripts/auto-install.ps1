<#
  LinkZ auto-install script (Windows scheduled task)
  1. Find the latest successful GitHub Actions run and its LinkZ-unsigned-ipa artifact
  2. Download and extract LinkZ-unsigned.ipa
  3. Hand it to Sideloadly (re-sign with free Apple ID) and try to press Start automatically
  Notes: ASCII only on purpose - PowerShell 5.1 mis-parses UTF-8 without BOM.
#>
param(
  [string]$Owner = "lkz-666",
  [string]$Repo = "linkz-ios-build",
  [string]$Workflow = "linkz-ios.yml",
  [string]$WorkDir = "C:\Users\Lenovo\LinkZ",
  [switch]$DownloadOnly,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$script:LogFile = Join-Path $WorkDir "auto-install.log"

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Write-Output $line
  if ($script:LogFile) { Add-Content -Path $script:LogFile -Value $line -Encoding UTF8 }
}

function Get-Token {
  if ($env:GITHUB_TOKEN) { return $env:GITHUB_TOKEN.Trim() }
  $file = "C:\Users\Lenovo\linkz-token.txt"
  if (Test-Path $file) { return (Get-Content $file -Raw).Trim() }
  throw "GitHub token not found: $file"
}

function Invoke-GhApi([string]$Path) {
  $headers = @{ Authorization = "Bearer $(Get-Token)"; Accept = "application/vnd.github+json"; "User-Agent" = "linkz-auto" }
  return Invoke-RestMethod -Uri ("https://api.github.com" + $Path) -Headers $headers -UseBasicParsing
}

New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null

try {
  Write-Log "===== auto-install start ====="

  $runs = Invoke-GhApi "/repos/$Owner/$Repo/actions/workflows/$Workflow/runs?status=success&per_page=5"
  if (-not $runs.workflow_runs -or $runs.workflow_runs.Count -eq 0) {
    Write-Log "No successful build found yet - skipping"
    exit 0
  }
  $run = $runs.workflow_runs[0]
  Write-Log "Latest successful build: run $($run.id) / $($run.created_at)"

  $arts = Invoke-GhApi "/repos/$Owner/$Repo/actions/runs/$($run.id)/artifacts"
  $ipaArt = $arts.artifacts | Where-Object { $_.name -eq "LinkZ-unsigned-ipa" } | Select-Object -First 1
  if (-not $ipaArt) { $ipaArt = $arts.artifacts | Where-Object { $_.name -like "*ipa*" } | Select-Object -First 1 }
  if (-not $ipaArt) { Write-Log "No IPA artifact in this build - skipping"; exit 0 }

  $stamp = Get-Date -Format "yyyyMMdd-HHmm"
  $zipPath = Join-Path $WorkDir "artifact-$stamp.zip"
  $extractDir = Join-Path $WorkDir "artifact-$stamp"
  $ipaPath = Join-Path $WorkDir "LinkZ-unsigned.ipa"
  $marker = Join-Path $WorkDir "installed-$($ipaArt.id).txt"

  if ((Test-Path $marker) -and -not $Force) {
    Write-Log "Artifact $($ipaArt.id) was already installed - skipping (use -Force to reinstall)"
    exit 0
  }

  Write-Log "Downloading artifact $($ipaArt.name)"
  $headers = @{ Authorization = "Bearer $(Get-Token)"; Accept = "application/vnd.github+json"; "User-Agent" = "linkz-auto" }
  Invoke-WebRequest -Uri "https://api.github.com/repos/$Owner/$Repo/actions/artifacts/$($ipaArt.id)/zip" -Headers $headers -OutFile $zipPath -UseBasicParsing
  Write-Log "Downloaded to $zipPath"

  if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  $found = Get-ChildItem $extractDir -Filter "*.ipa" -Recurse | Select-Object -First 1
  if (-not $found) { Write-Log "No .ipa inside the artifact"; exit 1 }
  Copy-Item $found.FullName $ipaPath -Force
  Remove-Item $zipPath -Force
  Remove-Item $extractDir -Recurse -Force
  Write-Log "IPA ready: $ipaPath"

  if ($DownloadOnly) { Write-Log "DownloadOnly mode - done"; exit 0 }

  $sideloadly = "C:\Users\Lenovo\AppData\Local\Sideloadly\Sideloadly.exe"
  if (-not (Test-Path $sideloadly)) { throw "Sideloadly not found: $sideloadly" }
  Write-Log "Launching Sideloadly with the IPA"
  Start-Process -FilePath $sideloadly -ArgumentList "`"$ipaPath`""

  $clicked = $false
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction SilentlyContinue
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $cond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button)
    $buttons = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    foreach ($b in $buttons) {
      $name = $b.Current.Name
      if ($name -match "^(Start|Begin|Sideload|Install)$") {
        $p = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke()
        Write-Log "Clicked Sideloadly button: $name"
        $clicked = $true
        break
      }
    }
  } catch { Write-Log "Auto-click Start failed: $($_.Exception.Message)" }

  if (-not $clicked) {
    Write-Log "Could not click Start automatically - press Start once in Sideloadly (save credentials + auto refresh to keep it hands-off later)"
  }

  New-Item -ItemType File -Path $marker -Force | Out-Null
  Write-Log "===== done ====="
} catch {
  Write-Log "FAILED: $($_.Exception.Message)"
  exit 1
}
