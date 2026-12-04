#requires -Version 5.1
# 若 Windows 提示脚本被禁止，请在 PowerShell 中运行：
#   powershell -ExecutionPolicy Bypass -File .\start.ps1
[CmdletBinding()]
param(
  [switch]$Mock,
  [switch]$SkipInstall,
  [int]$Port = 0,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location -LiteralPath $root
try {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch { }

function Write-Info([string]$text) { Write-Host $text -ForegroundColor Cyan }
function Write-Warn([string]$text) { Write-Host $text -ForegroundColor Yellow }
function Write-Fail([string]$text) { Write-Host $text -ForegroundColor Red }

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $null }
  return $cmd.Source
}

function Test-EnvKey {
  foreach ($name in @('LLM_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN')) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value -and $value.Trim().Length -gt 0) { return $true }
  }
  $envFile = Join-Path $root '.env.local'
  if (-not (Test-Path -LiteralPath $envFile)) { return $false }
  try {
    foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8 -ErrorAction Stop) {
      $cleanLine = $line.TrimStart([char]0xFEFF)
      if ($cleanLine -match '^\s*(LLM_API_KEY|DEEPSEEK_API_KEY|ANTHROPIC_AUTH_TOKEN)\s*=\s*(.*)$') {
        $value = $Matches[2].Trim()
        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
          $value = $value.Substring(1, $value.Length - 2)
        }
        if ($value.Length -gt 0 -and $value -notmatch '^(sk-\.\.\.|your[_-]?key|changeme)$') { return $true }
      }
    }
  } catch { }
  return $false
}

Write-Host ''
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host '  研究缺口与选题工作台 · MVP-R1 启动器' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host ''

$nodePath = Find-Node
if (-not $nodePath) {
  Write-Fail '未检测到 Node.js（需要 Node ≥20）。'
  $msi = Join-Path $root 'node-v24.21.0-x64.msi'
  if (Test-Path -LiteralPath $msi) {
    Write-Info "项目目录中有安装包：$msi"
    Write-Info '请先双击安装 Node.js（勾选 Add to PATH），然后重新运行 start.ps1。'
  } else {
    Write-Info '请从 https://nodejs.org/ 安装 Node.js 20 LTS 或更高版本，并重新打开 PowerShell。'
  }
  exit 1
}

$nodeVersion = (& $nodePath -v).Trim()
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.') {
  Write-Fail "无法读取 Node.js 版本：$nodeVersion"
  exit 1
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 20) {
  Write-Fail "Node.js 版本过低：$nodeVersion（需要 ≥20）。请升级后重试。"
  exit 1
}
Write-Info "Node.js：$nodeVersion"

$pdfLib = Join-Path $root 'node_modules\pdfjs-dist\package.json'
if (-not (Test-Path -LiteralPath $pdfLib) -and -not $SkipInstall) {
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
  if (-not $npm) {
    Write-Warn '未检测到 npm，无法安装 pdfjs-dist；PDF 解析将不可用（粘贴/DOI 仍可用）。'
  } else {
    Write-Info '首次运行：正在安装依赖（pdfjs-dist）…'
    & $npm.Source install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
      Write-Warn '依赖安装失败：PDF 解析将不可用；粘贴题目+摘要与 DOI/arXiv 元数据仍可使用。'
      Write-Warn '可稍后手动运行：npm install'
    }
  }
}
if (-not (Test-Path -LiteralPath $pdfLib)) {
  Write-Warn '未发现 pdfjs-dist：上传 PDF 时会明确返回 PDF_LIB_MISSING，不会伪造解析结果。'
}

$keyConfigured = Test-EnvKey
if ($env:GAPFINDER_AUTO_MOCK -eq '1' -and -not $Mock -and $keyConfigured) {
  Remove-Item Env:MVP_MOCK -ErrorAction SilentlyContinue
  Remove-Item Env:GAPFINDER_AUTO_MOCK -ErrorAction SilentlyContinue
}
$envMock = $env:MVP_MOCK -match '^(1|true|yes)$'
if ($Port -gt 0) {
  if ($Port -gt 65535) { Write-Fail "端口无效：$Port"; exit 1 }
  $env:PORT = [string]$Port
}

if ($Mock -or $envMock) {
  $env:MVP_MOCK = '1'
  if ($Mock) { $env:GAPFINDER_AUTO_MOCK = '1' }
  Write-Info '运行模式：Mock 演示（确定性示例数据，零 API 成本，不调用外部模型）'
} elseif (-not $keyConfigured) {
  $env:MVP_MOCK = '1'
  $env:GAPFINDER_AUTO_MOCK = '1'
  Write-Warn '未检测到模型服务 API Key，本次以 Mock 演示模式启动（页面顶部会显示 Mock 标识）。'
  Write-Warn '需要真实分析时：在项目根目录创建 .env.local，写入 LLM_API_KEY=...（或启动后在页面「设置」中配置），然后重启 start.ps1。'
} else {
  Write-Info '运行模式：真实模式（当前模型服务 provider 按 .env.local/环境变量生效）；文献文本会发送给当前模型服务。'
}
if ($env:LLM_MODEL) { Write-Info "主模型：$env:LLM_MODEL" } else { Write-Info '主模型：按 .env.local / 当前 provider 预设（可在页面「设置」中修改）' }
if ($env:LLM_FAST_MODEL) { Write-Info "轻量抽取模型：$env:LLM_FAST_MODEL" } else { Write-Info '轻量抽取模型：按 .env.local / 当前 provider 预设（可在页面「设置」中修改）' }
Write-Info '访问地址：仅绑定 127.0.0.1，端口 3000–3010 自动回退。'
Write-Host ''

$proc = Start-Process -FilePath $nodePath -ArgumentList @('app/server.js') -WorkingDirectory $root -NoNewWindow -PassThru
$url = $null
try {
  $ports = @()
  if ($Port -gt 0) { $ports += $Port }
  foreach ($p in 3000..3010) { if ($ports -notcontains $p) { $ports += $p } }
  for ($i = 0; $i -lt 120; $i++) {
    if ($proc.HasExited) { break }
    foreach ($p in $ports) {
      try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$p/api/health" -TimeoutSec 1 -ErrorAction Stop
        if ($health -and $health.service -eq 'research-gap-workbench') {
          $url = "http://127.0.0.1:$p/"
          break
        }
      } catch { }
    }
    if ($url) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $url) {
    if ($proc.HasExited) {
      Write-Fail "本地服务启动失败（退出码 $($proc.ExitCode)）。请查看上方错误信息。"
    } else {
      Write-Fail '本地服务未能在 60 秒内就绪。请检查端口占用或 Node 错误。'
    }
    exit 1
  }
  Write-Host ''
  Write-Info "服务已启动：$url"
  Write-Info '按 Ctrl+C 停止服务。任务数据保存在 data/ 目录。'
  Write-Host ''
  if (-not $NoBrowser) {
    try { Start-Process $url | Out-Null } catch { Write-Warn "无法自动打开浏览器，请手动访问：$url" }
  }
  Wait-Process -Id $proc.Id -ErrorAction SilentlyContinue
} finally {
  if ($proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
}
