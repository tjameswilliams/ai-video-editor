#!/bin/bash
# Launch the unpackaged Electron shell (after build:client + build:electron).
#
# On macOS this goes through LaunchServices (`open`) rather than exec'ing the
# Electron binary. macOS attributes camera/microphone use to the "responsible"
# process, which for a plain child process is whatever started the chain. When
# that is a background job (a launchd agent, a process manager, cron) there is
# no app to show the permission prompt for, so access is denied silently: the
# recorder then gets a black camera and a microphone that delivers pure
# silence. Launched via `open`, Electron.app is its own responsible process and
# macOS prompts for it normally.
#
# Usage: scripts/launch-electron.sh [main-script]   (default electron/dist/main.mjs)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
MAIN="${1:-electron/dist/main.mjs}"
case "$MAIN" in /*) ;; *) MAIN="$ROOT/$MAIN" ;; esac

if [ "$(uname)" != "Darwin" ]; then
  exec npx electron "$MAIN"
fi

# .../Electron.app/Contents/MacOS/Electron -> .../Electron.app
APP="$(node -p "require('electron')")"
APP="${APP%/Contents/MacOS/*}"

# `open` starts the app with launchd's bare environment and no stdio, so pass
# the caller's environment through explicitly and tail a log file to keep the
# app's output on this script's stdout.
ENV_ARGS=()
while IFS= read -r -d '' kv; do
  case "${kv%%=*}" in _|PWD|OLDPWD|SHLVL) continue ;; esac
  ENV_ARGS+=(--env "$kv")
done < <(env -0)

LOG="$(mktemp -t ave-electron)"
tail -n +1 -F "$LOG" 2>/dev/null &
TAIL_PID=$!
disown "$TAIL_PID"
trap 'kill "$TAIL_PID" 2>/dev/null || true; rm -f "$LOG"' EXIT

# -n: always a fresh instance; -W: block until it quits, so whoever started
# this script sees the app's lifetime as the script's.
open -W -n -a "$APP" --stdout "$LOG" --stderr "$LOG" "${ENV_ARGS[@]}" --args "$MAIN"
