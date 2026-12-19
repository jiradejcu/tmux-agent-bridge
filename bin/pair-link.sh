#!/usr/bin/env bash
# Prints this machine's pairing link and a QR code to scan with the phone.
#   bin/pair-link.sh            link + QR
#   bin/pair-link.sh --no-qr    link only
set -euo pipefail
CONF="${TAB_CONFIG:-$HOME/.config/tmux-agent-bridge/env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && set -a && . "$CONF" && set +a

if [ -n "${RELAY_URL:-}" ] && [ -n "${PAIR_SECRET:-}" ]; then
  LINK="$RELAY_URL/#pair=$PAIR_SECRET"
  [ -n "${RELAY_KEY:-}" ] && LINK="$LINK&k=$RELAY_KEY"
elif [ -n "${PUBLIC_URL:-}" ]; then
  LINK="$PUBLIC_URL/#token=${TOKEN:-}"
else
  echo "No RELAY_URL + PAIR_SECRET in $CONF (run install.sh --relay …)" >&2
  exit 1
fi

echo "  Pairing link for $(hostname) (treat it like a password; it holds this machine's encryption key):"
echo
echo "    $LINK"
echo
if [ "${1:-}" != "--no-qr" ]; then
  if command -v qrencode >/dev/null; then
    qrencode -t ansiutf8 -m 2 "$LINK"
  elif python3 -c 'import qrcode' 2>/dev/null; then
    python3 -c 'import qrcode,sys; q=qrcode.QRCode(border=2); q.add_data(sys.argv[1]); q.print_ascii(invert=True)' "$LINK"
  else
    echo "  (sudo apt install qrencode to show a QR code)"
  fi
  echo "  Scan it with the phone camera. iPhone, second machine onward: the Home Screen app keeps its own list,"
  echo "  so copy the link from the page that opens and paste it in the app under '＋ Machine'."
fi
