#!/bin/sh
set -eu

# Novel Agent — Lightweight Local Execution Companion Launcher (macOS / Linux)
# Binds strictly to 127.0.0.1 loopback. Press Ctrl+C to stop cleanly.

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 20+ is required. Install it from https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo "0")
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Node.js 20 or newer is required (found $(node -v))." >&2
  exit 1
fi

echo "Starting Novel Agent Local Companion from: $ROOT_DIR"
echo "Loopback only (127.0.0.1). Never exposed to your network."
cd "$ROOT_DIR"
exec npx tsx companion/src/index.ts
