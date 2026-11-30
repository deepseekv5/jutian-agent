#!/bin/bash
# 为 Electron 33.4.11 (NODE_MODULE_VERSION 130) 编译 better-sqlite3
# 解决 macOS 27 CLT C++ 头文件不完整的问题

set -e

ELECTRON_VERSION="33.4.11"
MODULE_DIR="node_modules/better-sqlite3"

if [ ! -d "$MODULE_DIR" ]; then
  echo "Error: $MODULE_DIR not found"
  exit 1
fi

# 目标架构：默认取当前机器架构，可用第一个参数或 ELECTRON_BUILD_ARCH 覆盖。
# 此前硬编码 arm64——在 Intel Mac（x64）上跑 npm run electron:build 会把
# better-sqlite3 编成 arm64，打出的 x64 包启动即报「架构不匹配」。
# 取值必须是 node-gyp 认识的 arm64/x64，macOS 的 uname 输出需转换。
TARGET_ARCH="${1:-${ELECTRON_BUILD_ARCH:-$(uname -m)}}"
case "$TARGET_ARCH" in
  arm64|aarch64) TARGET_ARCH=arm64 ;;
  x86_64|amd64|x64) TARGET_ARCH=x64 ;;
  *) echo "Error: 不支持的架构 '$TARGET_ARCH'（仅 arm64/x64）"; exit 1 ;;
esac

export SDKROOT
SDKROOT=$(xcrun --sdk macosx --show-sdk-path)
export CXXFLAGS="-isystem ${SDKROOT}/usr/include/c++/v1 -std=c++20"
# Homebrew 在 Apple Silicon 上是 /opt/homebrew，在 Intel Mac 上是 /usr/local。
# 两个都加进 PATH（后置优先），保证 node-gyp 在两种机器上都能找到工具链。
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"

echo "=== Rebuilding better-sqlite3 for Electron ${ELECTRON_VERSION} / ${TARGET_ARCH} ==="

cd "$MODULE_DIR"
npx node-gyp rebuild \
  --target="${ELECTRON_VERSION}" \
  --arch="${TARGET_ARCH}" \
  --dist-url=https://electronjs.org/headers \
  --release

echo "=== Verify: checking NODE_MODULE_VERSION ==="
grep -r "NODE_MODULE_VERSION" ~/Library/Caches/node-gyp/${ELECTRON_VERSION}/include/node/node_version.h | grep "#define NODE_MODULE_VERSION"

# 架构自检：确认产出的 .node 真是目标架构（file 在 macOS 一定有）。
# 防止 ABI 对但架构错（此前硬编码 arm64 的坑）静默混进 x64 安装包。
BUILT_NODE="build/Release/better_sqlite3.node"
if [ -f "$BUILT_NODE" ] && command -v file >/dev/null 2>&1; then
  FILE_OUT=$(file "$BUILT_NODE")
  echo "=== Verify arch: $FILE_OUT ==="
  case "$TARGET_ARCH" in
    arm64) echo "$FILE_OUT" | grep -qi 'arm64\|aarch64' || { echo "Error: 期望 arm64 但产出不是（$FILE_OUT）"; exit 1; } ;;
    x64)   echo "$FILE_OUT" | grep -qi 'x86_64\|x86-64' || { echo "Error: 期望 x64 但产出不是（$FILE_OUT）"; exit 1; } ;;
  esac
fi

echo "=== Rebuild complete (${TARGET_ARCH}) ==="
