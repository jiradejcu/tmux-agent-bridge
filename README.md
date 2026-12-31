# tmux-agent-bridge

Run AI agents (Claude Code, Codex, Aider, anything with a terminal UI) in **tmux** on any number of machines,
then **control all of them from one PWA on your phone**: chat with each agent, answer its prompts,
and watch/drive each machine's Chrome. No VPN, no open ports.

```
 desktop  bridge ──outbound wss──┐
 gpu-box  bridge ──outbound wss──┼──▶  Cloudflare Worker relay  ◀──wss──  one PWA on your phone
 vps      bridge ──outbound wss──┘     (also serves the PWA)               ("needs you" inbox, all agents)

         └──────────── end-to-end encrypted: the relay only forwards ciphertext ────────────┘
```

- **One app for everything.** The home screen lists every machine and every tmux window, with live status and last line.
  Anything waiting for you on any machine is pinned to the top in a **Needs you** inbox. Tap, answer, go back.
- **No Tailscale, no port forwarding.** Each machine's bridge dials *out* to your own Cloudflare Worker. The phone talks to the same Worker.
- **Blind relay.** Each machine is paired with the phone through a random secret. Everything is AES-256-GCM encrypted
  between phone and machine; the Worker sees only a room id and ciphertext. Commands carry a timestamp and nonce, so a
  replayed command is rejected.
- **tmux is the only interface to the agent.** The bridge never talks to the agent directly, so you can
  `tmux attach -t agent` from a laptop at the same time and everything stays in sync.
- **Chrome as a live screencast** (DevTools protocol). Tap to click, drag to scroll, type, switch tabs, enter URLs.
- **"Needs you" detection + push**: Claude Code / Codex dialogs (`… esc to cancel`, `❯ 1.` / `› 1.` menus) within ~2 s,
  other prompts (`(y/n)`, `(Y)es/(N)o`, `Do you want…`) once output stops. Tuned on real screens in `test/fixtures/`.
  the agent turns yellow; optional push via [ntfy](https://ntfy.sh) even when the app is closed.
- No build step. Bridge: Node + `ws` + `puppeteer-core`. Relay: one Worker + Durable Object.

## Setup

### 1. Deploy the relay (once)

Needs a Cloudflare account and **Node.js 22.19+** for wrangler (the bridge itself runs on Node 18+). Durable Objects with SQLite storage are available on the Workers Free plan; check the current limits for your plan.

```bash
git clone https://github.com/jiradejcu/tmux-agent-bridge && cd tmux-agent-bridge/relay
npm install
npx wrangler login                  # on a box without a browser: export CLOUDFLARE_API_TOKEN=… instead
                                    # (dashboard → My Profile → API Tokens → "Edit Cloudflare Workers" template)
npx wrangler deploy                 # prints https://agents-relay.<you>.workers.dev
                                    # (a brand-new workers.dev subdomain can take a few minutes to get its TLS certificate)
npx wrangler secret put RELAY_KEY   # optional but recommended: only you can use your relay
```

The Worker serves the phone app from `../public` and relays WebSockets at `/ws/agent` and `/ws/client`.

### 2. Install the bridge on each machine

Debian/Ubuntu with systemd:

```bash
git clone https://github.com/jiradejcu/tmux-agent-bridge ~/tmux-agent-bridge
cd ~/tmux-agent-bridge
./install.sh --relay https://agents-relay.<you>.workers.dev --relay-key <RELAY_KEY>
```

It installs what's missing (tmux, Node 22, Chrome), creates a random **pairing secret** in
`~/.config/tmux-agent-bridge/env`, starts three systemd user services, and prints a **pairing link**
(and a QR code if `qrencode` is installed):

```
https://agents-relay.<you>.workers.dev/#pair=<secret>&k=<relay key>
```

| service | what |
|---|---|
| `tab-tmux` | tmux session `agent`, starting `AGENT_CMD` inside a shell |
| `tab-chrome` | Chrome with DevTools on `127.0.0.1:9222` (headless unless `--headful`) |
| `tab-bridge` | the bridge: connects out to the relay (and serves a local UI on `127.0.0.1:3000`) |

The agent defaults to `claude` (Claude Code, installed and logged in separately); `--agent-cmd "codex"` for another, `--no-agent` for a plain shell.
Other options: `--agent-dir`, `--headful` (desktop with a visible Chrome), `--no-chrome`, `--ntfy https://ntfy.sh/<topic>`.

### 3. Pair your phone

1. Open the first machine's pairing link on your phone. The app opens and adds that machine. **Add to Home Screen** / **Install app**.
2. For every other machine, open its pairing link the same way (it lands in the same app), or tap **＋ Machine** and paste it.

**One list on all your devices**: on the phone, ⋯ → **Copy sync link for another browser**, then open that link once on the laptop (or paste it
under **＋ Machine**). From then on, adding, renaming, reordering or removing a machine on one device shows up on the others within a minute, or when they
next open the app. The relay stores a single copy, encrypted with a key that is only in the sync link. The link controls all your machines, including ones
you add later: keep it like a password. Lost a device? On the others use ⋯ → **Stop syncing in this browser**, make a new sync link, and give each
machine a new pairing secret (below).

The part after `#` never leaves your phone (browsers don't send URL fragments to the server), so the relay never sees the secret.
The machine list and secrets live in the app's local storage on your phone.

## Using it

- **Home**: all machines and windows, sorted needs-you → working → idle, with each window's last line.
  ＋ on a machine opens a new tmux window there and starts `AGENT_CMD` in it; if that lists several commands, it asks which one (or just a shell); ✎ edits/removes it; ↻ reconnects.
  A machine shows **machine offline** when the relay is reachable but that machine's bridge isn't connected.
- **Terminal**: the pane with its colors. It follows new output; scroll up and it keeps your place
  (↓ jumps back, blue when there's new output). Tap a link to copy or open it, even one wrapped over several rows or cut short with "…" (the bridge widens the window for a moment to read the rest). Long-press to select and copy; the view holds still while you select.
  For text longer than the screen: ⋯ → **Copy text…** (or **Copy whole message**, shown while you select) lists Claude Code's recent messages in full, each with a Copy button,
  and the window's text (up to 5000 lines of scrollback for a shell; only the screen for other full-screen apps).
  Pinch to change the text size.
- **Width** (⋯ menu):
  - **Phone** (default): while you look at a window, the bridge resizes that tmux window to your screen
    (`tmux resize-window`), so Claude Code, Codex & co. redraw for ~45 columns instead of being wrapped.
    It gets its own size back a few seconds after you leave it (or when the bridge stops). A laptop attached
    to the same window sees it shrink meanwhile.
  - **Fit**: the window keeps its size; the text shrinks until a whole line fits.
  - **Pan**: the window is resized to 120 columns while you look at it; no wrapping, scroll sideways.
- **Quick replies**: when the agent asks, its options appear as buttons above the keys ("1 Yes", "2 No",
  "Yes, I trust this folder", y/n). Numbered menus get the digit; arrow menus get ↓…⏎.
- **Key row**: Esc, Tab, **Ctrl** latch (tap, then a key or a letter: Ctrl + u = `C-u`), End right after it (Ctrl + End),
  arrows, ⏎, ^C, PgUp/PgDn, Home, ^D, and an **Alt** latch at the end.
- **Message box** sends text to the pane and presses Enter (a short gap first, so TUIs don't treat Enter as part of a paste).
  Empty message + Send = just Enter.
  **Live** switches it to a raw keyboard: every key goes straight to the pane (typing, Backspace, Enter, arrows) —
  for shells, editors, `less`, or editing the agent's input in place.
  On a computer, Esc, Tab, arrows, Ctrl/Alt + letter etc. go to the pane wherever the focus is on the session page.
- **Images**: the picture button next to the box, or paste an image into the box. The phone shrinks big photos
  (2000 px, JPEG), the bridge saves the file in `UPLOAD_DIR` (owner-only, files older than 7 days are deleted) and
  its path lands in the box: add a message and Send, and the agent opens the file. For Claude Code, add that folder to
  `permissions.additionalDirectories` in `~/.claude/settings.json` so it reads it without asking.
- **Header**: tap the window name for every agent on every machine (needs you / working / idle); ‹ back;
  ⋯ for width, text size, theme (Auto/Dark/Light; the terminal itself stays dark), new/rename/close window.
- **Window names**: a window running Claude Code is named after its session (the topic Claude shows in the
  terminal title, e.g. "Fix login bug"), in the app and in tmux's status bar. New windows open without asking
  for a name. **Rename window** sets your own name (it sticks); an empty name makes it automatic again.
- **Browser**: toggle at the top. ⤢ full screen. The typing box sends text to the focused field.
  The screencast pauses while the app is in the background.

### Let the agent use the same Chrome

Point your agent's browser tool at `http://127.0.0.1:9222` (e.g. a Chrome DevTools / Playwright MCP server configured
with a CDP or browser URL). You then watch it browse live on your phone and can take over with a tap.

## Notifications

⋯ → **Enable notifications** on the home screen. ⋯ → **Reorder machines** changes the order of the machine cards (saved on the phone).
On iPhone this needs the app installed to the Home Screen (iOS 16.4+).

- **Web Push (app closed too)**: the phone creates its own VAPID key pair and push subscription and gives both to each
  machine over the encrypted channel (also to machines paired later, on their next connect). When an agent starts waiting,
  that machine encrypts the notification to the phone (RFC 8291) and posts it straight to the phone's push service
  (Apple / Google / Mozilla). The relay isn't involved; the push service sees only ciphertext.
  Subscriptions live in `~/.config/tmux-agent-bridge/push.json` on each machine; removing a machine in the app unsubscribes it.
- **Without Web Push** (browser lacks it): a system notification and app-icon badge while the app is open or in the background.
- **ntfy** (optional, any device): set `NTFY_URL` and install the ntfy app.
  Note: ntfy messages include the agent's question or last line and are *not* end-to-end encrypted unless you self-host ntfy.

## Security model

| who | can |
|---|---|
| someone with a machine's **pairing link** | fully control that machine's agents and its Chrome. Treat the link like an SSH key. |
| the **relay** (Cloudflare / whoever runs the Worker) | see which room ids are connected, when, and how much traffic. It can drop or delay messages. It **cannot** read output, read the secret, or inject commands (no key), and replayed commands are rejected. |
| someone with only the **relay key** | open connections to your relay. Without a pairing secret they can't find a room or decrypt anything. |

Details: room id = HKDF(secret, "room") (128 bits), key = HKDF(secret, "aes") → AES-256-GCM, random 96-bit IV per message,
direction bound as additional data (`a2c` / `c2a`). Phone → machine messages carry `_t` (time) and `_n` (nonce); the bridge
drops anything older than 2 minutes or seen before, so **the phone's clock must be roughly right**.

To revoke a phone or a leaked link: delete `PAIR_SECRET` from the machine's env file, rerun `./install.sh --relay …`
(a new secret is generated) and pair again.

Chrome's DevTools port is bound to `127.0.0.1` and uses its own profile directory. Anything the agent's Chrome is logged into
is reachable from the paired phone.

## Config (`~/.config/tmux-agent-bridge/env`)

| var | default | |
|---|---|---|
| `RELAY_URL` | – | your Worker URL; enables relay mode |
| `PAIR_SECRET` | random | 32-byte secret shared only with your phone |
| `RELAY_KEY` | – | must match the Worker's `RELAY_KEY` secret if set |
| `LOCAL_HTTP` | `1` | `0` = don't serve the local UI on `HOST:PORT` |
| `TOKEN` | random | for the local/direct UI (`?token=`) |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | local UI |
| `TMUX_SESSION` | `agent` | session created on start; new windows go here |
| `AUTO_RENAME` | `1` | name windows running Claude Code after their session (its terminal title); `0` = off. Only replaces tmux's default `automatic-rename-format`; windows you renamed keep their name |
| `AGENT_CMD`, `AGENT_DIR` | `claude` (via install.sh) / `$HOME` | started in new sessions/windows. Several commands to choose from on the phone: `AGENT_CMD="claude;claude --resume;claude --model opus"` (keep the quotes; the first is the default and the one started at boot) |
| `CHROME_URL` | `http://127.0.0.1:9222` | |
| `CHROME_HEADLESS` | `auto` | `auto` = headless when there's no display |
| `CHROME_WINDOW_SIZE` | `1280,900` | try `412,900` for a phone-shaped page |
| `NTFY_URL` | – | also push via ntfy when an agent needs you |
| `PUSH_FILE` | `~/.config/tmux-agent-bridge/push.json` | Web Push subscriptions of paired phones |
| `NOTIFY_IDLE` | `0` | `1` = also notify when output just stops |
| `IDLE_MS` | `6000` | quiet time before "idle"/"needs you" |
| `PROMPT_MS` | `1500` | how long a dialog footer (`esc to cancel`, `Press enter to confirm`…) must stay up to count as "needs you" |
| `POLL_MS` / `BG_POLL_MS` | `700` / `2000` | pane polling for viewed / other windows |
| `FAST_POLL_MS` | `40` | polling for 1.5 s after the phone sends input (swipe, key, message), so the app's reaction shows at once |
| `WAIT_REGEX` | built-in | what counts as "needs you" in the last lines |
| `SHELL_PROMPT_REGEX` | `[$#%]\s*$` | last line looks like a shell prompt → idle, not "needs you" |
| `UPLOAD_DIR` | `~/.cache/tmux-agent-bridge/uploads` | where images from the phone are saved |
| `TMUX_SOCKET` | – | use `tmux -L <name>` (several isolated bridges on one box) |
| `JPEG_QUALITY`, `SCREENCAST_MAX_WIDTH/HEIGHT` | `60`, `900`, `1600` | lower = less mobile data |

After editing: `systemctl --user restart tab-bridge tab-chrome`.
Machines update themselves: every hour `tab-update.timer` checks GitHub and, when there are new commits, runs
`./install.sh --update` (git pull, npm deps, restart the bridge; config and tmux windows stay). A copy with local
changes or commits of its own is left alone. Turn it off with `./install.sh --update --no-auto-update` (back on:
`--auto-update`); logs: `journalctl --user -u tab-update`. To update right now: `./install.sh --update`.
Machines installed before auto-update existed get it with `git pull && ./install.sh --update`.
The phone app itself is served by the relay: redeploy it (`cd relay && npx wrangler deploy`) for app changes.
Bridge logs: `journalctl --user -u tab-bridge -f`.

## Alternative: direct mode over Tailscale (no relay)

Skip the Worker: `./install.sh --tailscale-serve` publishes each bridge at `https://<machine>.<tailnet>.ts.net` and prints a
`…/#token=…` link. Open one on the phone (every bridge serves the same app) and add the others with **＋ Machine**.
Direct and relay machines can be mixed in the same app.

## Manual run (macOS, non-systemd, dev)

```bash
npm install
bin/start-chrome.sh &                       # or any Chrome with --remote-debugging-port=9222
tmux new -d -s agent
RELAY_URL=https://agents-relay.<you>.workers.dev PAIR_SECRET=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=') \
  node server.js
# then open  https://agents-relay.<you>.workers.dev/#pair=<that secret>
```

Local relay for development: `cd relay && npx wrangler dev`, then use `RELAY_URL=http://127.0.0.1:8787`.

## How it works

- **Read**: every tmux window is watched with `tmux capture-pane -p -J -S -400`: every `POLL_MS` for windows someone is
  viewing, every `BG_POLL_MS` for the rest. Viewers get full text on change; all clients get a small `overview`
  (status + last line per window), batched to at most once a second.
- **Write**: `tmux send-keys -l` for text, `tmux send-keys <Key>` for a small whitelist of keys.
- **Browser**: `puppeteer-core` attaches to the running Chrome, `Page.startScreencast` → JPEG frames (sent as raw bytes over
  the relay); taps/scrolls → `Input.dispatchMouseEvent`; typing → `Input.insertText`. Frames are dropped, not queued, on slow links.
- **Relay**: one Durable Object per room with hibernating WebSockets. Phone → relay: ciphertext. Relay → machine: `[id][ciphertext]`
  so the bridge can answer each phone separately. The bridge turns each phone into a virtual socket, so the same code handles
  local, direct and relayed connections. Shared crypto lives in `public/e2e.js` (WebCrypto, runs in the browser and in Node).

## Tests

```bash
npm install && (cd relay && npm ci)
npm test          # wrangler needs Node 22.19+, e.g. PATH=~/.local/node22/bin:$PATH npm test
```

- `test/status.test.mjs`: "needs you" detection and the home-screen summary line, against real Claude Code and Codex
  screens in `test/fixtures/` (add one: `tmux capture-pane -p -J -t <target> -S -400 > test/fixtures/<name>.txt`).
- `test/e2e.test.mjs`, `test/webpush.test.mjs`: crypto, including the RFC 8291 test vector.
- `test/integration.test.mjs`: local relay (`wrangler dev`) + two bridges on isolated tmux servers + a fake agent:
  needs-you → answer, chat, relay-side eavesdrop/inject/replay, machine offline/back, direct mode, and the real PWA in
  headless Chrome at phone size. Skips without tmux, wrangler or Chrome.
- Live checks against your own deployment (not part of `npm test`):
  `node test/phone.mjs` (reads the local config and lists what the phone would see),
  `test/live-claude.mjs` (real Claude Code prompt answered through the relay), `test/live-push.mjs` (real Web Push via Chrome).

## License

MIT
