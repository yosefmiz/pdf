/*
 * Builds the output PDF with pdf-lib.
 * Coordinates of every object are kept in "display space": points, origin at the top-left of the page
 * as it is shown (after rotation), y pointing down. Here they are mapped back to PDF user space.
 */
(function () {
  'use strict';
  const L = window.PDFLib;
  const LINE_HEIGHT = 1.3;

  /* ---------- geometry (shared with the editor) ---------- */

  function viewSize(p) { return [p.view[2] - p.view[0], p.view[3] - p.view[1]]; }
  function totalRot(p) { return ((p.baseRot + p.rot) % 360 + 360) % 360; }
  function dispSize(p) { const [w, h] = viewSize(p); return totalRot(p) % 180 ? [h, w] : [w, h]; }
  function naturalSize(o) { return (o.rot || 0) % 180 ? [o.h, o.w] : [o.w, o.h]; }

  /** display point (points, y down) -> PDF user space point */
  function displayMapper(view, R) {
    const [x0, , , y1] = view;
    const W = view[2] - view[0], H = view[3] - view[1];
    return (dx, dy) => {
      let px, py;
      switch (R) {
        case 90: px = dy; py = H - dx; break;
        case 180: px = W - dx; py = H - dy; break;
        case 270: px = W - dy; py = dx; break;
        default: px = dx; py = dy;
      }
      return { x: x0 + px, y: y1 - py };
    };
  }

  /** The object's own upright frame (origin bottom-left, y up) mapped into user space. */
  function objectFrame(o, map, R) {
    const rot = o.rot || 0;
    const [nw, nh] = naturalSize(o);
    let ax, ay;
    switch (rot) {
      case 90: ax = o.x; ay = o.y; break;
      case 180: ax = o.x + o.w; ay = o.y; break;
      case 270: ax = o.x + o.w; ay = o.y + o.h; break;
      default: ax = o.x; ay = o.y + o.h;
    }
    const A = map(ax, ay);
    const theta = ((R - rot) % 360 + 360) % 360;
    const k = theta / 90;
    const c = [1, 0, -1, 0][k], s = [0, 1, 0, -1][k];
    return { nw, nh, theta, toUser: (cx, cy) => ({ x: A.x + cx * c - cy * s, y: A.y + cx * s + cy * c }) };
  }

  /** Smooth freehand stroke: quadratic curves through midpoints. Same algorithm on screen and in the PDF. */
  function smoothCommands(pts, sharp) {
    const cmds = [{ t: 'M', p: pts[0] }];
    if (pts.length === 1) { cmds.push({ t: 'L', p: pts[0] }); return cmds; }
    if (sharp || pts.length === 2) { for (let i = 1; i < pts.length; i++) cmds.push({ t: 'L', p: pts[i] }); return cmds; }
    for (let i = 1; i < pts.length - 1; i++) {
      const m = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2];
      cmds.push({ t: 'Q', c: pts[i], p: m });
    }
    cmds.push({ t: 'L', p: pts[pts.length - 1] });
    return cmds;
  }

  function inkWidth(o) {
    const [nw, nh] = naturalSize(o);
    return o.relWidth ? o.relWidth * Math.min(nw, nh) : o.width;
  }

  function hexToRgb(hex) {
    const n = parseInt((hex || '#000000').slice(1), 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }

  /* ---------- export ---------- */

  async function exportPdf(st, helpers) {
    try {
      return { bytes: await build(st, helpers, false), fallback: false };
    } catch (e) {
      console.error('Export failed, retrying with flattened pages', e);
      return { bytes: await build(st, helpers, true), fallback: true };
    }
  }

  function materialize(pg) {
    // Pages are re-parented when reordering: copy inherited attributes onto the page itself first.
    const node = pg.node;
    for (const k of ['MediaBox', 'CropBox', 'Resources', 'Rotate']) {
      const name = L.PDFName.of(k);
      if (!node.get(name)) {
        const v = node.getInheritableAttribute(name);
        if (v) node.set(name, v);
      }
    }
  }

  async function build(st, helpers, forceRaster) {
    const pages = st.pages;
    const hasSecure = p => st.objects.some(o => o.pageId === p.id && o.type === 'whiteout' && o.secure);

    // 1. Load every source that is still used.
    const srcDocs = new Map();
    if (!forceRaster) {
      for (const id of new Set(pages.filter(p => p.srcId).map(p => p.srcId))) {
        try {
          srcDocs.set(id, await L.PDFDocument.load(st.sources.get(id).bytes, { updateMetadata: false }));
        } catch (e) {
          console.warn('pdf-lib cannot edit source (encrypted or damaged) – pages will be flattened', e);
          srcDocs.set(id, null);
        }
      }
    }
    const kinds = pages.map(p => !p.srcId ? 'blank' : (forceRaster || !srcDocs.get(p.srcId) || hasSecure(p)) ? 'raster' : 'copy');

    // 2. Keep the original document structure (forms, bookmarks, metadata) when none of its pages were removed.
    let base = null, baseSrc = null;
    const firstCopy = pages.find((p, i) => kinds[i] === 'copy');
    if (firstCopy) {
      const doc = srcDocs.get(firstCopy.srcId);
      const used = pages.filter((p, i) => kinds[i] === 'copy' && p.srcId === firstCopy.srcId).map(p => p.index);
      const n = doc.getPageCount();
      if (used.length === n && new Set(used).size === n) { base = doc; baseSrc = firstCopy.srcId; }
    }
    if (!base) base = await L.PDFDocument.create();
    base.registerFontkit(window.fontkit);

    const pageObjs = new Array(pages.length);
    if (baseSrc) {
      const bp = base.getPages();
      pages.forEach((p, i) => { if (kinds[i] === 'copy' && p.srcId === baseSrc) pageObjs[i] = bp[p.index]; });
    }
    const groups = new Map();
    pages.forEach((p, i) => {
      if (kinds[i] === 'copy' && p.srcId !== baseSrc) {
        if (!groups.has(p.srcId)) groups.set(p.srcId, []);
        groups.get(p.srcId).push(i);
      }
    });
    for (const [id, idxs] of groups) {
      const copied = await base.copyPages(srcDocs.get(id), idxs.map(i => pages[i].index));
      idxs.forEach((pi, k) => { pageObjs[pi] = copied[k]; });
    }

    // 3. Assemble pages in the final order.
    const identity = baseSrc && pages.length === base.getPageCount() &&
      pages.every((p, i) => kinds[i] === 'copy' && p.srcId === baseSrc && p.index === i);
    const views = pages.map(p => p.view);
    if (!identity) {
      if (baseSrc) {
        pageObjs.forEach(pg => pg && materialize(pg));
        while (base.getPageCount() > 0) base.removePage(0);
      }
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        if (kinds[i] === 'copy') { base.addPage(pageObjs[i]); continue; }
        const [W, H] = viewSize(p);
        const pg = base.addPage([W, H]);
        pageObjs[i] = pg;
        views[i] = [0, 0, W, H];
        if (kinds[i] === 'raster') {
          const r = await helpers.rasterize(p);
          const img = await base.embedJpg(r);
          pg.drawImage(img, { x: 0, y: 0, width: W, height: H });
        }
      }
    }

    // 4. Draw the objects.
    const fontCache = new Map();
    const getFont = async (family, bold) => {
      const file = PE.fonts.fileFor(family, bold);
      if (!fontCache.has(file)) {
        const f = await base.embedFont(PE.fonts.bytes(file), { subset: false });
        // Text is already in visual order (see bidi.js) – stop fontkit from reversing Hebrew again.
        const fk = f.embedder && f.embedder.font;
        if (fk && !fk.__peLtr) {
          const layout = fk.layout.bind(fk);
          fk.layout = (s, feats, script, lang) => layout(s, feats, script, lang, 'ltr');
          fk.__peLtr = true;
        }
        fontCache.set(file, f);
      }
      return fontCache.get(file);
    };
    const imgCache = new Map();
    const getImage = async a => {
      if (!imgCache.has(a.id)) imgCache.set(a.id, a.type === 'jpg' ? await base.embedJpg(a.bytes) : await base.embedPng(a.bytes));
      return imgCache.get(a.id);
    };

    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const pg = pageObjs[i];
      const R = totalRot(p);
      pg.setRotation(L.degrees(R));
      const map = displayMapper(views[i], R);

      for (const o of st.objects) {
        if (o.pageId !== p.id) continue;
        if (o.type === 'text') {
          if (!o.text || !o.text.trim()) continue;
          const font = await getFont(o.font, o.bold);
          const m = helpers.metrics(o.font, o.bold);
          const size = o.size, lh = size * LINE_HEIGHT;
          const baseOff = (lh - (m.asc + m.desc) * size) / 2 + m.asc * size;
          const F = objectFrame(o, map, R);
          const [r, g, b] = hexToRgb(o.color);
          o.text.split('\n').forEach((line, li) => {
            if (!line.trim()) return;
            const vis = PE.bidi.toVisual(line.replace(/\t/g, '    '), o.dir);
            const width = font.widthOfTextAtSize(vis, size);
            const cx = o.dir === 'rtl' ? F.nw - width : 0;
            const cy = F.nh - (li * lh + baseOff);
            const P = F.toUser(cx, cy);
            pg.drawText(vis, { x: P.x, y: P.y, size, font, color: L.rgb(r, g, b), rotate: L.degrees(F.theta) });
          });
        } else if (o.type === 'image' || o.type === 'sign') {
          const a = st.assets.get(o.assetId);
          if (!a) continue;
          const img = await getImage(a);
          const F = objectFrame(o, map, R);
          const P = F.toUser(0, 0);
          pg.drawImage(img, { x: P.x, y: P.y, width: F.nw, height: F.nh, rotate: L.degrees(F.theta), opacity: o.opacity == null ? 1 : o.opacity });
        } else if (o.type === 'whiteout' || o.type === 'highlight') {
          const a = map(o.x, o.y), b = map(o.x + o.w, o.y + o.h);
          const [r, g, bl] = hexToRgb(o.color);
          pg.drawRectangle({
            x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
            color: L.rgb(r, g, bl), borderWidth: 0,
            blendMode: o.type === 'highlight' ? L.BlendMode.Multiply : undefined,
          });
        } else if (o.type === 'ink') {
          const F = objectFrame(o, map, R);
          const [r, g, b] = hexToRgb(o.color);
          const ops = [L.pushGraphicsState(), L.setStrokingRgbColor(r, g, b), L.setLineWidth(inkWidth(o)),
            L.setLineCap(L.LineCapStyle.Round), L.setLineJoin(L.LineJoinStyle.Round)];
          for (const stroke of o.strokes) {
            if (!stroke.length) continue;
            const pts = stroke.map(([px, py]) => { const u = F.toUser(px * F.nw, F.nh - py * F.nh); return [u.x, u.y]; });
            let cur = null;
            for (const c of smoothCommands(pts, o.sharp)) {
              if (c.t === 'M') ops.push(L.moveTo(c.p[0], c.p[1]));
              else if (c.t === 'L') ops.push(L.lineTo(c.p[0], c.p[1]));
              else {
                const c1 = [cur[0] + 2 / 3 * (c.c[0] - cur[0]), cur[1] + 2 / 3 * (c.c[1] - cur[1])];
                const c2 = [c.p[0] + 2 / 3 * (c.c[0] - c.p[0]), c.p[1] + 2 / 3 * (c.c[1] - c.p[1])];
                ops.push(L.appendBezierCurve(c1[0], c1[1], c2[0], c2[1], c.p[0], c.p[1]));
              }
              cur = c.p;
            }
            ops.push(L.stroke());
          }
          ops.push(L.popGraphicsState());
          pg.pushOperators(...ops);
        }
      }
    }

    base.setProducer('PDF Editor (pdf-lib)');
    base.setModificationDate(new Date());
    return await base.save();
  }

  window.PE = window.PE || {};
  window.PE.LINE_HEIGHT = LINE_HEIGHT;
  window.PE.geom = { viewSize, totalRot, dispSize, naturalSize, displayMapper, objectFrame, smoothCommands, inkWidth };
  window.PE.exportPdf = exportPdf;
})();
