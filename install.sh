#!/bin/sh
# DeepSafe Harness 一键安装（macOS / Linux；要求系统已有 Node.js >= 22）
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js >= 22，请先安装 Node.js 后重试。" >&2
  exit 1
fi
exec node "$DIR/bin/install.mjs" "$@"
