#!/usr/bin/env bash
# Run by tab-update.timer: if the branch on GitHub has new commits, update this machine
# (git pull, npm deps, restart the bridge: ./install.sh --update). Does nothing when the
# copy here has local changes or commits of its own, so it never overwrites work.
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"
[ -d .git ] || { echo "not a git checkout; skipping"; exit 0; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "local changes; skipping"; exit 0; fi
git rev-parse -q --verify '@{u}' >/dev/null || { echo "branch has no upstream; skipping"; exit 0; }
git fetch -q
LOCAL=$(git rev-parse HEAD) REMOTE=$(git rev-parse '@{u}')
[ "$LOCAL" = "$REMOTE" ] && { echo "up to date ($(git rev-parse --short HEAD))"; exit 0; }
if ! git merge-base --is-ancestor HEAD '@{u}'; then echo "local commits not on the remote; skipping"; exit 0; fi
echo "updating $(git rev-parse --short HEAD) -> $(git rev-parse --short '@{u}')"
exec "$APP_DIR/install.sh" --update
