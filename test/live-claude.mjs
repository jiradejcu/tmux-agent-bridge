// Live check against a real relay, a real bridge and a real Claude Code: the phone
// asks Claude to run a command, sees "needs you" with the question, answers it,
// and sees the agent go back to work.
//
//   RELAY_URL=… RELAY_KEY=… PAIR_SECRET=… TARGET=t:0 node test/live-claude.mjs
//
// Start Claude in TARGET with a rule that forces a prompt, e.g.
//   claude --permission-mode default --settings '{"permissions":{"ask":["Bash"]}}'
import { Phone } from './phone.mjs';

const { RELAY_URL, RELAY_KEY = '', PAIR_SECRET, TARGET = 'agent:0' } = process.env;
const t0 = Date.now();
const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`, ...a);
const statusOf = (m) => m.type === 'overview' && m.targets.find((t) => t.id === TARGET);

const p = await Phone.connect({ relay: RELAY_URL, secret: PAIR_SECRET, key: RELAY_KEY });
const hello = await p.next((m) => m.type === 'hello');
log(`connected to "${hello.name}"`);
await p.send({ type: 'subscribe', target: TARGET });
await p.next((m) => m.type === 'pane' && m.target === TARGET);

const marker = `tab-live-${Date.now()}`;
await p.send({ type: 'send', text: `Use the Bash tool to run exactly: echo ${marker}` });
log('sent the request');
await p.next((m) => statusOf(m)?.status === 'working', 30000);
log('working');
const waiting = await p.next((m) => statusOf(m)?.status === 'waiting', 90000);
const askedAt = Date.now();
log(`needs you: "${statusOf(waiting).last}"`);
// the quiet before "needs you" (PROMPT_MS) after Claude drew the dialog
const pane = await p.next((m) => m.type === 'pane' && m.text.includes('Do you want to proceed?'), 1000).catch(() => null);
if (!pane && !p.msgs.length) log('(dialog text was already delivered before the status)');

await p.send({ type: 'key', key: '1' });
log('answered 1 (Yes)');
await p.next((m) => statusOf(m) && statusOf(m).status !== 'waiting', 30000);
log('no longer waiting');
const done = await p.next((m) => m.type === 'pane' && m.text.split(marker).length > 2 && /done \d/.test(m.text), 90000);
log(`command ran (output contains ${marker}); ${((Date.now() - askedAt) / 1000).toFixed(1)}s after answering`);

// a replayed command must be rejected by the bridge
const ct = await p.send({ type: 'key', key: 'Escape' });
p.sendRaw(ct);
const err = await p.next((m) => m.type === 'error', 10000);
log(`replayed command rejected: "${err.message}"`);
p.close();
process.exit(done ? 0 : 1);
