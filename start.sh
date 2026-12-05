#!/usr/bin/env bash
# 纯静态版本地预览脚本：进入 app/public 起静态服务器（python -m http.server 8000）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATIC_DIR="$ROOT/app/public"
cd "$ROOT"

info() { printf '\033[36m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; }

info '=============================================='
info '  研究缺口与选题工作台 · 纯静态版本地预览'
info '=============================================='

if [ ! -d "$STATIC_DIR" ]; then
  fail "未找到静态站目录：$STATIC_DIR"
  info '请确认 app/public/ 目录完整后再运行。'
  exit 1
fi

PYTHON_BIN=""
if command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1; then
  PYTHON_BIN="python"
fi

if [ -z "$PYTHON_BIN" ]; then
  fail '未检测到 Python，无法运行 python -m http.server 8000。'
  info '请安装 Python 3，或在 app/public 目录下改用 npx serve 等价命令：'
  info '  npx serve'
  info '  （或 npx http-server -p 8000）'
  info '然后浏览器访问 http://127.0.0.1:8000/ 。'
  exit 1
fi

info "静态目录：$STATIC_DIR"
info '预览地址：http://127.0.0.1:8000/ （按 Ctrl+C 停止）'

cd "$STATIC_DIR"
exec "$PYTHON_BIN" -m http.server 8000
