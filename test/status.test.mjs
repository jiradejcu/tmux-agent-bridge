// "Needs you" detection against real screens captured from Claude Code and Codex in tmux.
// Add a fixture: tmux capture-pane -p -J -t <target> -S -400 > test/fixtures/<name>.txt
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classify, summary, strongPrompt, activity, dialogKey, makeConfig } from '../status.js';

const fx = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8');
const FURNITURE = /for shortcuts|mode on|esc to|for agents|\/effort|^[─╌\s]*$/;

const cases = {
  // name: [status, summary (string = exact, RegExp = match), strong prompt?]
  'claude-trust-folder': ['waiting', 'Trust this folder?', true],
  'claude-bash-permission': ['waiting', 'Do you want to proceed?', true],
  'claude-write-permission': ['waiting', 'Do you want to create notes.md?', true],
  'claude-ask-question': ['waiting', 'Which language do you prefer for a hello world script?', true],
  'claude-plan-approval': ['waiting', 'Would you like to proceed?', true],
  'codex-trust-folder': ['waiting', 'Trust this folder?', true],
  'codex-exec-approval': ['waiting', /^Reason: May I create made-by-codex\.txt/, true],
  'claude-idle': ['idle', /Claude Code|~\/proj/, false],
  'claude-idle-auto': ['idle', /./, false],
  'claude-done': ['idle', /^● The request to example\.com succeeded/, false],
  'claude-working': ['idle', /Bloviating/, false],
  'codex-idle': ['idle', /OpenAI Codex|~\/proj2/, false],
  // idle at the input box; the reply mentions "click Allow" / "Do you want me to…" (was a false "needs you")
  'claude-idle-prose': ['idle', /proceed\.$/, false],
};

for (const [name, [status, line, strong]] of Object.entries(cases)) {
  test(name, () => {
    const text = fx(name);
    assert.equal(classify(text), status, 'status');
    const s = summary(text, status);
    if (line instanceof RegExp) assert.match(s, line, 'summary');
    else assert.equal(s, line, 'summary');
    assert.doesNotMatch(s, FURNITURE, 'summary is TUI furniture');
    assert.equal(strongPrompt(text), strong, 'strong prompt');
  });
}

test('back at a shell prompt is idle even if a question is just above', () => {
  const text = 'Do you want to continue? [Y/n] y\nDone.\nme@box:~/proj$ ';
  assert.equal(classify(text), 'idle');
});

test('a prompt that scrolled up is not waiting', () => {
  const text = ['Do you want to proceed?', ...Array.from({ length: 12 }, (_, i) => `output line ${i}`)].join('\n');
  assert.equal(classify(text), 'idle');
});

test('aider-style yes/no', () => {
  const text = 'aider> add a test\nRun shell command? (Y)es/(N)o [Yes]: ';
  assert.equal(classify(text), 'waiting');
  assert.equal(strongPrompt(text), true);
  assert.equal(summary(text, 'waiting'), 'Run shell command?');
});

test('WAIT_REGEX / SHELL_PROMPT_REGEX overrides', () => {
  const cfg = makeConfig({ waitRegex: 'APPROVE ME', shellRegex: '>>>\\s*$' });
  assert.equal(classify('blah\nplease APPROVE ME', cfg), 'waiting');
  assert.equal(classify('Do you want to proceed?\n❯ 1. Yes', cfg), 'idle');
  assert.equal(classify('APPROVE ME\n>>> ', cfg), 'idle');
});

test('a blinking tool bullet is not activity', () => {
  const on = fx('claude-bash-permission');
  const off = on.replace('● ', '  ');
  assert.notEqual(on, off);
  assert.equal(activity(on), activity(off));
});

test("Claude's own notices (auto-update failed) are not the window's latest line", () => {
  const screen = [
    '● Fixed the login redirect and added a test.',
    '',
    '✗ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai/claude-code',
    '────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────',
    '  ? for shortcuts                 ✗ Auto-update failed · Try claude doctor',
  ].join('\n');
  assert.equal(summary(screen, 'idle'), '● Fixed the login redirect and added a test.');
});

test('dialogKey: same dialog while its cursor, timer or width changes, another for a new question', () => {
  const text = fx('claude-bash-permission');
  const key = dialogKey(text);
  assert.match(key, /ls-la.*Doyouwanttoproceed\?/);
  assert.equal(dialogKey(text.replace('❯ 1. Yes', '  1. Yes').replace('  2. No', '❯ 2. No')), key);
  assert.equal(dialogKey(text.replace('● Listing', '  Listing 12s')), key);
  assert.equal(dialogKey(text.replace('unwanted prompt', 'unwanted\n prompt')), key);
  assert.notEqual(dialogKey(text.replaceAll('ls -la', 'rm -rf x')), key);
  const codex = (s) => `Run it? (${s})\n› 1. Yes\n  2. No\nPress enter to confirm or esc to cancel`;
  assert.equal(dialogKey(codex('9s')), dialogKey(codex('10s')));
});
