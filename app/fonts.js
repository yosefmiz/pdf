/* Font registry: the same font files are used on screen and inside the saved PDF, so what you see is what you get. */
(function () {
  'use strict';
  const RAW = window.PDFEDITOR_FONTS || {};

  const FAMILIES = {
    heebo:  { label: 'היבו (רגיל)',     css: 'PE Heebo',  files: { 400: 'Heebo-Regular', 700: 'Heebo-Bold' } },
    david:  { label: 'דוד (קלאסי)',     css: 'PE David',  files: { 400: 'DavidLibre-Regular', 700: 'DavidLibre-Bold' } },
    amatic: { label: 'כתב יד',          css: 'PE Amatic', files: { 400: 'AmaticSC-Regular', 700: 'AmaticSC-Bold' } },
    vibes:  { label: 'Signature',       css: 'PE Vibes',  files: { 400: 'GreatVibes-Regular' }, hidden: true },
  };

  const cache = new Map();
  function bytes(file) {
    if (!cache.has(file)) {
      const b64 = RAW[file];
      if (!b64) throw new Error('Missing font ' + file);
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      cache.set(file, out);
    }
    return cache.get(file);
  }

  function fileFor(family, bold) {
    const f = FAMILIES[family] || FAMILIES.heebo;
    return f.files[bold ? 700 : 400] || f.files[400];
  }

  function css(family) {
    const f = FAMILIES[family] || FAMILIES.heebo;
    return `"${f.css}", "Segoe UI", Arial, sans-serif`;
  }

  const ready = (async () => {
    const jobs = [];
    for (const f of Object.values(FAMILIES)) {
      for (const [weight, file] of Object.entries(f.files)) {
        try {
          const face = new FontFace(f.css, bytes(file), { weight: String(weight), style: 'normal' });
          document.fonts.add(face);
          jobs.push(face.load().catch(e => console.warn('font', file, e)));
        } catch (e) { console.warn('font', file, e); }
      }
    }
    await Promise.all(jobs);
  })();

  // Ascent/descent (per 1px of font size) exactly as the browser lays the font out.
  const metricCache = new Map();
  function metrics(family, bold) {
    if (!FAMILIES[family]) family = 'heebo';
    const key = family + (bold ? 'b' : '');
    if (!metricCache.has(key)) {
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${bold ? 700 : 400} 100px ${css(family)}`;
      const m = ctx.measureText('אAg');
      let asc = m.fontBoundingBoxAscent, desc = m.fontBoundingBoxDescent;
      if (!(asc > 0)) { asc = 90; desc = 25; }
      metricCache.set(key, { asc: asc / 100, desc: desc / 100 });
    }
    return metricCache.get(key);
  }

  window.PE = window.PE || {};
  window.PE.fonts = { FAMILIES, bytes, fileFor, css, ready, metrics };
})();
