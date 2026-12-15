#!/usr/bin/env bash
# Starts the Chrome that the bridge (and your agent) share, with DevTools on localhost only.
set -euo pipefail

CONF="${TAB_CONFIG:-$HOME/.config/tmux-agent-bridge/env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && set -a && . "$CONF" && set +a

CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser || true)}"
[ -n "$CHROME_BIN" ] || { echo "No Chrome/Chromium found; set CHROME_BIN" >&2; exit 1; }

PORT="${CHROME_DEBUG_PORT:-9222}"
PROFILE="${CHROME_PROFILE_DIR:-$HOME/.config/tmux-agent-bridge/chrome-profile}"
SIZE="${CHROME_WINDOW_SIZE:-1280,900}"
mkdir -p "$PROFILE"

args=(
  --remote-debugging-port="$PORT"
  --remote-debugging-address=127.0.0.1
  --user-data-dir="$PROFILE"
  --no-first-run
  --no-default-browser-check
  --window-size="$SIZE"
)

# auto: headless when there is no display
HEADLESS="${CHROME_HEADLESS:-auto}"
if [ "$HEADLESS" = auto ]; then
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then HEADLESS=0; else HEADLESS=1; fi
fi
[ "$HEADLESS" = 1 ] && args+=(--headless=new)

# shellcheck disable=SC2086
exec "$CHROME_BIN" "${args[@]}" ${CHROME_EXTRA_ARGS:-} "${CHROME_START_URL:-about:blank}"
