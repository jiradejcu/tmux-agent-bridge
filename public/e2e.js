// End-to-end encryption shared by the phone app (browser) and the bridge (Node 20+).
// Plain script, no imports/exports: in the browser it's a <script>, in Node it's
// loaded with `await import()` and both just read globalThis.E2E.
//
// pairing secret (32 random bytes, only on the phone and the machine)
//   ├─ HKDF "room" → 128-bit room id   (the relay routes by this; reveals nothing else)
//   └─ HKDF "aes"  → AES-256-GCM key   (the relay never has it)
//
// message = iv(12) | AES-GCM( u32 headerLen | header JSON | optional binary body ),
// with additional data "a2c" (machine→phone) or "c2a" (phone→machine) so a message
// can't be bounced back in the other direction.
(() => {
  const subtle = globalThis.crypto.subtle;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const SALT = enc.encode('tmux-agent-bridge/e2e/v1');

  const b64u = {
    enc(bytes) {
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    dec(str) {
      const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
      return Uint8Array.from(s, (c) => c.charCodeAt(0));
    },
  };
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

  async function derive(secret) {
    const raw = b64u.dec(secret);
    if (raw.length < 16) throw new Error('pairing secret too short');
    const base = await subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey']);
    const room = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('room') }, base, 128);
    const key = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode('aes') },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    return { room: hex(room), key };
  }

  // header: object or JSON string; body: optional Uint8Array (e.g. a JPEG frame)
  async function seal(key, dir, header, body) {
    const h = enc.encode(typeof header === 'string' ? header : JSON.stringify(header));
    const bl = body ? body.byteLength : 0;
    const plain = new Uint8Array(4 + h.length + bl);
    new DataView(plain.buffer).setUint32(0, h.length);
    plain.set(h, 4);
    if (bl) plain.set(body, 4 + h.length);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(dir) }, key, plain));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return out;
  }

  // throws if the message was tampered with or isn't for this key/direction
  async function open(key, dir, data) {
    const u = data instanceof Uint8Array ? data : new Uint8Array(data);
    const plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: u.subarray(0, 12), additionalData: enc.encode(dir) }, key, u.subarray(12)
    ));
    const hl = new DataView(plain.buffer).getUint32(0);
    const header = JSON.parse(dec.decode(plain.subarray(4, 4 + hl)));
    const body = plain.length > 4 + hl ? plain.subarray(4 + hl) : null;
    return { header, body };
  }

  const newSecret = () => b64u.enc(globalThis.crypto.getRandomValues(new Uint8Array(32)));

  globalThis.E2E = { derive, seal, open, newSecret, b64u };
})();
