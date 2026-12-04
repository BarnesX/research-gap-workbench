#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

info() { printf '\033[36m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; }

info '=============================================='
info '  研究缺口与选题工作台 · MVP-R1 启动器'
info '=============================================='

if ! command -v node >/dev/null 2>&1; then
  fail '未检测到 Node.js（需要 Node ≥20）。请从 https://nodejs.org/ 安装后重试。'
  exit 1
fi

NODE_VERSION="$(node -v)"
NODE_MAJOR="$(printf '%s' "$NODE_VERSION" | sed -E 's/^v([0-9]+).*/\1/')"
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  fail "Node.js 版本过低：$NODE_VERSION（需要 ≥20）。"
  exit 1
fi
info "Node.js：$NODE_VERSION"

if [ ! -d node_modules/pdfjs-dist ] && [ "${SKIP_INSTALL:-0}" != "1" ]; then
  if command -v npm >/dev/null 2>&1; then
    info '首次运行：正在安装依赖（pdfjs-dist）…'
    npm install --no-audit --no-fund || warn '依赖安装失败：PDF 解析不可用；粘贴/DOI 仍可用。'
  else
    warn '未检测到 npm，无法安装 pdfjs-dist；PDF 解析将不可用。'
  fi
fi

has_key() {
  if [ -n "${LLM_API_KEY:-}" ] || [ -n "${DEEPSEEK_API_KEY:-}" ] || [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
    return 0
  fi
  if [ -f .env.local ] && grep -Eq '^[[:space:]]*(LLM_API_KEY|DEEPSEEK_API_KEY|ANTHROPIC_AUTH_TOKEN)[[:space:]]*=[[:space:]]*[^[:space:]]' .env.local; then
    return 0
  fi
  return 1
}

if [ "${MOCK:-0}" = "1" ] || [ "${MOCK:-0}" = "true" ]; then
  export MVP_MOCK=1
  info '运行模式：Mock 演示（零 API 成本，不调用外部模型）'
elif has_key; then
  info '运行模式：真实模型（使用设置页/.env.local 中当前生效的 provider）'
else
  export MVP_MOCK=1
  warn '未检测到模型 Key，本次以 Mock 演示模式启动；可在页面「设置」中配置 Key。'
fi

if [ -n "${PORT:-}" ] && [ "$PORT" != "0" ]; then
  export PORT
  PORTS=("$PORT")
else
  PORTS=(3000 3001 3002 3003 3004 3005 3006 3007 3008 3009 3010)
fi

info '仅绑定 127.0.0.1；任务数据保存在 data/ 目录。'
node app/server.js &
SERVER_PID=$!
cleanup() { kill "$SERVER_PID" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

URL=""
for _ in $(seq 1 120); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    fail '本地服务启动失败，请查看上方错误。'
    exit 1
  fi
  for p in "${PORTS[@]}"; do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS "http://127.0.0.1:$p/api/health" 2>/dev/null | grep -q 'research-gap-workbench'; then
        URL="http://127.0.0.1:$p/"
        break
      fi
    elif node -e "fetch('http://127.0.0.1:$p/api/health').then(r=>r.json()).then(j=>{if(j.service==='research-gap-workbench')process.exit(0);process.exit(1)}).catch(()=>process.exit(1))" 2>/dev/null; then
      URL="http://127.0.0.1:$p/"
      break
    fi
  done
  [ -n "$URL" ] && break
  sleep 0.5
done

if [ -z "$URL" ]; then
  fail '本地服务未能在 60 秒内就绪；请检查端口占用或 Node 错误。'
  exit 1
fi

info "服务已启动：$URL"
info '按 Ctrl+C 停止服务。'
if [ "${NO_BROWSER:-0}" != "1" ]; then
  if command -v open >/dev/null 2>&1; then
    open "$URL" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
  else
    warn "无法自动打开浏览器，请手动访问：$URL"
  fi
fi

wait "$SERVER_PID"
