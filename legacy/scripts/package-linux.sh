#!/usr/bin/env bash
# Linux (AppImage) packaging - same staging pipeline as package-mac.sh, minus
# signing/notarization. Must run ON a Linux machine (CI): the staged npm
# install is what pulls the platform-correct ffmpeg-static, Remotion
# compositor, @napi-rs/canvas, and better-sqlite3 - cross-packaging from a
# Mac would bake macOS binaries into the AppImage.
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "package-linux.sh must run on Linux (CI) - cross-packaging from $(uname -s) would ship wrong-platform native binaries." >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGING="$ROOT/build/pack-staging"
ELECTRON_VERSION="$(node -p "require('$ROOT/node_modules/electron/package.json').version")"

echo "==> Building client + electron bundle"
cd "$ROOT"
npm run build:client
npm run build:electron

echo "==> Assembling staging tree"
node scripts/stage-pack.mjs

echo "==> Installing production node_modules (npm, flat layout)"
cd "$STAGING"
npm install --omit=dev --no-audit --no-fund --no-package-lock

echo "==> Rebuilding native modules for Electron $ELECTRON_VERSION"
"$ROOT/node_modules/.bin/electron-rebuild" \
  --version "$ELECTRON_VERSION" \
  --module-dir "$STAGING" \
  --force \
  --which-module better-sqlite3 \
  --only better-sqlite3

echo "==> Packaging with electron-builder"
cd "$ROOT"
"$ROOT/node_modules/.bin/electron-builder" \
  --linux \
  --projectDir "$STAGING" \
  -c.electronVersion="$ELECTRON_VERSION"

echo "==> Done:"
ls -lh "$STAGING"/release/*.AppImage
