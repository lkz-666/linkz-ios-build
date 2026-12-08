<#
  LinkZ 自动安装脚本（Windows 计划任务用）
  流程：
    1. 用 GitHub Token 查最近一次成功的构建，取 LinkZ-unsigned-ipa 制品
    2. 下载并解压出 LinkZ-unsigned.ipa
    3. 交给 Sideloadly 重签 + 安装到手机（免费 Apple ID，7 天有效，Sideloadly 守护进程会自动续签）
    4. 写日志到 C:\Users\Lenovo\LinkZ\auto-install.log

  前置：
    - C:\Users\Lenovo\linkz-token.txt 存放 GitHub PAT（repo + workflow 权限）
    - Sideloadly 已安装并保存好 Apple ID 与 App 专用密码
#>
param(
  [string]$Owner = "Faithyssoyolom",
  [string]$Repo = "github-actions-ios-build",
  [string]$Workflow = "linkz-ios.yml",
  [string]$WorkDir = "C:\Users\Lenovo\LinkZ",
  [switch]$DownloadOnly,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Write-Output $line
  if ($script:LogFile) { Add-Content -Path $script:LogFile -Value $line -Encoding UTF8 }
}

function Get-Token {
  if ($env:GITHUB_TOKEN) { return $env:GITHUB_TOKEN.Trim() }
  $file = "C:\Users\Lenovo\linkz-token.txt"
  if (Test-Path $file) { return (Get-Content $file -Raw).Trim() }
  throw "找不到 GitHub Token：请把 PAT 写入 $file"
}

function Invoke-GhApi([string]$Path) {
  $headers = @{ Authorization = "Bearer $(Get-Token)"; Accept = "application/vnd.github+json"; "User-Agent" = "linkz-auto" }
  return Invoke-RestMethod -Uri ("https://api.github.com" + $Path) -Headers $headers -UseBasicParsing
}

New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
$script:LogFile = Join-Path $WorkDir "auto-install.log"

try {
  Write-Log "===== 开始自动安装 ====="

  # 1. 找最近一次成功的运行
  $runs = Invoke-GhApi "/repos/$Owner/$Repo/actions/workflows/$Workflow/runs?status=success&per_page=5"
  if (-not $runs.workflow_runs -or $runs.workflow_runs.Count -eq 0) {
    Write-Log "没有成功的构建记录，跳过（可手动触发 workflow）"
    exit 0
  }
  $run = $runs.workflow_runs[0]
  Write-Log "最近成功构建: $($run.name) / $($run.head_branch) / $($run.created_at) / run id $($run.id)"

  # 2. 找制品
  $arts = Invoke-GhApi "/repos/$Owner/$Repo/actions/runs/$($run.id)/artifacts"
  $ipaArt = $arts.artifacts | Where-Object { $_.name -eq "LinkZ-unsigned-ipa" } | Select-Object -First 1
  if (-not $ipaArt) {
    $ipaArt = $arts.artifacts | Where-Object { $_.name -like "*ipa*" } | Select-Object -First 1
  }
  if (-not $ipaArt) { Write-Log "本次构建没有 IPA 制品，跳过"; exit 0 }

  $stamp = Get-Date -Format "yyyyMMdd-HHmm"
  $zipPath = Join-Path $WorkDir "artifact-$stamp.zip"
  $extractDir = Join-Path $WorkDir "artifact-$stamp"
  $ipaPath = Join-Path $WorkDir "LinkZ-unsigned.ipa"

  # 同一个构建不重复安装
  $marker = Join-Path $WorkDir "installed-$($ipaArt.id).txt"
  if ((Test-Path $marker) -and -not $Force) {
    Write-Log "该制品（id $($ipaArt.id)）之前已安装过，跳过。用 -Force 可强制重装。"
    exit 0
  }

  Write-Log "下载制品: $($ipaArt.name) ($([math]::Round($ipaArt.size_in_bytes/1MB,1)) MB)"
  $headers = @{ Authorization = "Bearer $(Get-Token)"; Accept = "application/vnd.github+json"; "User-Agent" = "linkz-auto" }
  Invoke-WebRequest -Uri "https://api.github.com/repos/$Owner/$Repo/actions/artifacts/$($ipaArt.id)/zip" -Headers $headers -OutFile $zipPath -UseBasicParsing
  Write-Log "下载完成: $zipPath"

  if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  $found = Get-ChildItem $extractDir -Filter "*.ipa" -Recurse | Select-Object -First 1
  if (-not $found) { Write-Log "制品里没找到 .ipa 文件"; exit 1 }
  Copy-Item $found.FullName $ipaPath -Force
  Remove-Item $zipPath -Force
  Remove-Item $extractDir -Recurse -Force
  Write-Log "IPA 就绪: $ipaPath ($([math]::Round((Get-Item $ipaPath).Length/1MB,1)) MB)"

  if ($DownloadOnly) { Write-Log "DownloadOnly 模式，到此结束"; exit 0 }

  # 3. 交给 Sideloadly 重签安装
  $sideloadly = "C:\Users\Lenovo\AppData\Local\Sideloadly\Sideloadly.exe"
  if (-not (Test-Path $sideloadly)) { throw "找不到 Sideloadly：$sideloadly" }

  Write-Log "启动 Sideloadly 安装（Wi-Fi 侧载需手机与本机同一网络；首次需在 Sideloadly 里保存 Apple ID 与 App 专用密码）"
  Start-Process -FilePath $sideloadly -ArgumentList "`"$ipaPath`""

  # 4. 尝试自动点 Start（Qt 窗口，用 UIA 找按钮；找不到就打印提示）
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
      if ($name -match "^(Start|开始|安装|Sideload)$") {
        $p = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke()
        Write-Log "已点击 Sideloadly 的 '$name' 按钮"
        $clicked = $true
        break
      }
    }
  } catch { Write-Log "自动点击 Start 未成功: $($_.Exception.Message)" }

  if (-not $clicked) {
    Write-Log "未能自动点击 Start。请在 Sideloadly 窗口里点一次 Start（设置里勾选 Save Credentials / Auto Refresh，之后即可全自动）。"
  }

  New-Item -ItemType File -Path $marker -Force | Out-Null
  Write-Log "===== 完成 ====="
} catch {
  Write-Log "失败: $($_.Exception.Message)"
  exit 1
}
