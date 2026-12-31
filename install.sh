#!/usr/bin/env bash
# One-command setup for each machine you want to control (Debian/Ubuntu + systemd).
#
#   git clone https://github.com/jiradejcu/tmux-agent-bridge ~/tmux-agent-bridge
#   cd ~/tmux-agent-bridge && ./install.sh [options]
#
# Options:
#   --relay URL            connect out to your Cloudflare relay (no Tailscale), e.g. https://agents-relay.you.workers.dev
#   --relay-key KEY        the relay's RELAY_KEY, if you set one
#   --agent-cmd CMD        command to start in the tmux session and in new windows (default: claude);
#                          several to choose from on the phone: "claude;claude --resume" (first = default)
#   --no-agent             start just a shell, no agent
#   --agent-dir DIR        working dir for the agent (default: $HOME)
#   --headful              run Chrome with a visible window (desktop machines)
#   --no-chrome            skip Chrome entirely (chat/tmux only)
#   --port N               bridge port (default 3000)
#   --ntfy URL             push notifications, e.g. https://ntfy.sh/some-long-random-topic
#   --tailscale-serve      (instead of --relay) expose the bridge on your tailnet with `tailscale serve`
#   --no-auto-update       don't update this machine from GitHub by itself (default: checks hourly)
#   --auto-update          turn hourly auto-update back on
#
# Update an installed machine to the latest code (git pull, npm deps, restart the bridge;
# config, services and the agent's tmux windows are left alone):
#   ./install.sh --update
# Installed machines also do this by themselves every hour (tab-update.timer), skipping a
# copy with local changes. Logs: journalctl --user -u tab-update
set -euo pipefail

UPDATE=0 PULLED=0 AUTO_UPDATE="" AGENT_SET=0 RELAY="" RELAY_KEY_ARG="" AGENT_CMD="claude" AGENT_DIR="$HOME" HEADFUL=0 NO_CHROME=0 PORT=3000 NTFY="" TS_SERVE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --relay) RELAY="${2%/}"; shift 2 ;;
    --relay-key) RELAY_KEY_ARG="$2"; shift 2 ;;
    --agent-cmd) AGENT_CMD="$2"; AGENT_SET=1; shift 2 ;;
    --no-agent) AGENT_CMD=""; AGENT_SET=1; shift ;;
    --agent-dir) AGENT_DIR="$2"; shift 2 ;;
    --headful) HEADFUL=1; shift ;;
    --no-chrome) NO_CHROME=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --ntfy) NTFY="$2"; shift 2 ;;
    --tailscale-serve) TS_SERVE=1; shift ;;
    --update) UPDATE=1; shift ;;
    --update-pulled) UPDATE=1; PULLED=1; shift ;; # internal: --update after the pull, running the new install.sh
    --auto-update) AUTO_UPDATE=1; shift ;;
    --no-auto-update) AUTO_UPDATE=0; shift ;;
    -h|--help) sed -n '2,/^set -euo/{/^#/p}' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
CONF_DIR="$HOME/.config/tmux-agent-bridge"
CONF="$CONF_DIR/env"
UNIT_DIR="$HOME/.config/systemd/user"
say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
setvar() { # setvar NAME VALUE: replace or append in $CONF
  if grep -q "^$1=" "$CONF"; then sed -i "s|^$1=.*|$1=$2|" "$CONF"; else echo "$1=$2" >> "$CONF"; fi
}
# --agent-cmd / --no-agent given again on an installed machine: change the kept config too
set_agent_cmd() {
  if [ "$AGENT_SET" = 1 ] && [ -f "$CONF" ]; then
    say "Setting AGENT_CMD=${AGENT_CMD:-<none>} in $CONF"
    setvar AGENT_CMD "\"$AGENT_CMD\"" # quoted: the file is also read by bash
  fi
}

# hourly self-update from GitHub (tab-update.timer -> bin/auto-update.sh); AUTO_UPDATE=0 in $CONF turns it off
install_updater() {
  [ -f "$CONF" ] || return 0
  if [ -n "$AUTO_UPDATE" ]; then setvar AUTO_UPDATE "$AUTO_UPDATE"; fi
  local on; on="$(sed -n 's/^AUTO_UPDATE=//p' "$CONF" | tail -1)"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/tab-update.service" <<UNIT
[Unit]
Description=Update tmux-agent-bridge from GitHub

[Service]
Type=oneshot
WorkingDirectory=$APP_DIR
Environment=PATH=$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin
ExecStart=$APP_DIR/bin/auto-update.sh
UNIT
  cat > "$UNIT_DIR/tab-update.timer" <<UNIT
[Unit]
Description=Check GitHub for tmux-agent-bridge updates every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=10min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl --user daemon-reload
  if [ "$on" = 0 ]; then
    systemctl --user disable --now tab-update.timer 2>/dev/null || true
    say "Auto-update is off (AUTO_UPDATE=0)"
  else
    systemctl --user enable tab-update.timer >/dev/null 2>&1
    # restart, not just start: a timer that is already on must pick up its new schedule
    systemctl --user restart tab-update.timer
    say "Auto-update is on: checks GitHub every hour (journalctl --user -u tab-update)"
  fi
}

if [ "$UPDATE" = 1 ]; then
  cd "$APP_DIR"
  if [ -d .git ] && [ "$PULLED" = 0 ]; then
    say "Pulling the latest code"
    git pull --ff-only || { echo "git pull failed (local changes?). Fix it, then run ./install.sh --update again." >&2; exit 1; }
    # carry on with the install.sh just pulled, so updates can change the update steps too
    args=(--update-pulled)
    if [ -n "$AUTO_UPDATE" ]; then if [ "$AUTO_UPDATE" = 1 ]; then args+=(--auto-update); else args+=(--no-auto-update); fi; fi
    if [ "$AGENT_SET" = 1 ]; then if [ -n "$AGENT_CMD" ]; then args+=(--agent-cmd "$AGENT_CMD"); else args+=(--no-agent); fi; fi
    exec "$APP_DIR/install.sh" "${args[@]}"
  fi
  say "Installing npm dependencies"
  if [ -f package-lock.json ]; then npm ci --omit=dev --silent; else npm install --omit=dev --silent; fi
  chmod +x bin/*.sh
  set_agent_cmd
  install_updater
  say "Restarting the bridge"
  systemctl --user restart tab-bridge.service
  sleep 2
  systemctl --user --no-pager --lines=3 status tab-bridge.service | sed -n '3p;$p'
  say "Updated. Close and reopen the phone app to load a new version of it."
  exit 0
fi

command -v systemctl >/dev/null || { echo "This installer needs systemd. See README for manual steps." >&2; exit 1; }
command -v apt-get >/dev/null || { echo "This installer supports Debian/Ubuntu (apt). See README for manual steps." >&2; exit 1; }

# ---- packages ----
need=()
for p in tmux curl git qrencode; do command -v "$p" >/dev/null || need+=("$p"); done
if [ ${#need[@]} -gt 0 ]; then
  say "Installing ${need[*]}"
  $SUDO apt-get update -qq && $SUDO apt-get install -y -qq "${need[@]}"
fi

node_ok() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ]; }
if ! node_ok; then
  say "Installing Node.js 22 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
  $SUDO apt-get install -y -qq nodejs
fi

find_chrome() { command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser || true; }
if [ "$NO_CHROME" = 0 ] && [ -z "$(find_chrome)" ]; then
  if [ "$(dpkg --print-architecture)" = amd64 ]; then
    say "Installing Google Chrome"
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
    $SUDO apt-get install -y -qq "$tmp/chrome.deb"
    rm -rf "$tmp"
  else
    say "Installing Chromium"
    $SUDO apt-get install -y -qq chromium || $SUDO apt-get install -y -qq chromium-browser
  fi
fi

if [ -n "$AGENT_CMD" ] && ! bash -lc "command -v ${AGENT_CMD%%[ ;]*}" >/dev/null 2>&1; then
  say "Note: '${AGENT_CMD%%[ ;]*}' isn't installed for $USER yet; the tmux session will start it once it is (or use --agent-cmd / --no-agent)"
fi

# ---- app deps ----
say "Installing npm dependencies"
cd "$APP_DIR"
if [ -f package-lock.json ]; then npm ci --omit=dev --silent; else npm install --omit=dev --silent; fi
chmod +x bin/*.sh

# ---- config (kept if it already exists) ----
mkdir -p "$CONF_DIR"
if [ ! -f "$CONF" ]; then
  say "Writing $CONF"
  TOKEN="$(node -e 'console.log(require("crypto").randomBytes(18).toString("base64url"))')"
  cat > "$CONF" <<EOF
# tmux-agent-bridge config. Restart after editing:
#   systemctl --user restart tab-bridge tab-chrome
TOKEN=$TOKEN
HOST=127.0.0.1
PORT=$PORT
TMUX_SESSION=agent
AGENT_DIR=$AGENT_DIR
AGENT_CMD="$AGENT_CMD"
CHROME_URL=http://127.0.0.1:9222
CHROME_HEADLESS=$([ "$HEADFUL" = 1 ] && echo 0 || echo auto)
CHROME_WINDOW_SIZE=1280,900
NTFY_URL=$NTFY
# NOTIFY_IDLE=1
# IDLE_MS=6000
# WAIT_REGEX=...
EOF
  chmod 600 "$CONF"
else
  say "Keeping existing $CONF"
  set_agent_cmd
fi
# relay settings can be added to an existing config later
if [ -n "$RELAY" ]; then
  setvar RELAY_URL "$RELAY"
  [ -n "$RELAY_KEY_ARG" ] && setvar RELAY_KEY "$RELAY_KEY_ARG"
  if ! grep -q '^PAIR_SECRET=.' "$CONF"; then
    setvar PAIR_SECRET "$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"
  fi
fi
# shellcheck disable=SC1090
set -a; . "$CONF"; set +a

# ---- systemd user units ----
say "Installing systemd user services"
mkdir -p "$UNIT_DIR"
NODE_BIN="$(command -v node)"
TMUX_BIN="$(command -v tmux)"

cat > "$UNIT_DIR/tab-tmux.service" <<EOF
[Unit]
Description=tmux session for the AI agent

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$APP_DIR/bin/start-tmux.sh
ExecStop=$TMUX_BIN kill-session -t \${TMUX_SESSION}
EnvironmentFile=$CONF
# stop only the (already exited) start script, never the tmux server holding the agent
KillMode=process

[Install]
WantedBy=default.target
EOF

# Headful Chrome must wait for the desktop session. Headless Chrome must NOT be
# ordered After=default.target: it is part of default.target, and tab-bridge
# (also in default.target) is After=tab-chrome, so systemd sees a cycle and
# drops tab-bridge at boot.
if [ "$HEADFUL" = 1 ]; then
  CHROME_TARGET=graphical-session.target; CHROME_AFTER="After=graphical-session.target"
else
  CHROME_TARGET=default.target; CHROME_AFTER=""
fi
cat > "$UNIT_DIR/tab-chrome.service" <<EOF
[Unit]
Description=Chrome with DevTools on localhost for tmux-agent-bridge
$CHROME_AFTER

[Service]
ExecStart=$APP_DIR/bin/start-chrome.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=$CHROME_TARGET
EOF

cat > "$UNIT_DIR/tab-bridge.service" <<EOF
[Unit]
Description=tmux-agent-bridge web UI
After=tab-tmux.service tab-chrome.service
Wants=tab-tmux.service

[Service]
WorkingDirectory=$APP_DIR
EnvironmentFile=$CONF
Environment=PATH=$(dirname "$NODE_BIN"):$(dirname "$TMUX_BIN"):/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=2
# only stop node; a tmux server started by the bridge must survive restarts
KillMode=process

[Install]
WantedBy=default.target
EOF

# keep user services running after logout / at boot
if command -v loginctl >/dev/null; then $SUDO loginctl enable-linger "$USER" || true; fi

systemctl --user daemon-reload
systemctl --user enable --now tab-tmux.service
[ "$NO_CHROME" = 0 ] && systemctl --user enable --now tab-chrome.service
systemctl --user enable --now tab-bridge.service
systemctl --user restart tab-bridge.service
install_updater

# ---- tailscale ----
URL="http://127.0.0.1:$PORT"
if [ "$TS_SERVE" = 1 ]; then
  if command -v tailscale >/dev/null; then
    say "Publishing on your tailnet with tailscale serve"
    $SUDO tailscale serve --bg "$PORT"
    DNS="$(tailscale status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,""))}catch{}})')"
    [ -n "$DNS" ] && URL="https://$DNS"
  else
    echo "tailscale not installed: https://tailscale.com/download" >&2
  fi
fi

echo
say "Done."
if [ -n "${RELAY_URL:-}" ] && [ -n "${PAIR_SECRET:-}" ]; then
  "$APP_DIR/bin/pair-link.sh"
  echo "  Show it again any time:  $APP_DIR/bin/pair-link.sh"
  echo "    - first machine: open it on your phone, then Add to Home Screen"
  echo "    - other machines: in the app tap '＋ Machine' and paste it (or scan it on Android)"
else
  echo "  Link for the phone app:  $URL/#token=$TOKEN"
  echo "    - first machine: open it on your phone, then Add to Home Screen"
  echo "    - other machines: in the app tap '＋ Machine' and paste it"
  [ "$TS_SERVE" = 0 ] && echo "  Not reachable from your phone yet: use --relay <your worker url>, or --tailscale-serve"
fi
echo "  Config: $CONF"
echo "  Attach from a terminal any time:  tmux attach -t ${TMUX_SESSION:-agent}"
echo "  Logs:  journalctl --user -u tab-bridge -f"
