// Web Push straight from the bridge (no relay involvement, no dependency).
//
// The phone makes one VAPID key pair and one push subscription, and hands both to
// every machine over the end-to-end encrypted channel. When an agent needs you,
// the machine encrypts the notification to the phone's push key (RFC 8291,
// aes128gcm) and posts it to the phone's push service (Apple / Google / Mozilla),
// signed with the phone's VAPID key (RFC 8292). The push service only sees
// ciphertext; the relay isn't involved at all.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const hkdfExpand = (prk, info, len) => hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, len); // len <= 32

// RFC 8291 §3.4 + RFC 8188: one record, padding delimiter 0x02.
// `opts.asPrivate` / `opts.salt` are only for the RFC test vector.
export function encrypt(payload, { p256dh, auth }, opts = {}) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const ecdh = crypto.createECDH('prime256v1');
  if (opts.asPrivate) ecdh.setPrivateKey(unb64u(opts.asPrivate));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = opts.salt ? unb64u(opts.salt) : crypto.randomBytes(16);

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const prk = hmac(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}

// RFC 8292: Authorization: vapid t=<ES256 JWT>, k=<public key>
export function vapidHeader(endpoint, jwk, subject) {
  const key = crypto.createPrivateKey({ key: { ...jwk, key_ops: undefined, ext: undefined }, format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]);
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${b64u(pub)}`;
}

// Apple rejects VAPID subjects that aren't https: or mailto:
const subjectFor = (sender) => (/^https:\/\//.test(sender || '') ? new URL(sender).origin : 'mailto:tmux-agent-bridge@users.noreply.github.com');

// Subscriptions are kept in a small JSON file next to the config (mode 600).
export class PushStore {
  constructor(file) {
    this.file = file;
    this.subs = [];
    try { this.subs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.subs, null, 1), { mode: 0o600 });
  }
  add({ sub, vapid, sender, mid }) {
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('bad push subscription');
    if (!vapid?.d || !vapid?.x || !vapid?.y) throw new Error('bad VAPID key');
    const entry = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, vapid: { kty: 'EC', crv: 'P-256', d: vapid.d, x: vapid.x, y: vapid.y }, sender: String(sender || ''), mid: String(mid || '') };
    const same = this.subs.findIndex((s) => s.endpoint === entry.endpoint);
    // one subscription per phone: a phone that resubscribed replaces its old endpoint
    this.subs = this.subs.filter((s, i) => i !== same && s.vapid.x !== entry.vapid.x);
    this.subs.push(entry);
    this.save();
  }
  remove(endpoint) {
    const n = this.subs.length;
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    if (this.subs.length !== n) this.save();
  }
  // payload: { title, body, t } → each phone also gets its own id for this machine (m)
  async sendAll(payload, { ttl = 3600, urgency = 'high' } = {}) {
    const results = await Promise.all(this.subs.map(async (s) => {
      try {
        const body = encrypt(JSON.stringify({ ...payload, m: s.mid }), s.keys);
        const res = await fetch(s.endpoint, {
          method: 'POST',
          headers: {
            Authorization: vapidHeader(s.endpoint, s.vapid, subjectFor(s.sender)),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(ttl),
            Urgency: urgency,
            Topic: crypto.createHash('sha256').update(String(payload.t || '')).digest('base64url').slice(0, 32),
          },
          body,
        });
        // gone / invalid: the phone unsubscribed or reinstalled
        if (res.status === 404 || res.status === 410) this.remove(s.endpoint);
        return { endpoint: s.endpoint, status: res.status, error: res.ok ? undefined : (await res.text()).slice(0, 200) };
      } catch (e) {
        return { endpoint: s.endpoint, status: 0, error: e.message };
      }
    }));
    return results;
  }
}
