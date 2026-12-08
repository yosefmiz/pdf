/* Signature dialog: draw / type / upload, with saved signatures for reuse. */
(function () {
  'use strict';
  const { h, icon, modal, toast } = PE.ui;
  const KEY = 'pe.signatures.v1';
  const COLORS = [['#111827', 'שחור'], ['#1c3faa', 'כחול'], ['#0b5394', 'כחול כהה']];
  const WIDTHS = [[1.8, 'דק'], [2.8, 'בינוני'], [4.2, 'עבה']];

  const store = {
    load() { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } },
    save(list) {
      try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, 8))); return true; } catch { return false; }
    },
    get(k, d) { try { return localStorage.getItem('pe.' + k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('pe.' + k, v); } catch { /* ignore */ } },
  };

  function trimCanvas(src, pad = 6) {
    const ctx = src.getContext('2d');
    const { width: w, height: hh } = src;
    const data = ctx.getImageData(0, 0, w, hh).data;
    let x0 = w, y0 = hh, x1 = -1, y1 = -1;
    for (let y = 0; y < hh; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) return null;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
    x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(hh - 1, y1 + pad);
    const out = document.createElement('canvas');
    out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
    out.getContext('2d').drawImage(src, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
    return out;
  }

  function limitCanvas(c, maxW) {
    if (c.width <= maxW) return c;
    const k = maxW / c.width;
    const out = document.createElement('canvas');
    out.width = Math.round(c.width * k); out.height = Math.round(c.height * k);
    const ctx = out.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(c, 0, 0, out.width, out.height);
    return out;
  }

  function dataUrlToBlob(url) {
    const [head, b64] = url.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/png';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function strokePath(ctx, pts) {
    ctx.beginPath();
    if (pts.length === 1) { ctx.arc(pts[0].x, pts[0].y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); return; }
    ctx.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 2) ctx.lineTo(pts[1].x, pts[1].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2, my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    if (pts.length > 2) ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    ctx.stroke();
  }

  function swatchRow(list, current, onPick) {
    const row = h('div', { class: 'swatches' });
    for (const [c, label] of list) {
      const b = h('button', { class: 'swatch' + (c === current ? ' active' : ''), style: { background: c }, title: label, type: 'button' });
      b.addEventListener('click', () => { row.querySelectorAll('.swatch').forEach(x => x.classList.remove('active')); b.classList.add('active'); onPick(c); });
      row.append(b);
    }
    return row;
  }

  /** Resolves with { blob, pxW, pxH } or null. */
  function open() {
    return new Promise(resolve => {
      let mode = 'draw';
      let color = store.get('sig.color', COLORS[0][0]);
      let width = parseFloat(store.get('sig.width', WIDTHS[1][0]));
      let saved = store.load();

      /* ----- saved signatures ----- */
      const savedWrap = h('div');
      function renderSaved() {
        savedWrap.replaceChildren();
        if (!saved.length) return;
        const row = h('div', { class: 'saved-sigs' });
        for (const s of saved) {
          const rm = h('button', { class: 'rm', title: 'מחק חתימה שמורה', type: 'button' }, icon('close'));
          rm.addEventListener('click', e => {
            e.stopPropagation();
            saved = saved.filter(x => x.id !== s.id); store.save(saved); renderSaved();
          });
          const card = h('div', { class: 'saved-sig', title: 'השתמש בחתימה זו' }, h('img', { src: s.dataUrl, alt: 'חתימה שמורה' }), rm);
          card.addEventListener('click', () => finish({ blob: dataUrlToBlob(s.dataUrl), pxW: s.w, pxH: s.h }));
          row.append(card);
        }
        savedWrap.append(h('div', { class: 'section-title' }, 'חתימות שמורות: לחצו לשימוש'), row, h('div', { class: 'section-title' }, 'או צרו חתימה חדשה'));
      }
      renderSaved();

      /* ----- draw ----- */
      const padCanvas = h('canvas');
      const placeholder = h('div', { class: 'sig-placeholder' }, 'חתמו כאן בעזרת העכבר, משטח המגע או עט');
      const padWrap = h('div', { class: 'sig-pad-wrap' }, h('div', { class: 'sig-line' }), h('div', { class: 'sig-x' }, '✕'), placeholder, padCanvas);
      let strokes = [];
      let cur = null;
      const redraw = () => {
        const ctx = padCanvas.getContext('2d');
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, padCanvas.width, padCanvas.height);
        ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = width; ctx.lineCap = ctx.lineJoin = 'round';
        strokes.forEach(s => strokePath(ctx, s));
        placeholder.hidden = strokes.length > 0;
      };
      const sizePad = () => {
        const r = padWrap.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        padCanvas.width = Math.round(r.width * dpr); padCanvas.height = Math.round(r.height * dpr);
        redraw();
      };
      const pt = e => { const r = padCanvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
      padCanvas.addEventListener('pointerdown', e => {
        e.preventDefault(); padCanvas.setPointerCapture(e.pointerId);
        cur = [pt(e)]; strokes.push(cur); redraw();
      });
      padCanvas.addEventListener('pointermove', e => {
        if (!cur) return;
        const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        for (const ev of events) {
          const p = pt(ev), last = cur[cur.length - 1];
          if (Math.hypot(p.x - last.x, p.y - last.y) >= 1.2) cur.push(p);
        }
        redraw();
      });
      const endStroke = () => { cur = null; };
      padCanvas.addEventListener('pointerup', endStroke);
      padCanvas.addEventListener('pointercancel', endStroke);

      const clearBtn = h('button', { class: 'btn small', type: 'button' }, icon('trash'), h('span', null, 'נקה'));
      clearBtn.addEventListener('click', () => { strokes = []; redraw(); });
      const undoBtn = h('button', { class: 'btn small', type: 'button' }, icon('undo'), h('span', null, 'בטל קו'));
      undoBtn.addEventListener('click', () => { strokes.pop(); redraw(); });
      const widthSel = h('select', { class: 'field', style: { height: '30px', width: 'auto', fontSize: '13px', padding: '0 8px' }, title: 'עובי קו' },
        WIDTHS.map(([w, l]) => h('option', { value: w, selected: w === width }, l)));
      widthSel.addEventListener('change', () => { width = parseFloat(widthSel.value); store.set('sig.width', width); redraw(); });
      const drawPanel = h('div', null, padWrap,
        h('div', { class: 'sig-tools' },
          h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } },
            swatchRow(COLORS, color, c => { color = c; store.set('sig.color', c); redraw(); renderTyped(); }), widthSel),
          h('div', { style: { display: 'flex', gap: '6px' } }, undoBtn, clearBtn)));

      function exportDrawn() {
        if (!strokes.length) return null;
        const r = padWrap.getBoundingClientRect();
        const k = 3;
        const c = document.createElement('canvas');
        c.width = Math.round(r.width * k); c.height = Math.round(r.height * k);
        const ctx = c.getContext('2d');
        ctx.scale(k, k);
        ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = width; ctx.lineCap = ctx.lineJoin = 'round';
        strokes.forEach(s => strokePath(ctx, s));
        return trimCanvas(c, 8);
      }

      /* ----- type ----- */
      const nameInput = h('input', { class: 'field', dir: 'auto', placeholder: 'הקלידו את שמכם', value: store.get('sig.name', '') });
      const stylesWrap = h('div', { class: 'type-styles' });
      let styleIdx = 0;
      const stylesFor = rtl => rtl
        ? [{ f: '"PE Amatic"', w: 700, s: 120 }, { f: '"PE David"', w: 400, s: 92, k: -0.22 }, { f: '"PE Heebo"', w: 700, s: 84, k: -0.2 }]
        : [{ f: '"PE Vibes", "PE Amatic"', w: 400, s: 110 }, { f: '"PE Amatic"', w: 700, s: 120 }, { f: '"PE David"', w: 400, s: 92, k: -0.22 }];
      function renderTypedCanvas(text, st) {
        const rtl = PE.bidi.detectDir(text) === 'rtl';
        const c = document.createElement('canvas');
        const ctx = c.getContext('2d');
        ctx.font = `${st.w} ${st.s}px ${st.f}`;
        const m = ctx.measureText(text);
        c.width = Math.ceil(m.width + st.s * 1.2); c.height = Math.ceil(st.s * 1.8);
        ctx.font = `${st.w} ${st.s}px ${st.f}`;
        ctx.direction = rtl ? 'rtl' : 'ltr';
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = color;
        if (st.k) ctx.setTransform(1, 0, st.k, 1, -st.k * st.s * 1.3, 0);
        ctx.fillText(text, st.s * 0.4, st.s * 1.25);
        return trimCanvas(c, 10);
      }
      function renderTyped() {
        const text = nameInput.value.trim();
        stylesWrap.replaceChildren();
        const sts = stylesFor(PE.bidi.detectDir(text) === 'rtl');
        sts.forEach((st, i) => {
          const card = h('button', { class: 'type-style' + (i === styleIdx ? ' active' : ''), type: 'button' });
          const c = text ? renderTypedCanvas(text, st) : null;
          if (c) { c.style.height = Math.min(64, c.height / 2) + 'px'; card.append(c); }
          else card.append(h('span', { style: { color: '#b0b6c2' } }, 'סגנון ' + (i + 1)));
          card.addEventListener('click', () => { styleIdx = i; renderTyped(); });
          stylesWrap.append(card);
        });
      }
      nameInput.addEventListener('input', renderTyped);
      const typePanel = h('div', null, nameInput, stylesWrap,
        h('div', { class: 'sig-tools' }, swatchRow(COLORS, color, c => { color = c; store.set('sig.color', c); redraw(); renderTyped(); })));

      /* ----- upload ----- */
      let uploaded = null; // HTMLImageElement
      const removeBg = h('input', { type: 'checkbox', checked: true });
      const uploadZone = h('div', { class: 'upload-zone', tabindex: '0' },
        h('div', null, icon('upload'), h('div', { style: { marginTop: '8px' } }, 'לחצו לבחירת תמונה של חתימה'), h('div', { style: { fontSize: '12px', marginTop: '4px' } }, 'PNG או JPG, רצוי על רקע לבן')));
      const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true });
      uploadZone.addEventListener('click', () => fileIn.click());
      fileIn.addEventListener('change', () => {
        const f = fileIn.files[0]; if (!f) return;
        const img = new Image();
        img.onload = () => { uploaded = img; showUploadPreview(); };
        img.onerror = () => toast('לא ניתן לקרוא את התמונה', 'error');
        img.src = URL.createObjectURL(f);
      });
      function processUpload() {
        if (!uploaded) return null;
        const k = Math.min(1, 1600 / Math.max(uploaded.naturalWidth, uploaded.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(uploaded.naturalWidth * k)); c.height = Math.max(1, Math.round(uploaded.naturalHeight * k));
        const ctx = c.getContext('2d');
        ctx.drawImage(uploaded, 0, 0, c.width, c.height);
        if (removeBg.checked) {
          const id = ctx.getImageData(0, 0, c.width, c.height), d = id.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            if (lum > 225) d[i + 3] = 0;
            else if (lum > 160) d[i + 3] = Math.round(d[i + 3] * (225 - lum) / 65);
          }
          ctx.putImageData(id, 0, 0);
        }
        return trimCanvas(c, 4) || c;
      }
      function showUploadPreview() {
        const c = processUpload();
        if (!c) return;
        uploadZone.replaceChildren(h('img', { src: c.toDataURL('image/png'), alt: 'תצוגה מקדימה' }));
      }
      removeBg.addEventListener('change', showUploadPreview);
      const uploadPanel = h('div', null, uploadZone, fileIn,
        h('div', { class: 'sig-tools' }, h('label', { class: 'check' }, removeBg, 'הסר רקע לבן')));

      /* ----- tabs ----- */
      const panels = { draw: drawPanel, type: typePanel, upload: uploadPanel };
      const tabBtns = {};
      const tabs = h('div', { class: 'tabs', role: 'tablist' },
        [['draw', 'ציור'], ['type', 'הקלדה'], ['upload', 'העלאת תמונה']].map(([k, l]) => {
          const b = h('button', { type: 'button', class: k === mode ? 'active' : '' }, l);
          b.addEventListener('click', () => setMode(k));
          tabBtns[k] = b; return b;
        }));
      const panelHost = h('div');
      function setMode(k) {
        mode = k;
        Object.entries(tabBtns).forEach(([kk, b]) => b.classList.toggle('active', kk === k));
        panelHost.replaceChildren(panels[k]);
        if (k === 'draw') requestAnimationFrame(sizePad);
        if (k === 'type') { renderTyped(); setTimeout(() => nameInput.focus(), 20); }
      }

      const keep = h('input', { type: 'checkbox', checked: store.get('sig.keep', '1') === '1' });
      keep.addEventListener('change', () => store.set('sig.keep', keep.checked ? '1' : '0'));

      let settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        m.close('done');
        resolve(result);
      }

      function create() {
        let c = null;
        if (mode === 'draw') c = exportDrawn();
        else if (mode === 'type') {
          const text = nameInput.value.trim();
          if (text) { store.set('sig.name', text); c = renderTypedCanvas(text, stylesFor(PE.bidi.detectDir(text) === 'rtl')[styleIdx]); }
        } else c = processUpload();
        if (!c) { toast(mode === 'draw' ? 'ציירו חתימה קודם' : mode === 'type' ? 'הקלידו שם קודם' : 'בחרו תמונה קודם', 'error'); return; }
        c = limitCanvas(c, 1200);
        if (keep.checked) {
          const dataUrl = c.toDataURL('image/png');
          if (!saved.some(s => s.dataUrl === dataUrl)) {
            saved.unshift({ id: Date.now().toString(36), dataUrl, w: c.width, h: c.height });
            if (!store.save(saved)) toast('החתימה לא נשמרה לשימוש חוזר (אין מקום בזיכרון הדפדפן)', 'error');
          }
        }
        c.toBlob(blob => finish({ blob, pxW: c.width, pxH: c.height }), 'image/png');
      }

      const body = h('div', null, savedWrap, tabs, panelHost);
      const m = modal({
        title: 'הוספת חתימה',
        body,
        onClose: () => { if (!settled) { settled = true; resolve(null); } },
        buttons: [
          { label: 'הוספה למסמך', primary: true, onClick: create },
          { label: 'ביטול', value: null },
          'spacer',
        ],
      });
      // checkbox lives in the footer, on the far side
      m.el.querySelector('.modal-foot').append(h('label', { class: 'check' }, keep, 'שמור לשימוש חוזר'));
      setMode('draw');
      window.addEventListener('resize', () => { if (mode === 'draw' && !settled) sizePad(); });
    });
  }

  window.PE = window.PE || {};
  window.PE.signature = { open };
})();
