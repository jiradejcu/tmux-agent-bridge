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
  // → [{ url, parts: [[start, end], …], cut }]; parts are offsets in text, one per row;
  // cut: the app shortened it to fit (Claude Code's code blocks and tables end in …).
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
        while (width && row + 1 < rows.length) {
          // continues only if nothing but a border follows and the row is full
          const used = cols(rows[row].slice(0, end));
          if (/[^\s│┃|]/.test(rows[row].slice(end)) || used < width - MARGIN) break;
          const n = NEXT.exec(rows[row + 1]);
          if (!n || /^https?:\/\//i.test(n[2]) || /^(?:[-*+•]|\d+[.)])$/.test(n[2])) break;
          row++;
          end = n[0].length;
          raw += n[2];
          parts.push([at[row] + n[1].length, at[row] + end]);
          taken.set(row, end);
        }
        const url = trim(raw), cut = rows[row][end] === '\u2026';
        for (let extra = raw.length - url.length; extra > 0;) {
          const p = parts.at(-1), len = p[1] - p[0];
          if (extra < len) { p[1] -= extra; break; }
          extra -= len;
          parts.pop();
        }
        if (!/^https?:\/\/[^/?#]/i.test(url)) continue;
        out.push({ url, parts, cut });
      }
    }
    return out;
  }

  // A cut link among the links of its screen → what identifies it on a wider one: its
  // visible start, and which of the links starting like that it is.
  function key(links, link) {
    const same = links.filter((l) => l.url.startsWith(link.url));
    return { url: link.url, i: same.indexOf(link), n: same.length };
  }
  // The whole link for that key, from the links of the wider screen. null when it is still
  // cut, or when several different links could be it: no link is better than a wrong one.
  function full(links, { url, i, n }) {
    const same = links.filter((l) => l.url.startsWith(url));
    if (!same.length || same.some((l) => l.cut)) return null;
    if (new Set(same.map((l) => l.url)).size === 1) return same[0].url;
    return same.length === n ? same[i]?.url ?? null : null;
  }

  globalThis.Links = { find, key, full };
})();
