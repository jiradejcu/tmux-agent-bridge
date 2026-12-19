import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!globalThis.crypto?.subtle) globalThis.crypto = crypto.webcrypto;
await import('../public/e2e.js');
const { E2E } = globalThis;

test('derive is deterministic and separates room from key', async () => {
  const s = E2E.newSecret();
  const a = await E2E.derive(s), b = await E2E.derive(s), c = await E2E.derive(E2E.newSecret());
  assert.match(a.room, /^[0-9a-f]{32}$/);
  assert.equal(a.room, b.room);
  assert.notEqual(a.room, c.room);
  await assert.rejects(E2E.derive('c2hvcnQ'), /too short/);
});

test('seal/open round trip with a binary body', async () => {
  const { key } = await E2E.derive(E2E.newSecret());
  const body = crypto.randomBytes(5000);
  const ct = await E2E.seal(key, 'a2c', { type: 'frame', w: 390 }, body);
  const { header, body: out } = await E2E.open(key, 'a2c', ct);
  assert.deepEqual(header, { type: 'frame', w: 390 });
  assert.deepEqual(Buffer.from(out), body);
  const plain = await E2E.open(key, 'c2a', await E2E.seal(key, 'c2a', '{"type":"key","key":"y"}'));
  assert.equal(plain.body, null);
  assert.equal(plain.header.key, 'y');
});

test('wrong key, wrong direction and tampering are rejected', async () => {
  const { key } = await E2E.derive(E2E.newSecret());
  const { key: other } = await E2E.derive(E2E.newSecret());
  const ct = await E2E.seal(key, 'c2a', { type: 'send', text: 'rm -rf ~' });
  await assert.rejects(E2E.open(other, 'c2a', ct));
  await assert.rejects(E2E.open(key, 'a2c', ct)); // can't be bounced back the other way
  const bad = new Uint8Array(ct);
  bad[20] ^= 1;
  await assert.rejects(E2E.open(key, 'c2a', bad));
});

test('every message gets a fresh IV', async () => {
  const { key } = await E2E.derive(E2E.newSecret());
  const a = await E2E.seal(key, 'a2c', { x: 1 }), b = await E2E.seal(key, 'a2c', { x: 1 });
  assert.notDeepEqual(a.subarray(0, 12), b.subarray(0, 12));
});

test('base64url round trip', () => {
  const bytes = crypto.randomBytes(33);
  assert.deepEqual(Buffer.from(E2E.b64u.dec(E2E.b64u.enc(bytes))), bytes);
});
