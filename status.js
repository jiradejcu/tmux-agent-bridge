// Reading an agent's state from a captured tmux pane. Pure functions, no tmux, so
// they can be tested against real screens in test/fixtures/.

// "Needs you": something in the last lines asks for an answer. Built from real
// Claude Code / Codex / Aider screens (see test/fixtures):
//   Claude Code dialogs end with   "… · esc to cancel"            (permission, question, plan, trust)
//   Codex approvals end with       "Press enter to confirm or esc to cancel"
//   Codex menus use "›" not "❯":   "› 1. Trust and continue" … "enter continue · esc back"
//   Aider:                          "Run shell command? (Y)es/(N)o [Yes]:"
export const DEFAULT_WAIT =
  String.raw`\(y/n\)|\[y/N\]|\[Y/n\]|\(Y\)es/\(N\)o|Do you want|Would you like|proceed\?|Continue\?|Allow |Press Enter|` +
  String.raw`^\s*[❯›>▶]\s*1\.|esc to cancel|esc back|enter to (confirm|select|continue)|waiting for (your )?input`;

// A prompt this explicit doesn't need the full IDLE_MS of quiet before we say so.
export const STRONG_PROMPT = /esc to cancel|esc back|Press enter to confirm|enter to (confirm|select|continue)|\(Y\)es\/\(N\)o/i;

export const DEFAULT_SHELL = String.raw`[$#%]\s*$`;

// lines that are TUI furniture, never worth showing as "what's going on"
const RULE = /^[\s─━╌═▔▁│┃╭╮╰╯┌┐└┘]*$|^\s*[─━╌═▔▁]{8,}/; // incl. rules with a label at the end
const FOOTER = /\? for shortcuts|mode on\b|esc to interrupt|← for agents|\/effort\b|shift\+tab to cycle|ctrl\+x r to report|^\s*(Tip:|⎿\s*Tip:)|\/clear to start fresh|Update installed|[Rr]estart to (update|apply)|uncached|[Aa]uto-?update failed|claude doctor|npm i(nstall)? -g/;
const TIMING = /^[✻✶✳✢·*]\s.*\b(for \d+[ms]|done \d)|^\s*Worked for \d/; // "✻ Cooked for 4s · done 7:39 PM", "Worked for 5s • 7:46 PM"
const INPUT = /^\s*[❯›>](?!\s*\d+\.)/; // the agent's input line, not a numbered menu choice
const OPTION = /^\s*[❯›>▶]?\s*1\.\s/;

// index of a TUI input line near the bottom with furniture below it, or -1
// (a bare "> " as the very last line is a REPL prompt, handled like any other line)
function inputLine(lines) {
  for (let i = lines.length - 2; i >= Math.max(0, lines.length - 6); i--) {
    if (INPUT.test(lines[i])) return i;
  }
  return -1;
}

const nonBlank = (text) => text.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());

export function makeConfig({ waitRegex, shellRegex } = {}) {
  return {
    wait: new RegExp(waitRegex || DEFAULT_WAIT, 'im'),
    shell: new RegExp(shellRegex || DEFAULT_SHELL),
  };
}

// 'waiting' | 'idle' for a pane whose output has gone quiet
export function classify(text, cfg = makeConfig()) {
  const lines = nonBlank(text);
  if (!lines.length) return 'idle';
  // back at a shell prompt = the question was answered and the program exited
  if (cfg.shell.test(lines.at(-1))) return 'idle';
  // a dialog footer ("esc to cancel", "Press enter to confirm", …) is decisive
  if (STRONG_PROMPT.test(lines.slice(-2).join('\n'))) return 'waiting';
  // the agent's own input box is showing (Claude Code, Codex): its dialogs replace
  // the box, so this is "your turn, no question pending", even if the last reply
  // says "Do you want me to…" or "click Allow"
  if (inputLine(lines) >= 0) return 'idle';
  // only the last lines: a prompt that already scrolled up was answered
  return cfg.wait.test(lines.slice(-8).join('\n')) ? 'waiting' : 'idle';
}

// the pane text with glyphs that blink in place removed, so blinking isn't "output"
// (Claude Code blinks the ● of a tool call that's waiting for permission)
export const activity = (text) => text.replace(/[●⏺]/g, ' ');

// true when the bottom of the pane is an unmistakable prompt (answer it sooner)
export function strongPrompt(text) {
  return STRONG_PROMPT.test(nonBlank(text).slice(-2).join('\n'));
}

// What the dialog at the bottom asks, to tell "still the same question" from a new one:
// without the menu cursor, running timers, rules and line wrapping, which all change
// while the same dialog stays up
export function dialogKey(text) {
  const lines = nonBlank(text);
  const top = lines.findLastIndex((l) => /^\s*[─━═▔]{8,}/.test(l));
  return lines.slice(top >= 0 && top >= lines.length - 40 ? top + 1 : -12).join('\n')
    .replace(/\b\d+(\.\d+)?(ms|[smh])\b/g, '')
    .replace(/[❯›▶●⏺─━╌═▔▁│┃\s]/g, '');
}

// One line for the home screen: the question when waiting, otherwise the last
// meaningful output above the agent's input box and footer.
export function summary(text, status) {
  const lines = nonBlank(text);
  if (status === 'waiting') {
    const tail = lines.slice(-20);
    // the answer menu is the last "1." near the bottom (a plan above it may have its own "1.")
    let end = tail.findLastIndex((l) => OPTION.test(l));
    if (end < 0) end = tail.length;
    for (let i = end - 1; i >= Math.max(0, end - 12); i--) {
      const l = tail[i].trim();
      if (l.includes('?') && !RULE.test(l)) return clip(l.slice(0, l.lastIndexOf('?') + 1));
    }
  }
  // drop the input box and everything below it (footers)
  const input = inputLine(lines);
  const end = input >= 0 ? input : lines.length;
  for (let i = end - 1; i >= 0; i--) {
    const l = lines[i];
    if (RULE.test(l) || FOOTER.test(l) || TIMING.test(l.trim())) continue;
    return clip(l.trim().replace(/^[│┃]\s*|\s*[│┃]$/g, ''));
  }
  return clip((lines.at(-1) || '').trim());
}

const clip = (s) => (s.length > 160 ? `${s.slice(0, 159)}…` : s);

// Answers the phone can offer as buttons for the prompt at the bottom of the pane.
// Each is { label, keys: [tmux keys to press], current }. [] when nothing is asking.
//   numbered menu  "❯ 1. Yes" / "2. No"          → press the digit
//   cursor menu    "❯ No, exit" / "Yes, I trust"  → arrows to it, then Enter
//   y/n question   "Proceed? (y/n)"              → y / n
const MENU_ITEM = /^\s*([❯›>▶])?\s*(\d)\.\s+(.+?)\s*$/;
const CURSOR_ITEM = /^(\s*)([❯›>▶])\s+(\S.*?)\s*$/;
const YES_NO = /\(y\/n\)|\[y\/N\]|\[Y\/n\]|\(Y\)es\/\(N\)o/i;
const short = (s) => { s = s.replace(/\s{2,}.*$/, ''); return s.length > 48 ? `${s.slice(0, 47)}…` : s; };
export function choices(text) {
  const lines = nonBlank(text);
  const tail = lines.slice(-8).join('\n');
  if (YES_NO.test(tail) && !STRONG_PROMPT.test(tail)) {
    return [{ label: 'Yes', keys: ['y'] }, { label: 'No', keys: ['n'] }];
  }
  if (!STRONG_PROMPT.test(lines.slice(-3).join('\n'))) return [];
  // the menu is the one nearest the bottom: an older, answered menu can still be on screen
  const raw = text.split('\n').map((l) => l.replace(/\s+$/, ''));
  while (raw.length && !raw.at(-1)) raw.pop();
  const cur = raw.findLastIndex((l) => CURSOR_ITEM.test(l));
  const one = raw.findLastIndex((l) => MENU_ITEM.exec(l)?.[2] === '1');
  if (cur < 0 || cur < raw.length - 30) return [];
  if (one >= 0 && one <= cur && MENU_ITEM.test(raw[cur])) {
    // numbered: "❯ 1. Yes" / "2. No" (descriptions may sit under each option)
    const out = [];
    for (let i = one, want = 1; i < raw.length; i++) {
      const m = MENU_ITEM.exec(raw[i]);
      if (!m || Number(m[2]) !== want) continue;
      out.push({ label: short(m[3]), keys: [m[2]], current: !!m[1] });
      want++;
    }
    return out;
  }
  // cursor menu: the "❯" line and its neighbours at the same indent, no blank line between
  const col = CURSOR_ITEM.exec(raw[cur])[1].length;
  const item = (l) => l && l.length > col + 2 && /^\s*$/.test(l.slice(0, col + 2)) && l[col + 2] !== ' ';
  let a = cur, b = cur;
  while (a > 0 && item(raw[a - 1])) a--;
  while (b < raw.length - 1 && item(raw[b + 1])) b++;
  if (a === b) return [];
  const out = [];
  for (let i = a; i <= b; i++) {
    const d = i - cur;
    const label = i === cur ? CURSOR_ITEM.exec(raw[i])[3] : raw[i].trim();
    out.push({ label: short(label), keys: [...Array(Math.abs(d)).fill(d < 0 ? 'Up' : 'Down'), 'Enter'], current: i === cur });
  }
  return out;
}

// tmux `capture-pane -e` output without its escape sequences (SGR colors, OSC 8 links)
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
