// Finds http(s) links in a terminal screen, joining the ones wrapped over several rows.
// Used by app.js (tap a link to copy or open it); plain functions, tested in test/links.test.mjs.
(() => {
  // what a URL can contain on a terminal row: no spaces, quotes, brackets or box drawing
  const C = '[^\\s<>"\'`|\\\\^{}\\u2026\\u2190-\\u2BFF\\u3000-\\u303F]';
  const START = new RegExp(`https?://${C}+`, 'gi');
  const NEXT = new RegExp(`^([\\s│┃|]*)(${C}+)`);
  const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/gu;
  // terminal cells a string takes (combining marks, e.g. Thai vowels, take none)
  const cols = (s) => {
    const t = s.replace(/[\p{Mn}\p{Me}\u200B-\u200D\uFE0E\uFE0F]/gu, '');
    return [...t].length + (t.match(WIDE) || []).length;
  };
  // punctuation after a link belongs to the sentence; a closing bracket too, unless opened in the link
  function trim(u) {
    for (;;) {
      const c = u.at(-1);
      const open = c === ')' ? '(' : c === ']' ? '[' : null;
      if (/[.,;:!?*]/.test(c) || (open && u.split(c).length > u.split(open).length)) u = u.slice(0, -1);
      else return u;
    }
  }
  // Apps wrap their own text a few columns short of the pane's edge (margins, borders)
  const MARGIN = 6;

  // text: the screen without escapes, width: the pane's columns (0 = unknown: never join).
  // → [{ url, first, parts: [[start, end], …] }]; parts are offsets in text, one per row.
  // first: the link if it did not continue on the next row, when joining was a guess.
  function find(text, width = 0) {
    const rows = text.split('\n'), at = [];
    let o = 0;
    for (const r of rows) { at.push(o); o += r.length + 1; }
    const out = [];
    const taken = new Map(); // row -> column up to which a link from above already covers it
    for (let i = 0; i < rows.length; i++) {
      for (const m of rows[i].matchAll(START)) {
        if (m.index < (taken.get(i) || 0)) continue;
        let raw = m[0], row = i, end = m.index + raw.length;
        const parts = [[at[i] + m.index, at[i] + end]];
        let guess = false;
        while (width && row + 1 < rows.length) {
          // continues only if nothing but a border follows and the row is full
          const used = cols(rows[row].slice(0, end));
          if (/[^\s│┃|]/.test(rows[row].slice(end)) || used < width - MARGIN) break;
          const n = NEXT.exec(rows[row + 1]);
          if (!n || /^https?:\/\//i.test(n[2]) || /^(?:[-*+•]|\d+[.)])$/.test(n[2])) break;
          // tmux wraps at the very edge and restarts in column 0; anything else is an app's own wrap
          if (used < width || n[1]) guess = true;
          row++;
          end = n[0].length;
          raw += n[2];
          parts.push([at[row] + n[1].length, at[row] + end]);
          taken.set(row, end);
        }
        const url = trim(raw);
        for (let cut = raw.length - url.length; cut > 0;) {
          const p = parts.at(-1), len = p[1] - p[0];
          if (cut < len) { p[1] -= cut; break; }
          cut -= len;
          parts.pop();
        }
        if (!/^https?:\/\/[^/?#]/i.test(url)) continue;
        const first = trim(m[0]);
        out.push({ url, first: guess && first !== url ? first : null, parts });
      }
    }
    return out;
  }

  globalThis.Links = { find };
})();
