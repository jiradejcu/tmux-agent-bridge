import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../transcript.js';

const lines = (...e) => e.map((x) => JSON.stringify(x)).join('\n');
const user = (content, more = {}) => ({ type: 'user', message: { content }, ...more });
const agent = (...content) => ({ type: 'assistant', message: { content } });
const text = (t) => ({ type: 'text', text: t });

test('newest first, only what was typed or answered', () => {
  const out = messages(`half a line"}\n${lines(
    user('first question', { origin: { kind: 'human' } }),
    agent({ type: 'thinking', thinking: 'hmm' }),
    agent({ type: 'tool_use', name: 'Bash', input: {} }),
    user([{ type: 'tool_result', content: 'output' }]),
    agent(text('the answer')),
    user('<task-notification>done</task-notification>'),
    user('a notice', { origin: { kind: 'task-notification' } }),
    user('meta', { isMeta: true }),
    user('summary', { isCompactSummary: true }),
    user('subagent prompt', { isSidechain: true }),
    user([{ type: 'image' }, text('look at <b>this</b>')]),
    { type: 'summary', summary: 'x' },
  )}\n`);
  assert.deepEqual(out, [
    { who: 'you', text: 'look at <b>this</b>' },
    { who: 'agent', text: 'the answer' },
    { who: 'you', text: 'first question' },
  ]);
});

test('stays under a relay frame (1 MB), and says when a message was cut', () => {
  const thai = 'ก'.repeat(200_000);
  const out = messages(lines(agent(text('old')), agent(text(thai)), agent(text(thai))));
  assert.ok(Buffer.byteLength(JSON.stringify(out)) < 700 * 1024);
  assert.equal(out.length, 1);
  assert.equal(out[0].cut, true);
  assert.equal(out[0].text.length, 160_000);
});
