#requires -Version 5.1
# 临时公网链接启动器（Windows）
# 访客自己填写模型 API Key；本脚本不读取、不打印、不上传任何 Key。
# 运行：powershell -ExecutionPolicy Bypass -File .\start-public.ps1
# 停止：在本窗口按 Ctrl+C；关闭窗口/关机后链接失效。

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location -LiteralPath $root

function Write-Info([string]$text) { Write-Host $text -ForegroundColor Cyan }
function Write-Warn([string]$text) { Write-Host $text -ForegroundColor Yellow }
function Write-Fail([string]$text) { Write-Host $text -ForegroundColor Red }

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $null }
  return $cmd.Source
}
function Find-FreePort {
  $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}
function Get-Cloudflared {
  $target = Join-Path $env:TEMP 'rgw-cloudflared.exe'
  if (Test-Path -LiteralPath $target) {
    if ((Get-Item -LiteralPath $target).Length -gt 1000000) { return $target }
  }
  Write-Info '首次运行：正在下载 Cloudflare 隧道工具（约 55MB）…'
  $url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  try {
    Invoke-WebRequest -Uri $url -OutFile $target -UseBasicParsing -TimeoutSec 300
  } catch {
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
      & $curl.Source -L --fail -o $target $url
    }
  }
  if (-not (Test-Path -LiteralPath $target) -or (Get-Item -LiteralPath $target).Length -lt 1000000) {
    throw "下载 cloudflared 失败。请手动下载：$url ，保存为 $target"
  }
  return $target
}

Write-Host ''
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host '  研究缺口与选题工作台 · 临时公网链接' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host ''

$nodePath = Find-Node
if (-not $nodePath) {
  Write-Fail '未检测到 Node.js（需要 Node >= 20）。'
  Write-Info '请从 https://nodejs.org/ 安装 Node.js 20 LTS 或更高版本，然后重新运行。'
  Read-Host '按回车退出'
  exit 1
}
$nodeVersion = (& $nodePath -v).Trim()
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)\.') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 20) {
  Write-Fail "Node.js 版本过低：$nodeVersion（需要 >= 20）。"
  Read-Host '按回车退出'
  exit 1
}
Write-Info "Node.js：$nodeVersion"

if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules\pdfjs-dist\package.json'))) {
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
  if ($npm) {
    Write-Info '首次运行：正在安装依赖（pdfjs-dist）…'
    & $npm.Source install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Write-Warn '依赖安装失败：PDF 解析不可用；粘贴摘要/DOI 仍可用。' }
  } else {
    Write-Warn '未检测到 npm：PDF 解析不可用；粘贴摘要/DOI 仍可用。'
  }
}

$port = Find-FreePort
$dataDir = Join-Path $env:TEMP ("rgw-public-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$env:PUBLIC_MODE = '1'
$env:COOKIE_SECURE = '1'
$env:HOST = '127.0.0.1'
$env:PORT = [string]$port
$env:DATA_DIR = $dataDir
Remove-Item Env:PUBLIC_OWNER_KEY -ErrorAction SilentlyContinue
Remove-Item Env:PUBLIC_ALLOW_PRIVATE_LLM -ErrorAction SilentlyContinue
Remove-Item Env:MVP_MOCK -ErrorAction SilentlyContinue
Remove-Item Env:GAPFINDER_AUTO_MOCK -ErrorAction SilentlyContinue

Write-Info "本地端口：$port"
Write-Info '正在启动服务…'
$nodeProc = Start-Process -FilePath $nodePath -ArgumentList @('app/server.js') -WorkingDirectory $root -PassThru -WindowStyle Hidden
$cfProc = $null
$cfOut = Join-Path $env:TEMP 'rgw-cloudflared.out'
$cfErr = Join-Path $env:TEMP 'rgw-cloudflared.err'
$publicUrl = $null
$ready = $false

try {
  for ($i = 0; $i -lt 120; $i++) {
    if ($nodeProc.HasExited) { break }
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 1 -ErrorAction Stop
      if ($health -and $health.service -eq 'research-gap-workbench') { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) {
    Write-Fail '本地服务未能启动。请检查 Node/端口错误后重试。'
    exit 1
  }

  $cloudflared = Get-Cloudflared
  Write-Info '正在创建临时公网隧道…'
  $attempt = 0
  while (-not $publicUrl -and $attempt -lt 3) {
    $attempt = $attempt + 1
    Remove-Item -LiteralPath $cfOut, $cfErr -Force -ErrorAction SilentlyContinue
    $cfProc = Start-Process -FilePath $cloudflared -ArgumentList @('tunnel', '--url', "http://127.0.0.1:$port", '--no-autoupdate') -PassThru -WindowStyle Hidden -RedirectStandardOutput $cfOut -RedirectStandardError $cfErr
    $i = 0
    while ($i -lt 60 -and -not $publicUrl) {
      $i = $i + 1
      Start-Sleep -Milliseconds 500
      $text = ''
      if (Test-Path -LiteralPath $cfOut) {
        $text = $text + (Get-Content -LiteralPath $cfOut -Raw -ErrorAction SilentlyContinue)
      }
      if (Test-Path -LiteralPath $cfErr) {
        $text = $text + (Get-Content -LiteralPath $cfErr -Raw -ErrorAction SilentlyContinue)
      }
      if ($text -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
        $publicUrl = $Matches[0]
      }
      elseif ($text -match 'status 429|429 Too Many') {
        break
      }
    }
    if (-not $publicUrl) {
      if ($cfProc -and -not $cfProc.HasExited) { Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue }
      if ($attempt -lt 3) { Write-Warn "隧道创建失败/被限流，5 秒后重试（第 $attempt 次）…"; Start-Sleep -Seconds 5 }
    }
  }
  if (-not $publicUrl) {
    Write-Fail '未能创建公网隧道（可能被 Cloudflare 限流）。请稍后重新运行本脚本。'
    if (Test-Path -LiteralPath $cfErr) { Write-Host ''; Get-Content -LiteralPath $cfErr -Tail 8 }
    exit 1
  }

  Write-Host ''
  Write-Host '==============================================' -ForegroundColor Green
  Write-Host '  公网链接（发给助教/试用人）：' -ForegroundColor Green
  Write-Host "  $publicUrl" -ForegroundColor White
  Write-Host '==============================================' -ForegroundColor Green
  try { Set-Clipboard -Value $publicUrl } catch { }
  Write-Host ''
  Write-Info '链接已复制到剪贴板。访客打开后，在首启向导或「设置」里填写自己的模型 API Key。'
  Write-Info '保持本窗口和电脑开机；关闭窗口/睡眠/关机后链接失效。'
  Write-Info '按 Ctrl+C 停止并关闭公网链接。'
  Write-Host ''
  Wait-Process -Id $nodeProc.Id -ErrorAction SilentlyContinue
} finally {
  if ($cfProc -and -not $cfProc.HasExited) { Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue }
  if ($nodeProc -and -not $nodeProc.HasExited) { Stop-Process -Id $nodeProc.Id -Force -ErrorAction SilentlyContinue }
  Write-Host ''
  Write-Info '服务已停止；公网链接已失效。'
}
