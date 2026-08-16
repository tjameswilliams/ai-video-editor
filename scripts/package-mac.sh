#!/usr/bin/env bash
# Deterministic macOS packaging pipeline.
#
#   1. Build client + electron bundle (uses the dev tree; Bun is fine here).
#   2. Assemble build/pack-staging with a flat production-only npm install
#      (the repo's Bun symlink store is not safe to package from).
#   3. electron-rebuild better-sqlite3 against Electron's ABI.
#   4. electron-builder from the staging tree. Signing uses the Developer ID
#      identity in the keychain automatically. Notarization runs when
#      APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID are exported.
#
# Output: build/pack-staging/release/*.dmg
set -euo pipefail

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
# Notarization credentials, either of:
#   - APPLE_KEYCHAIN_PROFILE: a profile stored via
#     `xcrun notarytool store-credentials <profile>` (preferred - no secrets
#     in env). @electron/notarize reads this env var directly.
#   - APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID env vars (CI).
NOTARIZE_ARGS=()
if [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
  echo "    notarization: enabled (keychain profile $APPLE_KEYCHAIN_PROFILE)"
  NOTARIZE_ARGS+=("-c.mac.notarize=true")
elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
  echo "    notarization: enabled (team $APPLE_TEAM_ID)"
  NOTARIZE_ARGS+=("-c.mac.notarize=true")
else
  echo "    notarization: SKIPPED - set APPLE_KEYCHAIN_PROFILE (preferred) or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID"
fi

cd "$ROOT"
"$ROOT/node_modules/.bin/electron-builder" \
  --mac \
  --projectDir "$STAGING" \
  -c.electronVersion="$ELECTRON_VERSION" \
  "${NOTARIZE_ARGS[@]+"${NOTARIZE_ARGS[@]}"}"

# electron-builder notarizes and staples the .app, but ships the DMG
# container unsigned. Sign + notarize + staple the DMG too so Gatekeeper
# accepts the download itself, not just the app inside it.
if [[ ${#NOTARIZE_ARGS[@]} -gt 0 ]]; then
  DMG="$(ls "$STAGING"/release/*.dmg | head -1)"
  IDENTITY="$(security find-identity -v -p codesigning | grep "Developer ID Application" | head -1 | sed -E 's/.*"(.+)"/\1/')"
  echo "==> Signing + notarizing DMG container"
  codesign --sign "$IDENTITY" --force --timestamp "$DMG"
  if [[ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]]; then
    xcrun notarytool submit "$DMG" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait
  else
    xcrun notarytool submit "$DMG" --apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  fi
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
fi

echo "==> Done:"
ls -lh "$STAGING"/release/*.dmg
