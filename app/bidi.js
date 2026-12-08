/*
 * Simplified Unicode bidi algorithm.
 * PDF text is stored in visual (left-to-right drawing) order, so Hebrew/English/number mixes
 * must be reordered before they are written into the page. Covers the common cases:
 * Hebrew runs, embedded English, numbers, dates, phone numbers, percentages and bracket mirroring.
 */
(function (global) {
  'use strict';

  const MARK = /\p{M}/u;
  const LETTER = /\p{L}/u;
  const ET_CHARS = '#$%°¢£¤¥€₪‰‱';
  const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«', '‹': '›', '›': '‹' };

  function charClass(ch) {
    const c = ch.codePointAt(0);
    if ((c >= 0x0660 && c <= 0x0669) || (c >= 0x06F0 && c <= 0x06F9)) return 'EN';
    if ((c >= 0x0590 && c <= 0x08FF) || (c >= 0xFB1D && c <= 0xFDFF) || (c >= 0xFE70 && c <= 0xFEFF) || (c >= 0x10800 && c <= 0x10FFF)) return 'R';
    if (c >= 0x30 && c <= 0x39) return 'EN';
    if (ch === '+' || ch === '-' || ch === '−') return 'ES';
    if (ch === '.' || ch === ',' || ch === ':' || ch === '/' || ch === ' ') return 'CS';
    if (ET_CHARS.includes(ch)) return 'ET';
    if (ch === ' ' || ch === '\t' || (c >= 0x2000 && c <= 0x200A) || c === 0x3000) return 'WS';
    if (LETTER.test(ch)) return 'L';
    return 'ON';
  }

  /** 'rtl' | 'ltr' | null — direction of the first strong character. */
  function detectDir(text) {
    for (const ch of text || '') {
      const t = charClass(ch);
      if (t === 'R') return 'rtl';
      if (t === 'L') return 'ltr';
    }
    return null;
  }

  /** Reorders one line (no newlines) from logical to visual order. */
  function toVisual(line, dir) {
    if (!line) return '';
    const e = dir === 'rtl' ? 1 : 0;
    const sos = e ? 'R' : 'L';

    // Group combining marks (niqqud etc.) with their base character.
    const cl = [];
    for (const ch of line) {
      if (MARK.test(ch) && cl.length) cl[cl.length - 1].s += ch;
      else cl.push({ s: ch, t: charClass(ch) });
    }
    if (!cl.some(c => c.t === 'R' || (e && (c.t === 'L' || c.t === 'EN')))) {
      if (!e) return line; // pure LTR content in LTR paragraph
    }
    const orig = cl.map(c => c.t);
    const t = orig.slice();
    const n = t.length;

    // W4: a single separator between two numbers joins them (12.5, 12/05/2026, 050-1234567)
    for (let i = 1; i < n - 1; i++) {
      if ((t[i] === 'ES' || t[i] === 'CS') && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
    }
    // W5: currency / percent signs next to numbers become part of them
    for (let i = 0; i < n; i++) {
      if (t[i] !== 'ET') continue;
      let j = i;
      while (j < n && t[j] === 'ET') j++;
      if ((i > 0 && t[i - 1] === 'EN') || (j < n && t[j] === 'EN')) for (let k = i; k < j; k++) t[k] = 'EN';
      i = j - 1;
    }
    // W6: leftovers are neutral
    for (let i = 0; i < n; i++) if (t[i] === 'ES' || t[i] === 'CS' || t[i] === 'ET') t[i] = 'ON';
    // W7: numbers after Latin text behave like Latin text
    let last = sos;
    for (let i = 0; i < n; i++) {
      if (t[i] === 'L' || t[i] === 'R') last = t[i];
      else if (t[i] === 'EN' && last === 'L') t[i] = 'L';
    }
    // N1/N2: neutrals take the direction of their surroundings, else the paragraph direction
    const strongOf = x => (x === 'EN' ? 'R' : x);
    for (let i = 0; i < n; i++) {
      if (t[i] !== 'WS' && t[i] !== 'ON') continue;
      let j = i;
      while (j < n && (t[j] === 'WS' || t[j] === 'ON')) j++;
      const before = i > 0 ? strongOf(t[i - 1]) : sos;
      const after = j < n ? strongOf(t[j]) : sos;
      const r = before === after ? before : sos;
      for (let k = i; k < j; k++) t[k] = r;
      i = j - 1;
    }
    // Levels
    const lv = t.map(x => {
      if (e === 0) return x === 'L' ? 0 : x === 'R' ? 1 : 2;
      return x === 'R' ? 1 : 2;
    });
    // L1: trailing whitespace goes back to the paragraph level
    for (let i = n - 1; i >= 0 && orig[i] === 'WS'; i--) lv[i] = e;

    // L2: reverse runs from the highest level down to the lowest odd level
    let max = 0, minOdd = 99;
    for (const l of lv) { if (l > max) max = l; if (l % 2 && l < minOdd) minOdd = l; }
    const idx = cl.map((_, i) => i);
    for (let level = max; level >= minOdd && level > 0; level--) {
      for (let i = 0; i < n; i++) {
        if (lv[idx[i]] < level) continue;
        let j = i;
        while (j < n && lv[idx[j]] >= level) j++;
        const seg = idx.slice(i, j).reverse();
        for (let k = i; k < j; k++) idx[k] = seg[k - i];
        i = j - 1;
      }
    }
    // L4: mirror brackets drawn right-to-left
    let out = '';
    for (const i of idx) {
      const c = cl[i];
      if (lv[i] % 2 === 1 && MIRROR[c.s[0]]) out += MIRROR[c.s[0]] + c.s.slice(1);
      else out += c.s;
    }
    return out;
  }

  const api = { toVisual, detectDir, charClass };
  global.PE = global.PE || {};
  global.PE.bidi = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
