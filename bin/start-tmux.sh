#!/usr/bin/env bash
# Creates the agent's tmux session if it isn't there, optionally starting the agent in it.
set -euo pipefail

CONF="${TAB_CONFIG:-$HOME/.config/tmux-agent-bridge/env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && set -a && . "$CONF" && set +a

SESSION="${TMUX_SESSION:-agent}"
DIR="${AGENT_DIR:-$HOME}"

if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "tmux session '$SESSION' already running"
  exit 0
fi

tmux new-session -d -s "$SESSION" -c "$DIR" -x 120 -y 40
# Run the agent inside a normal shell, so the window survives if the agent exits.
# AGENT_CMD may list several commands ("claude;claude --resume"): the first is the default.
CMD="${AGENT_CMD:-}"; CMD="${CMD%%;*}"
if [ -n "$CMD" ]; then
  tmux send-keys -t "$SESSION" -l -- "$CMD"
  tmux send-keys -t "$SESSION" Enter
fi
echo "started tmux session '$SESSION' in $DIR"
