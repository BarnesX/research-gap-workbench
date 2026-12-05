#requires -Version 5.1
# 纯静态版本地预览脚本：进入 app/public 起静态服务器（python -m http.server 8000）。
# 若 Windows 提示脚本被禁止，请在 PowerShell 中运行：
#   powershell -ExecutionPolicy Bypass -File .\start.ps1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$staticDir = Join-Path $root 'app\public'
Set-Location -LiteralPath $root
try {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch { }

function Write-Info([string]$text) { Write-Host $text -ForegroundColor Cyan }
function Write-Warn([string]$text) { Write-Host $text -ForegroundColor Yellow }
function Write-Fail([string]$text) { Write-Host $text -ForegroundColor Red }

Write-Host ''
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host '  研究缺口与选题工作台 · 纯静态版本地预览' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor DarkCyan
Write-Host ''

if (-not (Test-Path -LiteralPath $staticDir)) {
  Write-Fail "未找到静态站目录：$staticDir"
  Write-Info '请确认 app/public/ 目录完整后再运行。'
  exit 1
}

function Find-Python {
  $cmd = Get-Command python -ErrorAction SilentlyContinue
  if ($cmd) { return @{ File = $cmd.Source; Args = @() } }
  $py = Get-Command py -ErrorAction SilentlyContinue
  if ($py) { return @{ File = $py.Source; Args = @('-3') } }
  return $null
}

$python = Find-Python
if (-not $python) {
  Write-Fail '未检测到 Python，无法运行 python -m http.server 8000。'
  Write-Info '请安装 Python 3（https://www.python.org/），或在 app/public 目录下改用 npx serve 等价命令：'
  Write-Info '  npx serve'
  Write-Info '  （或 npx http-server -p 8000）'
  Write-Info '然后浏览器访问 http://127.0.0.1:8000/ 。'
  exit 1
}

Write-Info "静态目录：$staticDir"
Write-Info '预览地址：http://127.0.0.1:8000/ （按 Ctrl+C 停止）'
Write-Host ''

Set-Location -LiteralPath $staticDir
& $python.File @($python.Args + @('-m', 'http.server', '8000'))
