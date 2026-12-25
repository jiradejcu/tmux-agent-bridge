import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('../public/links.js');
const { find, key, full } = globalThis.Links;
const urls = (t, w) => find(t, w).map((l) => l.url);
const U = 'https://example.com/a/very/long/path?token=abcdefghijklmnopqrstuvwxyz0123456789&x=(1)#end';
const wrap = (s, n) => s.match(new RegExp(`.{1,${n}}`, 'g'));

test('plain links, without the punctuation around them', () => {
  assert.deepEqual(urls('see https://a.io/x, (https://b.io/y_(z)) or **http://c.io:80/**.', 100),
    ['https://a.io/x', 'https://b.io/y_(z)', 'http://c.io:80/']);
  assert.deepEqual(urls('https:// and nothing', 100), []);
});

test('wrapped by tmux at the edge: joined', () => {
  const text = wrap(`$ curl ${U}`, 40).join('\n');
  const [l] = find(`${text}\nnext`, 40);
  assert.equal(l.url, U);
  assert.equal(l.parts.map(([a, b]) => text.slice(a, b)).join(''), U);
});

test('wrapped by an app: indented, or in a box', () => {
  const [l] = find(`● Open\n${wrap(U, 36).map((r) => `  ${r}`).join('\n')}\n\n  Then go on`, 40);
  assert.equal(l.url, U);
  const box = wrap(U, 36).map((r) => `│ ${r.padEnd(36)} │`).join('\n');
  assert.deepEqual(urls(`${box}\n╰${'─'.repeat(38)}╯`, 40), [U]);
});

test('not joined: a short row, text after it, a blank row, another link or a list item', () => {
  assert.deepEqual(urls('https://a.io/x\nnext', 40), ['https://a.io/x']);
  const full = `https://a.io/${'x'.repeat(27)}`;
  for (const next of ['', '- item', '2. item', 'https://b.io/']) assert.equal(urls(`${full}\n${next}`, 40)[0], full);
  assert.deepEqual(urls(`${full}\nnext`, 0), [full]);
});

test('cut short by the app: the whole link comes from a wider screen', () => {
  const [a, b] = ['https://a.io/docs/one/index.html', 'https://a.io/docs/two/index.html'];
  const narrow = find('│ x │ https://a.io/docs/…\n│ y │ https://a.io/docs/…', 24);
  assert.deepEqual(narrow.map((l) => l.cut), [true, true]);
  const wide = find(`│ x │ ${a} │\n│ y │ ${b} │`, 200);
  assert.deepEqual(wide.map((l) => l.cut), [false, false]);
  assert.deepEqual(narrow.map((l) => full(wide, key(narrow, l))), [a, b]);
  // one candidate shown twice is fine; different ones that can't be told apart are not
  assert.equal(full(find(`${a}\n${a}`, 200), key(narrow, narrow[0])), a);
  assert.equal(full(find(`${a}\n${b}\n${a}`, 200), key(narrow, narrow[0])), null);
  assert.equal(full(narrow, key(narrow, narrow[0])), null);
  assert.equal(full([], key(narrow, narrow[0])), null);
});

test('Thai text before a link: vowels and tone marks take no cell', () => {
  assert.deepEqual(urls('ดูที่นี่ https://a.io/xxxxx\nต่อ', 34), ['https://a.io/xxxxx']);
});
