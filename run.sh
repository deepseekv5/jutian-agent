#!/usr/bin/env bash
# 巨天agent — 一键启动开发环境(自动安装依赖)
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[jutian] 未检测到 Node.js,请先安装 Node.js 18+:https://nodejs.org" >&2
  exit 1
fi
# v18.9.6：低版本 Node 会在 obscure 语法/API 处崩（如 structuredClone/AbortSignal.timeout），
# 启动时给出明确指引而不是让用户看一堆编译错误。老 Intel Mac 常见 Node 14/16。
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[jutian] 当前 Node.js $(node -v 2>/dev/null) 版本过低,需要 18+。请升级:https://nodejs.org" >&2
  exit 1
fi

if [ ! -f node_modules/vite/bin/vite.js ]; then
  echo "[jutian] 首次运行,正在安装依赖(约 1-2 分钟)..."
  npm install
fi

exec node scripts/dev.mjs
