/* PDF editor – main application. */
(function () {
  'use strict';
  const { ui, bidi, fonts, geom } = PE;
  const { h, icon, toast, busy } = ui;
  const { dispSize, totalRot, viewSize, naturalSize, smoothCommands, inkWidth } = geom;
  const LH = PE.LINE_HEIGHT;
  const PX_PER_PT = 96 / 72;
  const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
  const THUMB_W = 116;
  const A4 = [0, 0, 595.28, 841.89];
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const $ = s => document.querySelector(s);

  const els = {
    viewer: $('#viewer'), pages: $('#pages'), thumbs: $('#thumbs'), props: $('#props'), hint: $('#hint'),
    docName: $('#docName'), pageCount: $('#pageCount'), zoomVal: $('#zoomVal'), toolbar: $('#toolbar'),
    fileInput: $('#fileInput'), imageInput: $('#imageInput'), dropOverlay: $('#dropOverlay'), dropCard: $('#dropCard'),
  };

  const COLORS = {
    text: ['#111111', '#1c3faa', '#c92a2a', '#2b8a3e'],
    highlight: ['#ffec3d', '#b2f2bb', '#ffc9de', '#a5d8ff'],
    whiteout: ['#ffffff', '#000000'],
  };
  const DEFAULTS = {
    text: { font: 'heebo', size: 14, bold: false, color: '#111111' },
    draw: { color: '#1c3faa', width: 2 },
    highlight: { color: '#ffec3d' },
    whiteout: { color: '#ffffff', secure: false },
    mark: { color: '#111111' },
  };
  try {
    const d = JSON.parse(localStorage.getItem('pe.defaults'));
    if (d) for (const k in DEFAULTS) Object.assign(DEFAULTS[k], d[k]);
    if (!fonts.FAMILIES[DEFAULTS.text.font]) DEFAULTS.text.font = 'heebo';
  } catch { /* ignore */ }
  const saveDefaults = () => { try { localStorage.setItem('pe.defaults', JSON.stringify(DEFAULTS)); } catch { /* ignore */ } };

  const HINTS = {
    text: 'לחצו במקום שבו תרצו להוסיף טקסט',
    draw: 'ציירו בעזרת העכבר על גבי המסמך',
    highlight: 'גררו על האזור שתרצו להדגיש',
    whiteout: 'גררו מלבן על התוכן שתרצו להסתיר',
    check: 'לחצו על המסמך כדי להוסיף סימן ✓',
    cross: 'לחצו על המסמך כדי להוסיף סימן ✗',
    date: 'לחצו על המסמך כדי להוסיף את תאריך היום',
  };

  /* ================= state ================= */

  const S = {
    sources: new Map(),  // id -> { id, name, bytes, pdf }
    pages: [],           // { id, srcId, index, baseRot, rot, view }
    objects: [],         // annotations drawn on top of pages
    assets: new Map(),   // images: id -> { id, type, bytes, url, w, h }
    zoom: 1, tool: 'select', selected: null, editingId: null, edit: null,
    pending: null, docName: '', dirty: false, current: null,
    undo: [], redo: [], lastTag: null, lastTagAt: 0, clipboard: null,
  };
  let seq = 0;
  const uid = p => p + (++seq).toString(36) + Math.random().toString(36).slice(2, 6);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const scale = () => S.zoom * PX_PER_PT;
  const hasDoc = () => S.pages.length > 0;
  const pageById = id => S.pages.find(p => p.id === id);
  const objById = id => (id ? S.objects.find(o => o.id === id) : null);
  const currentPage = () => pageById(S.current) || S.pages[0];

  /* ================= history ================= */

  function snapshot() { return { pages: S.pages.map(p => ({ ...p })), objects: S.objects.map(o => ({ ...o })) }; }
  function pushUndo(snap) {
    S.undo.push(snap || snapshot());
    if (S.undo.length > 200) S.undo.shift();
    S.redo = []; S.lastTag = null;
    markDirty();
  }
  function pushUndoTagged(tag) {
    const now = Date.now();
    if (S.lastTag === tag && now - S.lastTagAt < 1200) { S.lastTagAt = now; markDirty(); return; }
    pushUndo(); S.lastTag = tag; S.lastTagAt = now;
  }
  function restore(snap) {
    S.pages = snap.pages.map(p => ({ ...p }));
    S.objects = snap.objects.map(o => ({ ...o }));
    if (!objById(S.selected)) S.selected = null;
    if (!pageById(S.current)) S.current = S.pages[0] && S.pages[0].id;
    renderAll();
  }
  function undo() {
    finishEdit();
    if (!S.undo.length) return;
    S.redo.push(snapshot()); restore(S.undo.pop()); S.lastTag = null; markDirty();
  }
  function redo() {
    finishEdit();
    if (!S.redo.length) return;
    S.undo.push(snapshot()); restore(S.redo.pop()); S.lastTag = null; markDirty();
  }
  function markDirty() { S.dirty = true; updateChrome(); }

  /* ================= loading ================= */

  const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const isImage = f => /^image\//.test(f.type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name);

  function loadImg(blob) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); res(img); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('לא ניתן לקרוא את התמונה')); };
      img.src = url;
    });
  }

  /** Normalizes any image to PNG/JPEG bytes (applies EXIF orientation, limits size). */
  async function normalizeImage(blob, maxSide) {
    const img = await loadImg(blob);
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * k));
    c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const ctx = c.getContext('2d');
    const jpg = blob.type === 'image/jpeg' || /\.jpe?g$/i.test(blob.name || '');
    if (jpg) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const out = await new Promise(res => c.toBlob(res, jpg ? 'image/jpeg' : 'image/png', 0.92));
    return { blob: out, bytes: new Uint8Array(await out.arrayBuffer()), type: jpg ? 'jpg' : 'png', w: c.width, h: c.height, natW: img.naturalWidth, natH: img.naturalHeight };
  }

  async function assetFromBlob(blob) {
    const n = await normalizeImage(blob, 2600);
    const a = { id: uid('a'), type: n.type, bytes: n.bytes, url: URL.createObjectURL(n.blob), w: n.w, h: n.h };
    S.assets.set(a.id, a);
    return a;
  }

  async function imageToPdfBytes(file) {
    const n = await normalizeImage(file, 3000);
    const doc = await PDFLib.PDFDocument.create();
    const im = n.type === 'jpg' ? await doc.embedJpg(n.bytes) : await doc.embedPng(n.bytes);
    const k = Math.min(842 / Math.max(n.natW, n.natH), 0.75);
    const w = n.natW * k, hh = n.natH * k;
    doc.addPage([w, hh]).drawImage(im, { x: 0, y: 0, width: w, height: hh });
    return doc.save();
  }

  async function loadPdf(bytes, name) {
    const task = pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false });
    let cancelled = false, isProtected = false;
    task.onPassword = async (update, reason) => {
      isProtected = true;
      busy(false);
      const wrong = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
      const pw = await ui.prompt(wrong ? 'סיסמה שגויה' : 'המסמך מוגן בסיסמה',
        `${wrong ? 'הסיסמה לא נכונה. ' : ''}הזינו את הסיסמה לפתיחת "${name}"`, { type: 'password', okLabel: 'פתיחה' });
      busy(true, 'פותח את המסמך...');
      if (pw == null) { cancelled = true; task.destroy(); } else update(pw);
    };
    let pdf;
    try { pdf = await task.promise; } catch (e) { if (cancelled) return null; throw e; }
    const src = { id: uid('s'), name, bytes, pdf, isProtected };
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const pg = await pdf.getPage(i);
      pages.push({ id: uid('p'), srcId: src.id, index: i - 1, baseRot: pg.rotate || 0, rot: 0, view: pg.view.slice() });
    }
    return { src, pages };
  }

  async function openFiles(fileList, mode) {
    const files = [...fileList].filter(f => isPdf(f) || isImage(f));
    if (!files.length) { toast('אפשר לפתוח רק קבצי PDF או תמונות', 'error'); return; }
    if (mode === 'replace' && hasDoc() && S.dirty &&
      !(await ui.confirm('לפתוח מסמך אחר?', 'השינויים במסמך הנוכחי לא נשמרו ויאבדו.', 'פתח בכל זאת', true))) return;
    busy(true, 'פותח את המסמך...');
    try {
      const loaded = [];
      for (const f of files) {
        try {
          const bytes = isPdf(f) ? new Uint8Array(await f.arrayBuffer()) : await imageToPdfBytes(f);
          const r = await loadPdf(bytes, f.name);
          if (r) loaded.push(r);
        } catch (e) {
          console.error(e);
          toast(`לא ניתן לפתוח את "${f.name}": ${e.name === 'InvalidPDFException' ? 'הקובץ פגום או שאינו PDF' : (e.message || e)}`, 'error');
        }
      }
      if (!loaded.length) return;
      if (mode === 'replace') {
        resetDoc();
        S.docName = files[0].name;
      } else pushUndo();
      const firstNew = loaded[0].pages[0];
      for (const r of loaded) { S.sources.set(r.src.id, r.src); S.pages.push(...r.pages); }
      if (mode === 'replace') {
        S.current = S.pages[0].id;
        S.dirty = false;
        document.body.classList.add('has-doc');
        S.zoom = Math.min(fitZoom(), 1.25);
        renderAll();
        els.viewer.scrollTop = 0;
        if (loaded.length > 1) toast(`${loaded.length} קבצים מוזגו למסמך אחד`);
      } else {
        renderAll();
        const n = loaded.reduce((a, r) => a + r.pages.length, 0);
        toast(n === 1 ? 'נוסף עמוד אחד' : `נוספו ${n} עמודים`, 'ok');
        scrollToPage(firstNew.id);
      }
    } finally { busy(false); }
  }

  function resetDoc() {
    finishEdit(); endPlacement();
    for (const src of S.sources.values()) { try { src.pdf.destroy(); } catch { /* ignore */ } }
    for (const a of S.assets.values()) URL.revokeObjectURL(a.url);
    S.sources.clear(); S.assets.clear();
    S.pages = []; S.objects = []; S.undo = []; S.redo = [];
    S.selected = null; S.current = null; S.dirty = false; S.docName = '';
    for (const pv of views.values()) { pageIO.unobserve(pv.el); pv.el.remove(); }
    views.clear();
    for (const tv of thumbViews.values()) { thumbIO.unobserve(tv.el); tv.el.remove(); }
    thumbViews.clear();
  }

  function newBlankDoc() {
    resetDoc();
    S.docName = 'מסמך חדש.pdf';
    S.pages.push({ id: uid('p'), srcId: null, index: -1, baseRot: 0, rot: 0, view: A4.slice() });
    S.current = S.pages[0].id;
    document.body.classList.add('has-doc');
    S.zoom = Math.min(fitZoom(), 1.25);
    renderAll();
  }

  async function closeDoc() {
    if (S.dirty && !(await ui.confirm('לסגור את המסמך?', 'השינויים שלא נשמרו יאבדו.', 'סגור בלי לשמור', true))) return;
    resetDoc();
    setTool('select');
    renderAll();
  }

  /* ================= rendering: pages ================= */

  const views = new Map();       // pageId -> page view
  const thumbViews = new Map();  // pageId -> thumb view

  const pageIO = new IntersectionObserver(entries => {
    for (const en of entries) {
      const pv = views.get(en.target.dataset.id);
      if (!pv) continue;
      pv.visible = en.isIntersecting;
      if (pv.visible) requestMainRender(pv.id);
      else if (pv.key) { pv.canvas.width = pv.canvas.height = 0; pv.key = null; }
    }
  }, { root: els.viewer, rootMargin: '1000px 0px' });

  const thumbIO = new IntersectionObserver(entries => {
    for (const en of entries) {
      const tv = thumbViews.get(en.target.dataset.id);
      if (!tv) continue;
      tv.visible = en.isIntersecting;
      if (tv.visible) requestThumbRender(tv.id);
    }
  }, { root: els.thumbs, rootMargin: '400px 0px' });

  const Q = { main: [], thumb: [], keys: new Set(), running: false };
  function enqueue(kind, key, fn) {
    if (Q.keys.has(key)) return;
    Q.keys.add(key); Q[kind].push({ key, fn }); pump();
  }
  async function pump() {
    if (Q.running) return;
    Q.running = true;
    try {
      while (Q.main.length || Q.thumb.length) {
        const job = Q.main.length ? Q.main.shift() : Q.thumb.shift();
        Q.keys.delete(job.key);
        try { await job.fn(); } catch (e) { console.warn('render', e); }
      }
    } finally { Q.running = false; }
  }

  const mainKey = p => `${S.zoom}|${totalRot(p)}|${window.devicePixelRatio || 1}`;
  const thumbKey = p => `${totalRot(p)}`;
  function requestMainRender(id) { enqueue('main', 'm' + id, () => renderMain(id)); }
  function requestThumbRender(id) { enqueue('thumb', 't' + id, () => renderThumb(id)); }

  async function paintPage(p, canvas, s) {
    const [w, hh] = dispSize(p);
    canvas.width = Math.max(1, Math.round(w * s));
    canvas.height = Math.max(1, Math.round(hh * s));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!p.srcId) return;
    const pg = await S.sources.get(p.srcId).pdf.getPage(p.index + 1);
    const vp = pg.getViewport({ scale: s, rotation: totalRot(p) });
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
  }

  async function renderMain(id) {
    const p = pageById(id), pv = views.get(id);
    if (!p || !pv || !pv.visible) return;
    const key = mainKey(p);
    if (pv.key === key) return;
    const [w, hh] = dispSize(p);
    let s = scale() * (window.devicePixelRatio || 1);
    const MAX_PX = 16e6;
    if (w * hh * s * s > MAX_PX) s = Math.sqrt(MAX_PX / (w * hh));
    const c = h('canvas', { class: 'page-canvas' });
    await paintPage(p, c, s);
    const now = pageById(id);
    if (!now || views.get(id) !== pv || mainKey(now) !== key || !pv.visible) return;
    pv.canvas.replaceWith(c); pv.canvas = c; pv.key = key;
  }

  async function renderThumb(id) {
    const p = pageById(id), tv = thumbViews.get(id);
    if (!p || !tv || !tv.visible) return;
    const key = thumbKey(p);
    if (tv.key === key) return;
    const [w] = dispSize(p);
    const c = document.createElement('canvas');
    await paintPage(p, c, THUMB_W / w * (window.devicePixelRatio || 1));
    const now = pageById(id);
    if (!now || thumbViews.get(id) !== tv || thumbKey(now) !== key) return;
    c.style.width = '100%'; c.style.height = '100%';
    tv.canvas.replaceWith(c); tv.canvas = c; tv.key = key;
  }

  let renderTimer = 0;
  function scheduleVisibleRender(delay) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      for (const pv of views.values()) if (pv.visible) requestMainRender(pv.id);
    }, delay || 0);
  }

  function createPageView(p) {
    const el = h('div', { class: 'page', 'data-id': p.id });
    const canvas = h('canvas', { class: 'page-canvas' });
    const objLayer = h('div', { class: 'objs' });
    const overlay = h('div', { class: 'overlay' }, objLayer);
    const label = h('div', { class: 'page-label' });
    el.append(canvas, overlay, label);
    const pv = { id: p.id, el, canvas, overlay, objLayer, label, key: null, visible: false, objEls: new Map() };
    pageIO.observe(el);
    return pv;
  }

  function layoutPages(renderDelay) {
    const s = scale();
    const seen = new Set();
    S.pages.forEach((p, i) => {
      let pv = views.get(p.id);
      if (!pv) { pv = createPageView(p); views.set(p.id, pv); }
      seen.add(p.id);
      const [w, hh] = dispSize(p);
      pv.el.style.width = w * s + 'px';
      pv.el.style.height = hh * s + 'px';
      pv.label.textContent = `${i + 1} / ${S.pages.length}`;
      const at = els.pages.children[i];
      if (at !== pv.el) els.pages.insertBefore(pv.el, at || null);
    });
    for (const [id, pv] of views) {
      if (!seen.has(id)) { pageIO.unobserve(pv.el); pv.el.remove(); views.delete(id); }
    }
    for (const p of S.pages) syncPageObjects(p.id);
    scheduleVisibleRender(renderDelay);
  }

  /* ================= rendering: thumbnails ================= */

  let dragPageId = null;

  function createThumb(p) {
    const canvas = document.createElement('canvas');
    const frame = h('div', { class: 'thumb-frame' }, canvas);
    const num = h('div', { class: 'thumb-num' });
    const act = (ic, title, fn, cls) => {
      const b = h('button', { class: 'icon-btn sm ' + (cls || ''), title, type: 'button' }, icon(ic));
      b.addEventListener('click', e => { e.stopPropagation(); fn(); });
      return b;
    };
    const actions = h('div', { class: 'thumb-actions' },
      act('rot-ccw', 'סובב שמאלה', () => rotatePage(p.id, -90)),
      act('rot-cw', 'סובב ימינה', () => rotatePage(p.id, 90)),
      act('trash', 'מחק עמוד', () => deletePage(p.id), 'danger'));
    const el = h('div', { class: 'thumb', draggable: 'true', 'data-id': p.id, title: 'לחצו למעבר לעמוד · גררו לשינוי הסדר' }, frame, actions, num);
    el.addEventListener('click', () => { setCurrent(p.id); scrollToPage(p.id); });
    el.addEventListener('dragstart', e => {
      dragPageId = p.id;
      e.dataTransfer.setData('text/x-pe-page', p.id);
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => {
      dragPageId = null;
      el.classList.remove('dragging');
      clearDropMarks();
    });
    const tv = { id: p.id, el, frame, canvas, num, key: null, visible: false };
    thumbIO.observe(el);
    return tv;
  }

  function renderThumbs() {
    const seen = new Set();
    S.pages.forEach((p, i) => {
      let tv = thumbViews.get(p.id);
      if (!tv) { tv = createThumb(p); thumbViews.set(p.id, tv); }
      seen.add(p.id);
      tv.num.textContent = i + 1;
      const [w, hh] = dispSize(p);
      tv.frame.style.width = THUMB_W + 'px';
      tv.frame.style.height = Math.round(THUMB_W * hh / w) + 'px';
      tv.el.classList.toggle('current', p.id === S.current);
      const at = els.thumbs.children[i];
      if (at !== tv.el) els.thumbs.insertBefore(tv.el, at || null);
      if (tv.visible && tv.key !== thumbKey(p)) requestThumbRender(p.id);
    });
    for (const [id, tv] of thumbViews) {
      if (!seen.has(id)) { thumbIO.unobserve(tv.el); tv.el.remove(); thumbViews.delete(id); }
    }
  }

  function clearDropMarks() {
    els.thumbs.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
  }
  function thumbDropTarget(e) {
    const t = e.target.closest('.thumb');
    if (!t) return null;
    const r = t.getBoundingClientRect();
    return { id: t.dataset.id, el: t, after: e.clientY > r.top + r.height / 2 };
  }
  els.thumbs.addEventListener('dragover', e => {
    if (!dragPageId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    const t = thumbDropTarget(e);
    if (t && t.id !== dragPageId) t.el.classList.add(t.after ? 'drop-after' : 'drop-before');
  });
  els.thumbs.addEventListener('drop', e => {
    if (!dragPageId) return;
    e.preventDefault();
    const t = thumbDropTarget(e);
    clearDropMarks();
    if (!t || t.id === dragPageId) return;
    const from = S.pages.findIndex(p => p.id === dragPageId);
    let to = S.pages.findIndex(p => p.id === t.id) + (t.after ? 1 : 0);
    if (from < to) to--;
    if (from === to) return;
    pushUndo();
    const [p] = S.pages.splice(from, 1);
    S.pages.splice(to, 0, p);
    renderAll();
  });

  /* ================= rendering: objects ================= */

  function syncPageObjects(pageId) {
    const pv = views.get(pageId);
    if (!pv) return;
    const list = S.objects.filter(o => o.pageId === pageId);
    const keep = new Set(list.map(o => o.id));
    for (const [id, el] of pv.objEls) if (!keep.has(id)) { el.remove(); pv.objEls.delete(id); }
    list.forEach((o, i) => {
      let el = pv.objEls.get(o.id);
      if (!el) { el = createObjEl(o); pv.objEls.set(o.id, el); }
      const at = pv.objLayer.children[i];
      if (at !== el) pv.objLayer.insertBefore(el, at || null);
      updateObjEl(o, el);
    });
  }

  function objEl(id) {
    const o = objById(id);
    const pv = o && views.get(o.pageId);
    return pv ? pv.objEls.get(id) : null;
  }
  function refreshObj(id) { const o = objById(id), el = objEl(id); if (o && el) updateObjEl(o, el); }

  function createObjEl(o) {
    const el = h('div', { class: `obj t-${o.type}`, 'data-id': o.id });
    const inner = h('div', { class: 'inner' });
    el.append(inner);
    if (o.type === 'text') { inner.classList.add('obj-text'); inner.dataset.ph = 'הקלידו כאן'; inner.spellcheck = false; }
    else if (o.type === 'image' || o.type === 'sign') {
      const a = S.assets.get(o.assetId);
      inner.append(h('img', { src: a ? a.url : '', alt: '', draggable: 'false' }));
    } else if (o.type === 'ink') {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('preserveAspectRatio', 'none');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.append(path);
      inner.append(svg);
    }
    return el;
  }

  function inkPathD(o, nw, nh, sx, sy) {
    let d = '';
    for (const stroke of o.strokes) {
      if (!stroke.length) continue;
      const pts = stroke.map(([x, y]) => [x * nw * sx, y * nh * sy]);
      for (const c of smoothCommands(pts, o.sharp)) {
        if (c.t === 'M') d += `M${c.p[0].toFixed(2)} ${c.p[1].toFixed(2)}`;
        else if (c.t === 'L') d += `L${c.p[0].toFixed(2)} ${c.p[1].toFixed(2)}`;
        else d += `Q${c.c[0].toFixed(2)} ${c.c[1].toFixed(2)} ${c.p[0].toFixed(2)} ${c.p[1].toFixed(2)}`;
      }
    }
    return d;
  }

  /** Reads the text box size from the DOM into the model; keeps the start edge (right edge for Hebrew) in place. */
  function relayoutText(o, inner, mode) {
    if (!inner.isConnected || inner.offsetParent === null) return;
    const s = scale();
    const start = o.dir === 'rtl' ? o.x + o.w : o.x;
    const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
    const nw = inner.offsetWidth / s, nh = inner.offsetHeight / s;
    if ((o.rot || 0) % 180) { o.w = nh; o.h = nw; } else { o.w = nw; o.h = nh; }
    if (mode === 'none') return;
    if (!o.rot) o.x = o.dir === 'rtl' ? start - o.w : start;
    else { o.x = cx - o.w / 2; o.y = cy - o.h / 2; }
  }

  function positionObjEl(o, el) {
    const s = scale();
    el.style.left = o.x * s + 'px';
    el.style.top = o.y * s + 'px';
    el.style.width = o.w * s + 'px';
    el.style.height = o.h * s + 'px';
    const inner = el.firstChild;
    const [nw, nh] = naturalSize(o);
    if (o.type !== 'text') { inner.style.width = nw * s + 'px'; inner.style.height = nh * s + 'px'; }
    inner.style.left = (o.w - nw) / 2 * s + 'px';
    inner.style.top = (o.h - nh) / 2 * s + 'px';
    inner.style.transform = o.rot ? `rotate(${o.rot}deg)` : '';
    const bar = el.querySelector(':scope > .obj-del');
    if (bar) bar.classList.toggle('below', o.y * s < 40);
  }

  function updateObjEl(o, el) {
    const s = scale();
    const inner = el.firstChild;
    el.classList.toggle('selected', S.selected === o.id);
    el.classList.toggle('editing', S.editingId === o.id);
    if (o.type === 'text') {
      inner.style.fontFamily = fonts.css(o.font);
      inner.style.fontWeight = o.bold ? '700' : '400';
      inner.style.fontSize = o.size * s + 'px';
      inner.style.color = o.color;
      inner.style.lineHeight = String(LH);
      inner.dir = o.dir;
      if (S.editingId !== o.id && inner.textContent !== o.text) inner.textContent = o.text;
      relayoutText(o, inner);
    } else if (o.type === 'whiteout' || o.type === 'highlight') {
      inner.style.background = o.color;
    } else if (o.type === 'ink') {
      const [nw, nh] = naturalSize(o);
      const svg = inner.firstChild, path = svg.firstChild;
      svg.setAttribute('viewBox', `0 0 ${Math.max(nw, 0.01)} ${Math.max(nh, 0.01)}`);
      path.setAttribute('d', inkPathD(o, nw, nh, 1, 1));
      path.setAttribute('stroke', o.color);
      path.setAttribute('stroke-width', inkWidth(o));
    } else if (o.type === 'image' || o.type === 'sign') {
      inner.style.opacity = o.opacity == null ? 1 : o.opacity;
    }
    decorate(el, o);
    positionObjEl(o, el);
  }

  function miniBtn(ic, title, fn) {
    const b = h('button', { title, type: 'button' }, icon(ic));
    b.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); });
    b.addEventListener('click', e => { e.stopPropagation(); fn(); });
    return b;
  }

  function decorate(el, o) {
    const want = S.selected === o.id && S.editingId !== o.id && !S.pending;
    const has = el.querySelector(':scope > .obj-del');
    if (!want) {
      if (has) el.querySelectorAll(':scope > .handle, :scope > .obj-del').forEach(x => x.remove());
      return;
    }
    if (has) return;
    for (const k of ['nw', 'ne', 'sw', 'se']) el.append(h('div', { class: 'handle', 'data-h': k }));
    const bar = h('div', { class: 'obj-del' });
    if (o.type === 'text') bar.append(miniBtn('text', 'עריכת הטקסט', () => { const x = objById(o.id); if (x) startEdit(x); }));
    bar.append(miniBtn('dup', 'שכפול (Ctrl+D)', duplicateSelected), miniBtn('trash', 'מחיקה (Delete)', deleteSelected));
    el.append(bar);
  }

  function select(id) {
    if (S.selected === id) return;
    const prev = S.selected;
    S.selected = id;
    if (prev) refreshObj(prev);
    if (id) refreshObj(id);
    renderProps();
  }

  /* ================= text editing ================= */

  function readText(inner) {
    return inner.innerText.replace(/\r/g, '').replace(/ /g, ' ');
  }

  function startEdit(o, before, isNew) {
    if (S.editingId === o.id) return;
    finishEdit();
    const el = objEl(o.id);
    if (!el) return;
    const inner = el.firstChild;
    S.selected = o.id;
    S.editingId = o.id;
    S.edit = { id: o.id, before: before || snapshot(), startText: o.text, isNew: !!isNew, changed: false };
    try { inner.contentEditable = 'plaintext-only'; } catch { /* old browser */ }
    if (inner.contentEditable !== 'plaintext-only') inner.contentEditable = 'true';
    updateObjEl(o, el);
    inner.focus({ preventScroll: true });
    const r = document.createRange();
    r.selectNodeContents(inner); r.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);

    const onInput = () => {
      const obj = objById(o.id); if (!obj) return;
      obj.text = readText(inner);
      const d = bidi.detectDir(obj.text);
      if (d && d !== obj.dir) {
        // keep the point where the user started typing as the text's start edge
        const start = obj.dir === 'rtl' ? obj.x + obj.w : obj.x;
        obj.dir = d; inner.dir = d;
        relayoutText(obj, inner, 'none');
        obj.x = d === 'rtl' ? start - obj.w : start;
      } else relayoutText(obj, inner);
      positionObjEl(obj, el);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(); }
      e.stopPropagation();
    };
    const onPaste = e => {
      e.preventDefault();
      const t = (e.clipboardData.getData('text/plain') || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
      document.execCommand('insertText', false, t);
    };
    const onBlur = e => {
      if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('#toolbar')) return;
      setTimeout(() => { if (S.editingId === o.id && document.activeElement !== inner) finishEdit(); }, 0);
    };
    inner.addEventListener('input', onInput);
    inner.addEventListener('keydown', onKey);
    inner.addEventListener('paste', onPaste);
    inner.addEventListener('blur', onBlur);
    S.edit.cleanup = () => {
      inner.removeEventListener('input', onInput);
      inner.removeEventListener('keydown', onKey);
      inner.removeEventListener('paste', onPaste);
      inner.removeEventListener('blur', onBlur);
    };
    renderProps();
  }

  function finishEdit() {
    const c = S.edit;
    if (!c) return;
    S.edit = null; S.editingId = null;
    c.cleanup();
    const o = objById(c.id);
    const el = objEl(c.id);
    if (el) { el.firstChild.contentEditable = 'false'; }
    if (o) {
      if (el) o.text = readText(el.firstChild);
      o.text = o.text.replace(/\n+$/, '');
      if (!o.text.trim()) {
        S.objects = S.objects.filter(x => x.id !== o.id);
        if (S.selected === o.id) S.selected = null;
        if (!c.isNew) pushUndo(c.before);
        syncPageObjects(o.pageId);
      } else {
        if (c.isNew || c.changed || o.text !== c.startText) pushUndo(c.before);
        if (el) updateObjEl(o, el);
      }
    }
    window.getSelection().removeAllRanges();
    renderProps();
  }

  /* ================= object creation ================= */

  function createText(page, pt, text, edit) {
    const d = DEFAULTS.text;
    const before = snapshot();
    const [pw, ph] = dispSize(page);
    const o = {
      id: uid('o'), pageId: page.id, type: 'text', text: text || '', font: d.font, size: d.size, bold: d.bold, color: d.color,
      dir: bidi.detectDir(text) || 'rtl', rot: 0, x: pt.x, y: clamp(pt.y - d.size * LH / 2, 0, Math.max(0, ph - d.size * LH)), w: 0, h: d.size * LH,
    };
    S.objects.push(o);
    syncPageObjects(page.id);
    // keep inside the page horizontally
    if (o.x < 0) o.x = 0;
    if (o.x + o.w > pw) o.x = Math.max(0, pw - o.w);
    refreshObj(o.id);
    if (edit) { select(o.id); startEdit(o, before, true); }
    else { pushUndo(before); select(o.id); }
    return o;
  }

  function addObject(o, before) {
    S.objects.push(o);
    pushUndo(before);
    syncPageObjects(o.pageId);
    select(o.id);
  }

  function placeMark(page, pt, kind) {
    const size = 16;
    const [pw, ph] = dispSize(page);
    const strokes = kind === 'check'
      ? [[[0.1, 0.55], [0.4, 0.86], [0.92, 0.14]]]
      : [[[0.14, 0.14], [0.86, 0.86]], [[0.86, 0.14], [0.14, 0.86]]];
    const before = snapshot();
    addObject({
      id: uid('o'), pageId: page.id, type: 'ink', kind, sharp: true, relWidth: 0.13, color: DEFAULTS.mark.color, strokes,
      x: clamp(pt.x - size / 2, 0, pw - size), y: clamp(pt.y - size / 2, 0, ph - size), w: size, h: size, rot: 0,
    }, before);
  }

  function todayString() {
    const d = new Date();
    const p2 = n => String(n).padStart(2, '0');
    return `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  /* --- freehand drawing --- */
  function startInk(e, page, pv, pt) {
    const d = DEFAULTS.draw;
    const s = scale();
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'draft-svg');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', 'none'); path.setAttribute('stroke', d.color);
    path.setAttribute('stroke-width', d.width * s);
    path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    pv.overlay.append(svg);
    const pts = [[pt.x, pt.y]];
    const draw = () => {
      path.setAttribute('d', pts.length === 1
        ? `M${pts[0][0] * s} ${pts[0][1] * s}l0.01 0`
        : smoothCommands(pts.map(p => [p[0] * s, p[1] * s])).map(c => c.t === 'Q' ? `Q${c.c[0]} ${c.c[1]} ${c.p[0]} ${c.p[1]}` : `${c.t}${c.p[0]} ${c.p[1]}`).join(''));
    };
    draw();
    const move = ev => {
      const evs = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
      for (const x of (evs.length ? evs : [ev])) {
        const p = pagePoint(x, pv), last = pts[pts.length - 1];
        if (Math.hypot(p.x - last[0], p.y - last[1]) * s >= 1.5) pts.push([p.x, p.y]);
      }
      draw();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      svg.remove();
      const pad = d.width / 2 + 1;
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const x0 = Math.min(...xs) - pad, y0 = Math.min(...ys) - pad;
      const w = Math.max(...xs) - Math.min(...xs) + 2 * pad, hh = Math.max(...ys) - Math.min(...ys) + 2 * pad;
      const before = snapshot();
      S.objects.push({
        id: uid('o'), pageId: page.id, type: 'ink', color: d.color, width: d.width, rot: 0,
        x: x0, y: y0, w, h: hh, strokes: [pts.map(p => [(p[0] - x0) / w, (p[1] - y0) / hh])],
      });
      pushUndo(before);
      syncPageObjects(page.id);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  /* --- highlight / whiteout rectangles --- */
  function startRect(e, page, pv, pt, type) {
    const s = scale();
    const [pw, ph] = dispSize(page);
    const color = DEFAULTS[type].color;
    const draft = h('div', { class: 'draft-rect' });
    draft.style.background = color;
    draft.style.opacity = type === 'highlight' ? '.6' : '1';
    pv.overlay.append(draft);
    let box = { x: pt.x, y: pt.y, w: 0, h: 0 };
    const move = ev => {
      const p = pagePoint(ev, pv);
      const x1 = clamp(p.x, 0, pw), y1 = clamp(p.y, 0, ph);
      box = { x: Math.min(pt.x, x1), y: Math.min(pt.y, y1), w: Math.abs(x1 - pt.x), h: Math.abs(y1 - pt.y) };
      Object.assign(draft.style, { left: box.x * s + 'px', top: box.y * s + 'px', width: box.w * s + 'px', height: box.h * s + 'px' });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      draft.remove();
      if (box.w < 4 && box.h < 4) {
        const w = type === 'highlight' ? 120 : 100, hh = type === 'highlight' ? 16 : 20;
        box = { x: clamp(pt.x - w / 2, 0, pw - w), y: clamp(pt.y - hh / 2, 0, ph - hh), w, h: hh };
      }
      box.w = Math.max(box.w, 4); box.h = Math.max(box.h, 4);
      const o = { id: uid('o'), pageId: page.id, type, color, rot: 0, ...box };
      if (type === 'whiteout') o.secure = !!DEFAULTS.whiteout.secure;
      addObject(o, snapshot());
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  /* --- placing signatures / images --- */
  let ghost = null;
  function beginPlacement(asset, type, w, hh) {
    endPlacement();
    finishEdit();
    select(null);
    S.pending = { assetId: asset.id, type, w, h: hh, url: asset.url };
    els.viewer.classList.add('placing');
    setActiveToolButton(type === 'sign' ? 'sign' : 'image');
    showHint(type === 'sign' ? 'לחצו על המסמך במקום שבו תרצו למקם את החתימה · Esc לביטול' : 'לחצו על המסמך כדי למקם את התמונה · Esc לביטול', true);
  }
  function endPlacement() {
    if (!S.pending) return;
    S.pending = null;
    if (ghost) { ghost.remove(); ghost = null; }
    els.viewer.classList.remove('placing');
    hideHint();
    setActiveToolButton(S.tool);
  }
  function placementBox(page, pt) {
    const P = S.pending;
    const [pw, ph] = dispSize(page);
    const k = Math.min(1, pw / P.w, ph / P.h);
    const w = P.w * k, hh = P.h * k;
    return { x: clamp(pt.x - w / 2, 0, pw - w), y: clamp(pt.y - hh / 2, 0, ph - hh), w, h: hh };
  }
  function moveGhost(e) {
    const pageEl = e.target.closest && e.target.closest('.page');
    if (!pageEl) { if (ghost) ghost.hidden = true; return; }
    const pv = views.get(pageEl.dataset.id), page = pageById(pageEl.dataset.id);
    if (!ghost) ghost = h('div', { class: 'ghost' }, h('img', { src: S.pending.url, alt: '' }));
    if (ghost.parentNode !== pv.overlay) pv.overlay.append(ghost);
    ghost.hidden = false;
    const b = placementBox(page, pagePoint(e, pv)), s = scale();
    Object.assign(ghost.style, { left: b.x * s + 'px', top: b.y * s + 'px', width: b.w * s + 'px', height: b.h * s + 'px' });
  }
  function placePending(page, pt) {
    const P = S.pending;
    const b = placementBox(page, pt);
    const before = snapshot();
    endPlacement();
    setTool('select');
    addObject({ id: uid('o'), pageId: page.id, type: P.type, assetId: P.assetId, rot: 0, opacity: 1, ...b }, before);
  }

  async function openSignature() {
    finishEdit(); endPlacement();
    setActiveToolButton('sign');
    const r = await PE.signature.open();
    if (!r) { setActiveToolButton(S.tool); return; }
    const asset = await assetFromBlob(r.blob);
    const k = Math.min(170 / asset.w, 58 / asset.h);
    beginPlacement(asset, 'sign', asset.w * k, asset.h * k);
  }

  async function pickImageForPlacement(file) {
    try {
      const asset = await assetFromBlob(file);
      const [pw, ph] = dispSize(currentPage());
      const k = Math.min(0.75, pw * 0.6 / asset.w, ph * 0.6 / asset.h);
      beginPlacement(asset, 'image', asset.w * k, asset.h * k);
    } catch (e) { toast(e.message || 'לא ניתן לקרוא את התמונה', 'error'); }
  }

  /* ================= pointer interaction ================= */

  function pagePoint(e, pv) {
    const r = pv.el.getBoundingClientRect();
    const s = scale();
    return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s };
  }

  els.pages.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.obj-del')) return;
    const pageEl = e.target.closest('.page');
    if (!pageEl) { if (!S.pending) { finishEdit(); select(null); } return; }
    const pv = views.get(pageEl.dataset.id), page = pageById(pageEl.dataset.id);
    const pt = pagePoint(e, pv);
    setCurrent(page.id);
    if (S.pending) { e.preventDefault(); placePending(page, pt); return; }

    const oel = e.target.closest('.obj');
    const o = oel && objById(oel.dataset.id);
    if (o) {
      if (S.editingId === o.id) return; // let the caret move inside the text
      e.preventDefault();
      finishEdit();
      if (!objById(o.id)) return;
      const handle = e.target.closest('.handle');
      if (handle) { startResize(e, o, handle.dataset.h, pv, page); return; }
      const wasSelected = S.selected === o.id;
      select(o.id);
      startMove(e, o, pv, page, wasSelected);
      return;
    }

    e.preventDefault();
    finishEdit();
    switch (S.tool) {
      case 'text': createText(page, pt, '', true); break;
      case 'draw': select(null); startInk(e, page, pv, pt); break;
      case 'highlight': case 'whiteout': startRect(e, page, pv, pt, S.tool); break;
      case 'check': case 'cross': placeMark(page, pt, S.tool); break;
      case 'date': createText(page, pt, todayString(), false); setTool('select', true); break;
      default: select(null);
    }
  });

  // stop the browser from moving focus / selecting text on page clicks (it would steal focus from new text boxes)
  els.pages.addEventListener('mousedown', e => { if (!e.target.closest('.obj.editing')) e.preventDefault(); });
  els.pages.addEventListener('pointermove', e => { if (S.pending) moveGhost(e); });
  els.pages.addEventListener('pointerleave', () => { if (ghost) ghost.hidden = true; });

  els.pages.addEventListener('dblclick', e => {
    const oel = e.target.closest('.obj.t-text');
    if (!oel || S.editingId) return;
    const o = objById(oel.dataset.id);
    if (o) startEdit(o);
  });

  function startMove(e, o, pv, page, wasSelected) {
    const s = scale();
    const sx = e.clientX, sy = e.clientY, ox = o.x, oy = o.y;
    const [pw, ph] = dispSize(page);
    const before = snapshot();
    const el = pv.objEls.get(o.id);
    let moved = false;
    const move = ev => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      moved = true;
      o.x = clamp(ox + (ev.clientX - sx) / s, Math.min(0, pw - o.w), Math.max(0, pw - o.w));
      o.y = clamp(oy + (ev.clientY - sy) / s, Math.min(0, ph - o.h), Math.max(0, ph - o.h));
      positionObjEl(o, el);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (moved) pushUndo(before);
      else if (o.type === 'text' && (wasSelected || S.tool === 'text')) startEdit(o);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function startResize(e, o, hnd, pv, page) {
    const before = snapshot();
    const st = { x: o.x, y: o.y, w: o.w, h: o.h, size: o.size };
    const fx = hnd.includes('w') ? st.x + st.w : st.x;
    const fy = hnd.includes('n') ? st.y + st.h : st.y;
    const lock = o.type !== 'highlight' && o.type !== 'whiteout';
    const [pw, ph] = dispSize(page);
    const el = pv.objEls.get(o.id);
    const maxW = hnd.includes('e') ? pw - fx : fx, maxH = hnd.includes('s') ? ph - fy : fy;
    let moved = false;
    const move = ev => {
      moved = true;
      const p = pagePoint(ev, pv);
      let w = Math.max(6, hnd.includes('e') ? p.x - fx : fx - p.x);
      let hh = Math.max(6, hnd.includes('s') ? p.y - fy : fy - p.y);
      if (lock) {
        let k = Math.max(w / st.w, hh / st.h);
        if (o.type !== 'text') k = Math.min(k, maxW / st.w, maxH / st.h);
        w = st.w * k; hh = st.h * k;
        if (o.type === 'text') {
          o.size = clamp(Math.round(st.size * k * 2) / 2, 4, 300);
          updateObjEl(o, el);
          relayoutText(o, el.firstChild, 'none');
          w = o.w; hh = o.h;
        }
      } else { w = Math.min(w, maxW); hh = Math.min(hh, maxH); }
      o.w = w; o.h = hh;
      o.x = hnd.includes('e') ? fx : fx - w;
      o.y = hnd.includes('s') ? fy : fy - hh;
      updateObjEl(o, el);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (moved) { pushUndo(before); renderProps(); }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  /* ================= object commands ================= */

  function deleteSelected() {
    const o = objById(S.selected);
    if (!o) return;
    if (S.editingId === o.id) { S.edit.cleanup(); S.edit = null; S.editingId = null; }
    pushUndo();
    S.objects = S.objects.filter(x => x.id !== o.id);
    S.selected = null;
    syncPageObjects(o.pageId);
    renderProps();
  }

  function cloneOnto(src, page, offset) {
    const [pw, ph] = dispSize(page);
    const o = { ...src, id: uid('o'), pageId: page.id };
    o.x = clamp(o.x + offset, Math.min(0, pw - o.w), Math.max(0, pw - o.w));
    o.y = clamp(o.y + offset, Math.min(0, ph - o.h), Math.max(0, ph - o.h));
    return o;
  }

  function duplicateSelected() {
    const o = objById(S.selected);
    if (!o) return;
    finishEdit();
    const page = pageById(o.pageId);
    addObject(cloneOnto(o, page, 12), snapshot());
  }

  function pasteObject() {
    if (!S.clipboard) return false;
    const page = currentPage();
    const src = S.clipboard;
    addObject(cloneOnto(src, page, src.pageId === page.id ? 12 : 0), snapshot());
    S.clipboard = { ...objById(S.selected) };
    return true;
  }

  function nudge(dx, dy) {
    const o = objById(S.selected);
    if (!o) return;
    const [pw, ph] = dispSize(pageById(o.pageId));
    pushUndoTagged('nudge' + o.id);
    o.x = clamp(o.x + dx, Math.min(0, pw - o.w), Math.max(0, pw - o.w));
    o.y = clamp(o.y + dy, Math.min(0, ph - o.h), Math.max(0, ph - o.h));
    refreshObj(o.id);
  }

  /* ================= page commands ================= */

  function rotateObj(o, delta, W, H) {
    if (delta === 90) { const nx = H - (o.y + o.h), ny = o.x; o.x = nx; o.y = ny; }
    else { const nx = o.y, ny = W - (o.x + o.w); o.x = nx; o.y = ny; }
    [o.w, o.h] = [o.h, o.w];
    o.rot = (((o.rot || 0) + delta) % 360 + 360) % 360;
  }

  function rotatePage(id, delta) {
    finishEdit();
    const p = pageById(id);
    if (!p) return;
    pushUndo();
    const [W, H] = dispSize(p);
    p.rot = ((p.rot + delta) % 360 + 360) % 360;
    for (const o of S.objects) if (o.pageId === id) rotateObj(o, delta, W, H);
    renderAll();
  }

  function deletePage(id) {
    finishEdit();
    if (S.pages.length <= 1) { toast('אי אפשר למחוק את העמוד היחיד במסמך', 'error'); return; }
    const idx = S.pages.findIndex(p => p.id === id);
    pushUndo();
    S.pages.splice(idx, 1);
    S.objects = S.objects.filter(o => o.pageId !== id);
    if (!objById(S.selected)) S.selected = null;
    if (S.current === id) S.current = (S.pages[idx] || S.pages[idx - 1]).id;
    renderAll();
    toast('העמוד נמחק · Ctrl+Z לביטול');
  }

  function addBlankPage() {
    finishEdit();
    const ref = currentPage();
    const [w, hh] = ref ? dispSize(ref) : [A4[2], A4[3]];
    const idx = ref ? S.pages.indexOf(ref) + 1 : S.pages.length;
    pushUndo();
    const p = { id: uid('p'), srcId: null, index: -1, baseRot: 0, rot: 0, view: [0, 0, w, hh] };
    S.pages.splice(idx, 0, p);
    S.current = p.id;
    renderAll();
    scrollToPage(p.id);
  }

  function setCurrent(id, fromScroll) {
    if (S.current === id) return;
    S.current = id;
    for (const [pid, tv] of thumbViews) tv.el.classList.toggle('current', pid === id);
    if (fromScroll) {
      const tv = thumbViews.get(id);
      if (tv) tv.el.scrollIntoView({ block: 'nearest' });
    }
  }

  function scrollToPage(id) {
    const pv = views.get(id);
    if (pv) els.viewer.scrollTo({ top: pv.el.offsetTop - 16, behavior: 'smooth' });
  }

  let scrollRaf = 0;
  els.viewer.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const vr = els.viewer.getBoundingClientRect();
      const mid = vr.top + vr.height * 0.4;
      let best = null, bestD = Infinity;
      for (const p of S.pages) {
        const r = views.get(p.id).el.getBoundingClientRect();
        const d = r.top > mid ? r.top - mid : r.bottom < mid ? mid - r.bottom : 0;
        if (d < bestD) { bestD = d; best = p.id; }
        if (r.top > vr.bottom) break;
      }
      if (best) setCurrent(best, true);
    });
  });

  /* ================= zoom ================= */

  function fitZoom() {
    if (!S.pages.length) return 1;
    const maxW = Math.max(...S.pages.map(p => dispSize(p)[0]));
    const avail = Math.max(200, els.viewer.clientWidth - 64);
    return clamp(avail / (maxW * PX_PER_PT), 0.25, 4);
  }

  function setZoom(z) {
    z = clamp(z, 0.25, 4);
    if (!hasDoc() || Math.abs(z - S.zoom) < 1e-4) return;
    const v = els.viewer;
    const ry = (v.scrollTop + v.clientHeight / 2) / Math.max(1, v.scrollHeight);
    const rx = (v.scrollLeft + v.clientWidth / 2) / Math.max(1, v.scrollWidth);
    S.zoom = z;
    layoutPages(140);
    if (ghost) { ghost.remove(); ghost = null; }
    v.scrollTop = ry * v.scrollHeight - v.clientHeight / 2;
    v.scrollLeft = rx * v.scrollWidth - v.clientWidth / 2;
    updateChrome();
  }

  function zoomStep(dir) {
    const z = S.zoom;
    const next = dir > 0 ? ZOOM_STEPS.find(x => x > z + 0.001) : [...ZOOM_STEPS].reverse().find(x => x < z - 0.001);
    setZoom(next || z);
  }

  els.viewer.addEventListener('wheel', e => {
    if (!e.ctrlKey || !hasDoc()) return;
    e.preventDefault();
    setZoom(S.zoom * Math.exp(-e.deltaY * 0.0022));
  }, { passive: false });

  /* ================= tools & properties ================= */

  let hintTimer = 0;
  function showHint(text, sticky) {
    const top = els.viewer.getBoundingClientRect().top + 14;
    els.hint.style.top = top + 'px';
    els.hint.textContent = text;
    els.hint.hidden = false;
    clearTimeout(hintTimer);
    if (!sticky) hintTimer = setTimeout(hideHint, 3200);
  }
  function hideHint() { els.hint.hidden = true; }

  function setActiveToolButton(t) {
    document.querySelectorAll('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  }

  function setTool(t, quiet) {
    if (t === 'sign') { openSignature(); return; }
    if (t === 'image') { els.imageInput.click(); return; }
    finishEdit();
    endPlacement();
    S.tool = t;
    els.viewer.dataset.tool = t;
    setActiveToolButton(t);
    const o = objById(S.selected);
    if (o && t !== 'select' && !(t === 'text' && o.type === 'text')) select(null);
    renderProps();
    if (HINTS[t] && !quiet) showHint(HINTS[t]); else hideHint();
  }

  const propKindOfObj = o => !o ? null : o.type === 'text' ? 'text' : o.type === 'ink' ? (o.kind ? 'mark' : 'draw')
    : (o.type === 'highlight' || o.type === 'whiteout') ? o.type : null;
  const propKindOfTool = t => ({ text: 'text', date: 'text', draw: 'draw', highlight: 'highlight', whiteout: 'whiteout', check: 'mark', cross: 'mark' })[t] || null;

  function applyProp(kind, key, val) {
    DEFAULTS[kind][key] = val;
    saveDefaults();
    const o = objById(S.selected);
    if (o && propKindOfObj(o) === kind) {
      if (S.editingId === o.id) S.edit.changed = true;
      else pushUndoTagged(o.id + ':' + key);
      o[key] = val;
      refreshObj(o.id);
    }
  }

  function renderProps() {
    const box = els.props;
    box.replaceChildren();
    const sel = objById(S.selected);
    const kind = sel ? propKindOfObj(sel) : propKindOfTool(S.tool);
    if (!kind) return;
    const val = key => { const o = objById(S.selected); return (o && propKindOfObj(o) === kind ? o : DEFAULTS[kind])[key]; };
    const set = (key, v) => applyProp(kind, key, v);
    const group = (...c) => h('div', { class: 'prop-group' }, ...c);
    const colorRow = (list, custom) => {
      const cur = String(val('color')).toLowerCase();
      const row = h('div', { class: 'swatches' });
      for (const c of list) {
        const b = h('button', { class: 'swatch' + (cur === c ? ' active' : ''), style: { background: c }, title: 'צבע', type: 'button' });
        b.addEventListener('click', () => { set('color', c); renderProps(); });
        row.append(b);
      }
      if (custom) {
        const inp = h('input', { type: 'color', value: cur });
        inp.addEventListener('input', () => set('color', inp.value));
        inp.addEventListener('change', () => renderProps());
        row.append(h('label', { class: 'swatch swatch-custom' + (list.includes(cur) ? '' : ' active'), title: 'צבע אחר' }, inp));
      }
      return row;
    };

    if (kind === 'text') {
      const fontSel = h('select', { title: 'גופן' },
        Object.entries(fonts.FAMILIES).filter(([, f]) => !f.hidden).map(([k, f]) => h('option', { value: k, selected: val('font') === k }, f.label)));
      fontSel.addEventListener('change', () => set('font', fontSel.value));
      const size = h('input', { type: 'number', min: 4, max: 300, step: 1, value: Math.round(val('size') * 10) / 10, title: 'גודל גופן' });
      size.addEventListener('input', () => { const v = parseFloat(size.value); if (v >= 4 && v <= 300) set('size', v); });
      const bold = h('button', { class: 'toggle' + (val('bold') ? ' on' : ''), title: 'מודגש (Ctrl+B)', type: 'button' }, icon('bold'));
      bold.addEventListener('click', () => { set('bold', !val('bold')); bold.classList.toggle('on', !!val('bold')); });
      box.append(group(h('span', { class: 'prop-label' }, 'גופן'), fontSel), group(h('span', { class: 'prop-label' }, 'גודל'), size, bold), group(colorRow(COLORS.text, true)));
    } else if (kind === 'draw') {
      const widths = [[1, 'דק'], [2, 'רגיל'], [3.5, 'עבה'], [6, 'עבה מאוד']];
      const wSel = h('select', { title: 'עובי קו' }, widths.map(([w, l]) => h('option', { value: w, selected: Math.abs(val('width') - w) < 0.01 }, l)));
      wSel.addEventListener('change', () => set('width', parseFloat(wSel.value)));
      box.append(group(h('span', { class: 'prop-label' }, 'עובי'), wSel), group(colorRow(COLORS.text, true)));
    } else if (kind === 'highlight') {
      box.append(group(h('span', { class: 'prop-label' }, 'צבע הדגשה'), colorRow(COLORS.highlight, false)));
    } else if (kind === 'whiteout') {
      const secure = h('input', { type: 'checkbox', checked: !!val('secure') });
      secure.addEventListener('change', () => set('secure', secure.checked));
      box.append(group(h('span', { class: 'prop-label' }, 'צבע'), colorRow(COLORS.whiteout, false)),
        group(h('label', { class: 'check', title: 'בלי הסימון הזה המלבן רק מסתיר את התוכן, והטקסט המקורי עדיין קיים בקובץ. עם הסימון, העמוד יישמר כתמונה והתוכן שמתחת יימחק לגמרי.' }, secure, 'מחיקה מאובטחת')));
    } else if (kind === 'mark') {
      box.append(group(h('span', { class: 'prop-label' }, 'צבע'), colorRow(COLORS.text, true)));
    }
  }
  // keep focus in the text being edited while clicking property buttons
  els.props.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });

  /* ================= saving / printing ================= */

  async function rasterize(p) {
    const pg = await S.sources.get(p.srcId).pdf.getPage(p.index + 1);
    const vp = pg.getViewport({ scale: 2.5, rotation: 0 });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function buildBytes() {
    finishEdit();
    const res = await PE.exportPdf(
      { sources: S.sources, pages: S.pages, objects: S.objects, assets: S.assets },
      { metrics: fonts.metrics, rasterize });
    if (res.fallback) toast('מבנה הקובץ המקורי לא איפשר עריכה ישירה, ולכן העמודים נשמרו כתמונות.', 'error', 7000);
    if (S.pages.some(p => p.srcId && S.sources.get(p.srcId).isProtected)) toast('שימו לב: הקובץ שנשמר אינו מוגן בסיסמה.', null, 6000);
    return res.bytes;
  }

  function suggestedName() {
    const base = (S.docName || 'מסמך').replace(/\.[a-z0-9]{2,5}$/i, '');
    const signed = S.objects.some(o => o.type === 'sign');
    return `${base} - ${signed ? 'חתום' : 'ערוך'}.pdf`;
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function save() {
    if (!hasDoc()) return;
    finishEdit();
    const name = suggestedName();
    let handle = null;
    if (window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'מסמך PDF', accept: { 'application/pdf': ['.pdf'] } }] });
      } catch (e) {
        if (e.name === 'AbortError') return;
        console.warn('save picker unavailable', e);
      }
    }
    busy(true, 'שומר את המסמך...');
    try {
      const blob = new Blob([await buildBytes()], { type: 'application/pdf' });
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob); await w.close();
        toast(`נשמר: ${handle.name}`, 'ok');
      } else {
        downloadBlob(blob, name);
        toast('הקובץ נשמר בתיקיית ההורדות', 'ok');
      }
      S.dirty = false;
      updateChrome();
    } catch (e) {
      console.error(e);
      toast('השמירה נכשלה: ' + (e.message || e), 'error');
    } finally { busy(false); }
  }

  async function printDoc() {
    if (!hasDoc()) return;
    busy(true, 'מכין להדפסה...');
    try {
      const url = URL.createObjectURL(new Blob([await buildBytes()], { type: 'application/pdf' }));
      const frame = h('iframe', { src: url, title: 'print', style: { position: 'fixed', right: '-10000px', bottom: '0', width: '800px', height: '600px', border: '0' } });
      frame.addEventListener('load', () => {
        setTimeout(() => {
          try { frame.contentWindow.focus(); frame.contentWindow.print(); }
          catch { window.open(url, '_blank'); }
        }, 400);
      });
      document.body.append(frame);
      setTimeout(() => { frame.remove(); URL.revokeObjectURL(url); }, 10 * 60 * 1000);
    } catch (e) {
      console.error(e);
      toast('ההכנה להדפסה נכשלה: ' + (e.message || e), 'error');
    } finally { busy(false); }
  }

  /* ================= chrome ================= */

  function updateChrome() {
    document.body.classList.toggle('has-doc', hasDoc());
    const mark = S.dirty ? '● ' : '';
    els.docName.textContent = hasDoc() ? mark + S.docName : '';
    document.title = hasDoc() ? `${mark}${S.docName} · עורך PDF` : 'עורך PDF';
    els.pageCount.textContent = hasDoc() ? (S.pages.length === 1 ? 'עמוד אחד' : `${S.pages.length} עמודים`) : '';
    $('#btnUndo').disabled = !S.undo.length;
    $('#btnRedo').disabled = !S.redo.length;
    els.zoomVal.textContent = Math.round(S.zoom * 100) + '%';
  }

  function renderAll() {
    layoutPages();
    renderThumbs();
    updateChrome();
    renderProps();
  }

  /* ================= wiring ================= */

  let fileMode = 'replace';
  function openDialog(mode) { fileMode = mode; els.fileInput.value = ''; els.fileInput.click(); }
  els.fileInput.addEventListener('change', () => { if (els.fileInput.files.length) openFiles(els.fileInput.files, fileMode); });
  els.imageInput.addEventListener('change', () => {
    const f = els.imageInput.files[0];
    els.imageInput.value = '';
    if (f) pickImageForPlacement(f);
  });

  $('#btnOpen').addEventListener('click', () => openDialog('replace'));
  $('#btnOpenEmpty').addEventListener('click', () => openDialog('replace'));
  $('#btnNewBlank').addEventListener('click', newBlankDoc);
  $('#btnAddFile').addEventListener('click', () => openDialog('append'));
  $('#btnAddPages').addEventListener('click', () => openDialog('append'));
  $('#btnBlankPage').addEventListener('click', addBlankPage);
  $('#btnUndo').addEventListener('click', undo);
  $('#btnRedo').addEventListener('click', redo);
  $('#btnZoomIn').addEventListener('click', () => zoomStep(1));
  $('#btnZoomOut').addEventListener('click', () => zoomStep(-1));
  $('#zoomVal').addEventListener('click', () => setZoom(fitZoom()));
  $('#btnSave').addEventListener('click', save);
  $('#btnPrint').addEventListener('click', printDoc);
  $('#btnClose').addEventListener('click', closeDoc);
  document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));

  document.addEventListener('keydown', e => {
    if (document.querySelector('.modal-back')) return;
    const t = e.target;
    const typing = !!S.editingId || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable;
    const mod = e.ctrlKey || e.metaKey;
    if (mod) {
      switch (e.code) {
        case 'KeyO': e.preventDefault(); openDialog('replace'); return;
        case 'KeyS': e.preventDefault(); save(); return;
        case 'KeyP': if (hasDoc()) { e.preventDefault(); printDoc(); } return;
        case 'Equal': case 'NumpadAdd': e.preventDefault(); zoomStep(1); return;
        case 'Minus': case 'NumpadSubtract': e.preventDefault(); zoomStep(-1); return;
        case 'Digit0': case 'Numpad0': e.preventDefault(); setZoom(fitZoom()); return;
        case 'KeyB': {
          const o = objById(S.selected);
          if (o && o.type === 'text') { e.preventDefault(); applyProp('text', 'bold', !o.bold); renderProps(); }
          return;
        }
      }
      if (typing || !hasDoc()) return;
      switch (e.code) {
        case 'KeyZ': e.preventDefault(); e.shiftKey ? redo() : undo(); return;
        case 'KeyY': e.preventDefault(); redo(); return;
        case 'KeyD': e.preventDefault(); duplicateSelected(); return;
      }
      return;
    }
    if (typing || !hasDoc()) return;
    if (e.key === 'Escape') {
      if (S.pending) endPlacement();
      else if (S.selected) select(null);
      else if (S.tool !== 'select') setTool('select');
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && S.selected) { e.preventDefault(); deleteSelected(); return; }
    if (e.key === 'Enter' && S.selected) {
      const o = objById(S.selected);
      if (o && o.type === 'text') { e.preventDefault(); startEdit(o); }
      return;
    }
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key] && S.selected) {
      e.preventDefault();
      const k = e.shiftKey ? 10 : 1;
      nudge(arrows[e.key][0] * k, arrows[e.key][1] * k);
      return;
    }
    const keys = { KeyV: 'select', KeyT: 'text', KeyS: 'sign', KeyD: 'draw', KeyH: 'highlight', KeyW: 'whiteout' };
    if (keys[e.code] && !e.altKey) { e.preventDefault(); setTool(keys[e.code]); }
  });

  document.addEventListener('copy', e => {
    if (S.editingId || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const o = objById(S.selected);
    if (!o) return;
    e.preventDefault();
    S.clipboard = { ...o };
    e.clipboardData.setData('text/plain', 'pe-object:' + o.id);
  });
  document.addEventListener('paste', e => {
    if (!hasDoc() || S.editingId || document.querySelector('.modal-back') || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const text = e.clipboardData.getData('text/plain') || '';
    if (text.startsWith('pe-object:') && S.clipboard) { e.preventDefault(); pasteObject(); return; }
    const file = [...e.clipboardData.files].find(f => /^image\//.test(f.type));
    if (file) { e.preventDefault(); pickImageForPlacement(file); return; }
    if (text.trim()) {
      e.preventDefault();
      const page = currentPage();
      const [pw, ph] = dispSize(page);
      setTool('select', true);
      createText(page, { x: pw / 2, y: ph / 3 }, text.replace(/\r\n?/g, '\n'), false);
    }
  });

  // drag & drop files
  let dragDepth = 0;
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const showDrop = on => {
    if (hasDoc()) els.dropOverlay.hidden = !on;
    else els.dropCard.classList.toggle('drag', on);
  };
  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; showDrop(true); });
  window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; showDrop(false); } });
  window.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0; showDrop(false);
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    if (!hasDoc()) { openFiles(files, 'replace'); return; }
    const pageEl = e.target.closest && e.target.closest('.page');
    if (pageEl && files.length === 1 && isImage(files[0])) {
      // an image dropped on a page is placed right there
      try {
        const asset = await assetFromBlob(files[0]);
        const page = pageById(pageEl.dataset.id), pv = views.get(page.id);
        const [pw, ph] = dispSize(page);
        const k = Math.min(0.75, pw * 0.6 / asset.w, ph * 0.6 / asset.h);
        S.pending = { assetId: asset.id, type: 'image', w: asset.w * k, h: asset.h * k, url: asset.url };
        placePending(page, pagePoint(e, pv));
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    openFiles(files, 'append');
  });

  window.addEventListener('beforeunload', e => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('resize', () => { if (hasDoc()) scheduleVisibleRender(150); });

  // test / automation hook
  window.PE.app = { S, openFiles, buildBytes, setTool, setZoom, rotatePage, deletePage, addBlankPage, createText, renderAll, startEdit, finishEdit, select, assetFromBlob, beginPlacement, placePending, views };

  fonts.ready.then(() => { updateChrome(); els.viewer.dataset.tool = 'select'; });
})();
