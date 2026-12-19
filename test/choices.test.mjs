// Quick-reply buttons parsed from the prompt at the bottom of real Claude Code / Codex screens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { choices, stripAnsi } from '../status.js';

const fx = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8');
const brief = (text) => choices(text).map((c) => `${c.keys.join('+')}:${c.label}`);

const cases = {
  'claude-bash-permission': ['1:Yes', '2:No'],
  'claude-ask-question': ['1:Python', '2:Go', '3:Rust', '4:Type something else'],
  'claude-plan-approval': ['1:Yes, and use auto mode', '2:Yes, manually approve edits', '3:Tell Claude what to change'],
  'claude-write-permission': ['1:Yes', /^2:Yes, and switch to accept edits/, '3:No'],
  // cursor menu without numbers: arrows to the option, then Enter
  'claude-trust-folder': ['Enter:No, exit', 'Down+Enter:Yes, I trust this folder'],
  // an old, answered "1. Yes / 2. No" further up must not win over the live menu
  'claude-trust-below-old-menu': ['Enter:No, exit', 'Down+Enter:Yes, I trust this folder'],
  'codex-trust-folder': ['1:Trust and continue', '2:Back to Agent Command Center'],
  'codex-exec-approval': ['1:Yes, proceed (y)', /^2:Yes, and don't ask again/, /^3:No, and tell Codex/],
  'claude-idle': [],
  'claude-idle-prose': [],
  'claude-done': [],
  'claude-working': [],
  'codex-idle': [],
};

for (const [name, want] of Object.entries(cases)) {
  test(`choices: ${name}`, () => {
    const got = brief(fx(name));
    assert.equal(got.length, want.length, JSON.stringify(got));
    want.forEach((w, i) => (w instanceof RegExp ? assert.match(got[i], w) : assert.equal(got[i], w)));
  });
}

test('choices: y/n question', () => {
  assert.deepEqual(brief('Downloading…\nOverwrite config.json? (y/n) '), ['y:Yes', 'n:No']);
});

test('stripAnsi removes SGR colors and OSC 8 links', () => {
  assert.equal(stripAnsi('\x1b[1;38;2;215;119;87m●\x1b[0m \x1b]8;;https://x.y\x1b\\link\x1b]8;;\x1b\\ ok'), '● link ok');
});
