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
const FOOTER = /\? for shortcuts|mode on\b|esc to interrupt|← for agents|\/effort\b|shift\+tab to cycle|ctrl\+x r to report|^\s*(Tip:|⎿\s*Tip:)|\/clear to start fresh|Update installed|[Rr]estart to (update|apply)|uncached/;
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
