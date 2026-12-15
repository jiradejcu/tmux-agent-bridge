# tmux-agent-bridge

Run AI agents (Claude Code, Codex, Aider, anything with a terminal UI) in **tmux** on any number of machines,
then **control all of them from one PWA on your phone**: chat with each agent, answer its prompts,
and watch/drive each machine's Chrome.

```
                         ┌─ WebSocket ─▶ bridge @ desktop ──tmux──▶ agents   + Chrome (DevTools screencast)
 one PWA on your phone ──┼─ WebSocket ─▶ bridge @ gpu-box ──tmux──▶ agents   + Chrome
   (machine list +       └─ WebSocket ─▶ bridge @ vps     ──tmux──▶ agents   + Chrome
    "needs you" inbox)
```

- **One app for everything.** The home screen lists every machine and every tmux window on it, with live status.
  Anything waiting for you across all machines is pinned to the top in a **Needs you** inbox. Tap to open, answer, go back.
- **No central server.** Each machine runs its own small bridge; the PWA connects to all of them directly.
  Any bridge serves the same app, so install it from whichever machine you like.

- **tmux is the only interface to the agent.** The bridge never talks to the agent directly, so you can
  `tmux attach -t agent` from a laptop at the same time and everything stays in sync.
- **Chrome is shown as a live screencast** (JPEG frames from the DevTools protocol). Tap to click, drag to scroll,
  type into the page, switch tabs, enter URLs. Works in any mobile browser: the phone only receives images.
- **"Needs you" detection + push**: when the pane stops changing and ends in a prompt (`(y/n)`, `Do you want…`,
  `❯ 1.` menus…), the status turns yellow and, optionally, a push goes to your phone via [ntfy](https://ntfy.sh).
- No build step, two npm deps (`ws`, `puppeteer-core`).

## Install (on each machine you want to control)

Debian/Ubuntu with systemd:

```bash
git clone https://github.com/jiradejcu/tmux-agent-bridge ~/tmux-agent-bridge
cd ~/tmux-agent-bridge
./install.sh --agent-cmd "claude" --tailscale-serve
```

It installs what's missing (tmux, Node 22, Chrome), writes `~/.config/tmux-agent-bridge/env`
with a random token, sets up three **systemd user services**, and prints the URL to open on your phone:

| service | what |
|---|---|
| `tab-tmux` | tmux session `agent`, starting `AGENT_CMD` inside a shell |
| `tab-chrome` | Chrome with DevTools on `127.0.0.1:9222` (headless unless `--headful`) |
| `tab-bridge` | the web UI on `127.0.0.1:3000` |

Options: `--agent-cmd`, `--agent-dir`, `--headful` (desktop with a visible Chrome window), `--no-chrome`,
`--port`, `--ntfy https://ntfy.sh/<long-random-topic>`, `--tailscale-serve`.

### Add machines to the app

1. On your phone, open the link printed by the **first** machine (`https://box1.<tailnet>.ts.net/#token=…`).
   That machine is added automatically. Use **Add to Home Screen** / **Install app**.
2. For every other machine: in the app tap **＋ Machine** and paste the link that machine's `install.sh` printed.

The machine list (URLs + tokens) lives in the app's local storage on your phone; nothing is shared between machines.
Every machine must be reachable over **https** (`tailscale serve`) because the installed app is https.

### Reaching it from your phone

The bridge listens on **localhost only**. Use [Tailscale](https://tailscale.com) on the machine and the phone, then
`sudo tailscale serve --bg 3000` (or `./install.sh --tailscale-serve`) to get `https://<machine>.<tailnet>.ts.net`.
Several machines = one URL each; bookmark them all.

### Manual run (macOS, non-systemd, dev)

```bash
npm install
google-chrome --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  --user-data-dir="$HOME/.agent-chrome" --headless=new &     # or bin/start-chrome.sh
tmux new -d -s agent
TOKEN=change-me node server.js
# open http://127.0.0.1:3000/#token=change-me
```

## Using it

- **Home**: all machines and windows, sorted needs-you → working → idle, with each window's last line.
  ＋ on a machine opens a new tmux window there (optionally starting `AGENT_CMD`); ✎ edits/removes the machine.
- **Message box** sends text to the pane and presses Enter (a short gap first, so TUIs don't treat Enter as part of a paste).
  Empty message + Send = just Enter.
- **Key row**: ⏎, Esc, y, n, 1–3 (menu choices), arrows, Tab, Shift-Tab, ^C, ^D.
- **Window picker** in the header switches between windows on the same machine; ‹ goes back to all agents.
- **⋯ menu**: new window, new window + start agent, close window, wrap, text size.
- **Browser**: toggle at the top. ⤢ goes full screen. Typing box sends text to the focused field.
  Screencast pauses automatically when the page is in the background.

### Let the agent use the same Chrome

Point your agent's browser tool at `http://127.0.0.1:9222` (e.g. a Chrome DevTools / Playwright MCP server
configured with a CDP or browser URL). You then watch it browse live on your phone and can take over with a tap.

## Config (`~/.config/tmux-agent-bridge/env`)

| var | default | |
|---|---|---|
| `TOKEN` | random | required on the WebSocket (`?token=`) |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | |
| `TMUX_SESSION` | `agent` | session watched for notifications |
| `AGENT_CMD`, `AGENT_DIR` | – / `$HOME` | used by `tab-tmux` when it creates the session |
| `CHROME_URL` | `http://127.0.0.1:9222` | |
| `CHROME_HEADLESS` | `auto` | `auto` = headless when there's no display |
| `CHROME_WINDOW_SIZE` | `1280,900` | try `412,900` for a phone-shaped page |
| `NTFY_URL` | – | e.g. `https://ntfy.sh/your-long-random-topic` |
| `BG_POLL_MS` | `2000` | poll rate for windows nobody is looking at |
| `SHELL_PROMPT_REGEX` | `[$#%]\s*$` | last line looks like a shell prompt → idle, not "needs you" |
| `TMUX_SOCKET` | – | use `tmux -L <name>` (run several isolated bridges on one box) |
| `NOTIFY_IDLE` | `0` | `1` = also notify when output just stops |
| `IDLE_MS` | `6000` | quiet time before "idle"/"needs you" |
| `WAIT_REGEX` | built-in | what counts as "needs you" in the last lines |
| `JPEG_QUALITY`, `SCREENCAST_MAX_WIDTH/HEIGHT` | `60`, `900`, `1600` | lower = less mobile data |

After editing: `systemctl --user restart tab-bridge tab-chrome`.

## Notifications

- **App open or in the background**: tap `⋯ → Enable notifications` on the home screen. You get a system notification
  (and an app-icon badge count) whenever any agent on any machine starts waiting; tapping it opens that agent.
  On iPhone this needs the app installed to the Home Screen (iOS 16.4+).
- **App fully closed**: set `NTFY_URL` on each machine (they can all share one topic) and install the ntfy app.
  The bridges push directly, so this works without the PWA running.

## Security

Whoever can use this page can type into a shell on your machine and drive a browser with its logins.

- Keep it behind Tailscale (or Cloudflare Access). Don't port-forward it to the internet.
- Port 9222 is bound to `127.0.0.1`; never expose it. Chrome uses its own profile dir, so your normal profile isn't involved
  unless you log in there.
- Treat the token like a password; rotate it by editing the env file and restarting `tab-bridge`.
- Use a long, random ntfy topic: notification text includes the last lines of the pane.

## How it works

- **Read**: every tmux window is watched with `tmux capture-pane -p -J -S -400`: every `POLL_MS` (700 ms) for windows
  someone is viewing, every `BG_POLL_MS` (2 s) for the rest. Viewers get full text on change; all clients get a small
  `overview` (status + last line per window), batched to at most once a second.
- **Write**: `tmux send-keys -l` for text, `tmux send-keys <Key>` for a small whitelist of keys.
- **Browser**: `puppeteer-core` attaches to the running Chrome, opens a CDP session on the current tab,
  `Page.startScreencast` → frames to the phone; taps/scrolls → `Input.dispatchMouseEvent`; typing → `Input.insertText`.
  Frames are dropped (not queued) for slow connections.

## License

MIT
