import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { encrypt, vapidHeader, PushStore } from '../webpush.js';

// RFC 8291 §5 example
const V = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

// the receiving side of RFC 8291, as a browser would do it
function decrypt(body, uaPrivate, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(uaPrivate, 'base64url'));
  const secret = ecdh.computeSecret(asPublic);
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const exp = (prk, info, n) => hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
  const ikm = exp(hmac(Buffer.from(auth, 'base64url'), secret), Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]), 32);
  const prk = hmac(salt, ikm);
  const d = crypto.createDecipheriv('aes-128-gcm', exp(prk, 'Content-Encoding: aes128gcm\0', 16), exp(prk, 'Content-Encoding: nonce\0', 12));
  d.setAuthTag(ct.subarray(-16));
  const plain = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString();
}

test('RFC 8291 test vector', () => {
  const out = encrypt(V.plaintext, { p256dh: V.uaPublic, auth: V.auth }, { asPrivate: V.asPrivate, salt: V.salt });
  assert.equal(out.toString('base64url'), V.body);
});

test('round trip with fresh keys', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16).toString('base64url');
  const msg = JSON.stringify({ title: 'MumhyUbuntu · agent needs you', body: 'Do you want to proceed?' });
  const out = encrypt(msg, { p256dh: ua.getPublicKey().toString('base64url'), auth });
  assert.equal(decrypt(out, ua.getPrivateKey().toString('base64url'), auth), msg);
});

test('VAPID header is a valid ES256 JWT for the push origin', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const h = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', jwk, 'https://relay.example');
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  const [head, claims, sig] = t.split('.');
  const c = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(c.aud, 'https://fcm.googleapis.com');
  assert.equal(c.sub, 'https://relay.example');
  assert.ok(c.exp > Date.now() / 1000 && c.exp <= Date.now() / 1000 + 24 * 3600);
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.equal(Buffer.from(k, 'base64url').length, 65);
});

test('store keeps one subscription per phone and drops gone endpoints', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-')), 'push.json');
  const s = new PushStore(file);
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const sub = (e) => ({ endpoint: `https://push.example/${e}`, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: 'BTBZMqHH6r4Tts7J_aSIgg' } });
  s.add({ sub: sub('a'), vapid: jwk, sender: 'https://r', mid: 'm1' });
  s.add({ sub: sub('b'), vapid: jwk, sender: 'https://r', mid: 'm1' }); // same phone, new endpoint
  assert.deepEqual(s.subs.map((x) => x.endpoint), ['https://push.example/b']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => s.add({ sub: { endpoint: 'http://insecure', keys: {} }, vapid: jwk }));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('gone', { status: 410 });
  try {
    const r = await s.sendAll({ title: 'x', body: 'y', t: 'agent:0' });
    assert.equal(r[0].status, 410);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(new PushStore(file).subs.length, 0);
});
