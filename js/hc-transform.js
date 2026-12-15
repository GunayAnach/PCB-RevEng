/* ===== hc-transform.js — HouseControl fork: free transform of an image layer =====
   "Transform" (Image layers toolbar) puts 9 handles on the ACTIVE photo:
     • 4 corners  — drag freely (perspective / skew); Shift = scale proportionally from
                    the opposite corner
     • 4 edge mids — drag the whole edge (stretch / skew that side)
     • interior    — drag anywhere inside the frame to move the whole photo
   Click a handle, then arrow keys nudge it 1 screen px (Shift = 10). Live preview while
   dragging; Enter / Apply saves placement (and only changed shapes bake new pixels).
   Esc / Cancel puts everything back. Ctrl+Z undoes an applied transform.
   Use it to line photo features up with vias, pads or components already on the board. */
"use strict";
const HCXf = {
  s: null,      // {layer, w, h, src:[4], dst:[4], sel, drag, prev:{c,x0,y0,k}, dirty}

  /* ---------- geometry ---------- */
  srcCorners(w, h){ return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }]; },
  toWorld(l, x, y){ const L = layerLinear(l), u = x - l.img.width / 2, v = y - l.img.height / 2;
    return { x: l.tx + L.a * u + L.c * v, y: l.ty + L.b * u + L.d * v }; },
  H(){ const s = HCXf.s; return solveHomography(s.src, s.dst); },
  translation(s){
    const dx = s.dst[0].x - s.original[0].x, dy = s.dst[0].y - s.original[0].y;
    return s.dst.every((p, i) => Math.abs(p.x - s.original[i].x - dx) < 1e-7 &&
      Math.abs(p.y - s.original[i].y - dy) < 1e-7) ? {dx, dy} : null;
  },
  valid(s){
    return State.layers.includes(s.layer) && s.layer.img === s.image && !s.layer.locked &&
      !mpRightBlocked("layerTools") && !View.split &&
      s.src.every((p, i) => {
        const q = HCXf.toWorld(s.layer, p.x, p.y);
        return q.x === s.original[i].x && q.y === s.original[i].y;
      });
  },
  handles(){
    const d = HCXf.s.dst, mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const out = d.map((p, i) => ({ kind: "corner", i, x: p.x, y: p.y }));
    for (let i = 0; i < 4; i++){ const m = mid(d[i], d[(i + 1) % 4]); out.push({ kind: "edge", i, x: m.x, y: m.y }); }
    const c = { x: (d[0].x + d[1].x + d[2].x + d[3].x) / 4, y: (d[0].y + d[1].y + d[2].y + d[3].y) / 4 };
    out.push({ kind: "move", i: -1, x: c.x, y: c.y });
    return out;
  },
  convex(d){
    let sgn = 0;
    for (let i = 0; i < 4; i++){
      const a = d[i], b = d[(i + 1) % 4], c = d[(i + 2) % 4];
      const z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(z) < 1e-6) return false;
      if (!sgn) sgn = Math.sign(z); else if (Math.sign(z) !== sgn) return false;
    }
    return true;
  },

  /* ---------- start / stop ---------- */
  start(){
    if (HCXf.s){ HCXf.cancel(); return; }
    if (mpBlockImageOp()) return;
    if (View.split){ UI.toast("Switch to the single canvas before using Transform"); return; }
    const l = UI.activeLayer && UI.activeLayer();
    if (!l || !l.img){ UI.toast("Select a photo layer first (click it in Image layers)"); return; }
    if (l.locked){ UI.toast("Unlock the layer first"); return; }
    if (!l.visible || !l.opacity){ UI.toast("Show the photo layer before transforming it"); return; }
    const w = l.img.width, h = l.img.height;
    if (!w || !h) return;
    const src = HCXf.srcCorners(w, h);
    const original = src.map(p => HCXf.toWorld(l, p.x, p.y));
    if (!HCXf.convex(original)){ UI.toast("The selected layer has an invalid shape"); return; }
    if (typeof HCBoard !== "undefined" && HCBoard.edit) HCBoard.stop();
    updatePane({x: 0});
    const screen = original.map(p => worldToScreen(p.x, p.y));
    if (screen.some(p => p.x < 14 || p.y < 14 || p.x > View.width - 14 || p.y > View.height - 14)){
      const xs = original.map(p => p.x), ys = original.map(p => p.y);
      const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys);
      View.zoom = Math.min(View.zoom, Math.max(1, View.width - 72) / (x1 - x0), Math.max(1, View.height - 72) / (y1 - y0));
      View.panX = View.width / 2 - (x0 + x1) / 2 * View.zoom * (View.flip ? -1 : 1);
      View.panY = View.height / 2 - (y0 + y1) / 2 * View.zoom;
    }
    HCXf.s = { layer: l, image: l.img, w, h, src, original, dst: original.map(p => ({...p})), sel: null, drag: null, prev: null, dirty: false };
    HCXf.ui(true); HCXf.render();
    UI.toast("Transform: drag inside the photo to move it, or use the handles to reshape it.");
  },
  cancel(){ HCXf.s = null; HCXf.ui(false); requestRender(); },
  reset(){ const s = HCXf.s; if (!s || s.busy) return; s.dst = s.original.map(p => ({...p})); s.prev = null; s.dirty = false; requestRender(); },

  async apply(){
    const s = HCXf.s; if (!s || s.busy || s.drag) return;
    if (!HCXf.valid(s)){ HCXf.cancel(); UI.toast("Photo changed — reopen Transform"); return; }
    if (s.dst.every((p, i) => p.x === s.original[i].x && p.y === s.original[i].y)){ HCXf.cancel(); return; }
    const l = s.layer;
    const move = HCXf.translation(s);
    if (move){
      pushUndo("move photo " + l.name);
      l.tx += move.dx; l.ty += move.dy;
      markDirty();
      HCXf.cancel(); UI.refreshLayerList(); UI.toast("Moved “" + l.name + "”. Ctrl+Z undoes.");
      return;
    }
    const h = HCXf.H(); if (!h){ UI.toast("Corners are degenerate — reset and try again"); return; }
    const xs = s.dst.map(p => p.x), ys = s.dst.map(p => p.y);
    const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys);
    // keep roughly the photo's own resolution (px per world unit), capped for memory
    const area = (pts) => Math.abs(pts.reduce((a, p, i) => { const q = pts[(i + 1) % 4]; return a + p.x * q.y - q.x * p.y; }, 0)) / 2;
    let k = Math.sqrt(area(s.src) / Math.max(1e-6, area(s.dst)));
    k = Math.min(k, 8000 / Math.max(x1 - x0, y1 - y0), Math.sqrt(15e6 / ((x1 - x0) * (y1 - y0))));
    const W = Math.max(2, Math.ceil((x1 - x0) * k)), Ht = Math.max(2, Math.ceil((y1 - y0) * k));
    // src px → out px  =  S(k) · T(-x0,-y0) · H(src → world)
    const Hs = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], h[8]]];
    const Hout = [
      [k * (Hs[0][0] - x0 * Hs[2][0]), k * (Hs[0][1] - x0 * Hs[2][1]), k * (Hs[0][2] - x0 * Hs[2][2])],
      [k * (Hs[1][0] - y0 * Hs[2][0]), k * (Hs[1][1] - y0 * Hs[2][1]), k * (Hs[1][2] - y0 * Hs[2][2])],
      [Hs[2][0], Hs[2][1], Hs[2][2]]];
    const btn = document.getElementById("hcxf-apply"); if (btn){ btn.disabled = true; btn.textContent = "Applying…"; }
    s.busy = true;
    try {
      // Upload browser-oriented pixels; PNG also preserves transparency on a second transform.
      const f = Math.min(1, Math.sqrt(15e6 / (s.w * s.h)));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(s.w * f)); c.height = Math.max(1, Math.round(s.h * f));
      c.getContext("2d").drawImage(s.image, 0, 0, c.width, c.height);
      for (const row of Hout){ row[0] *= s.w / c.width; row[1] *= s.h / c.height; }
      const src = await new Promise(resolve => c.toBlob(resolve, "image/png"));
      if (!src) throw new Error("could not read the photo pixels");
      const fd = new FormData();
      fd.append("image", src, "layer.png"); fd.append("H", JSON.stringify(Hout));
      fd.append("width", String(W)); fd.append("height", String(Ht)); fd.append("alpha", "1");
      const r = await fetch("/api/warp", { method: "POST", body: fd, signal: AbortSignal.timeout(90000) });
      if (!r.ok) throw new Error((await r.text()).slice(0, 160));
      const blob = await r.blob();
      if (blob.type !== "image/png") throw new Error("server did not return a transparent image");
      const dataURL = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataURL; });
      if (HCXf.s !== s) return;
      if (!HCXf.valid(s)){ HCXf.cancel(); UI.toast("Photo changed while applying — reopen Transform"); return; }
      pushUndo("transform " + l.name);
      l.img = img; l.dataURL = dataURL; l.url = null;
      l.tiles = (typeof ImageTiles !== "undefined" && ImageTiles.shouldTile(img)) ? ImageTiles.build(img) : null;
      commitLayerImage(l);
      l.warp = null; l.rot = 0; l.mirror = false; l.scale = 1 / k;
      l.tx = x0 + W / (2 * k); l.ty = y0 + Ht / (2 * k);
      if (typeof markImagesDirty === "function") markImagesDirty();
      if (typeof markDirty === "function") markDirty();
      HCXf.cancel(); UI.refreshLayerList(); UI.toast("Transform applied to “" + l.name + "”. Ctrl+Z undoes.");
    } catch(e){
      if (HCXf.s !== s) return;
      UI.toast("Transform failed: " + (e.message || e));
      if (btn){ btn.disabled = false; btn.textContent = "Apply"; }
    } finally {
      s.busy = false;
    }
  },

  /* ---------- preview: warp the photo into a world-frame canvas with a triangle mesh ---------- */
  render(){
    const s = HCXf.s; if (!s) return;
    if (s.dirty){
      s.dirty = false;
      if (HCXf.translation(s)){ s.prev = null; requestRender(); return; }
      const h = HCXf.H();
      if (h && HCXf.convex(s.dst)){
        const xs = s.dst.map(p => p.x), ys = s.dst.map(p => p.y);
        const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys);
        const k = Math.min(1600 / Math.max(x1 - x0, y1 - y0), 2);
        const c = (s.prev && s.prev.c) || document.createElement("canvas");
        c.width = Math.max(2, Math.ceil((x1 - x0) * k)); c.height = Math.max(2, Math.ceil((y1 - y0) * k));
        const g = c.getContext("2d"); g.clearRect(0, 0, c.width, c.height);
        const N = 12, img = s.layer.img;
        const P = (u, v) => { const w = _applyH(h, u, v); return { x: (w.x - x0) * k, y: (w.y - y0) * k }; };
        const tri = (s0, s1, s2, d0, d1, d2) => {
          g.save();
          // grow the clip triangle ~0.6 px so neighbouring triangles don't leave seams
          const cx = (d0.x + d1.x + d2.x) / 3, cy = (d0.y + d1.y + d2.y) / 3, gr = (p) => {
            const dx = p.x - cx, dy = p.y - cy, l = Math.hypot(dx, dy) || 1; return { x: p.x + dx / l * 0.6, y: p.y + dy / l * 0.6 }; };
          const e0 = gr(d0), e1 = gr(d1), e2 = gr(d2);
          g.beginPath(); g.moveTo(e0.x, e0.y); g.lineTo(e1.x, e1.y); g.lineTo(e2.x, e2.y); g.closePath(); g.clip();
          // affine that maps s0,s1,s2 → d0,d1,d2
          const den = (s1.x - s0.x) * (s2.y - s0.y) - (s2.x - s0.x) * (s1.y - s0.y);
          if (Math.abs(den) < 1e-9){ g.restore(); return; }
          const a = ((d1.x - d0.x) * (s2.y - s0.y) - (d2.x - d0.x) * (s1.y - s0.y)) / den;
          const b = ((d1.y - d0.y) * (s2.y - s0.y) - (d2.y - d0.y) * (s1.y - s0.y)) / den;
          const cc = ((d2.x - d0.x) * (s1.x - s0.x) - (d1.x - d0.x) * (s2.x - s0.x)) / den;
          const d = ((d2.y - d0.y) * (s1.x - s0.x) - (d1.y - d0.y) * (s2.x - s0.x)) / den;
          g.setTransform(a, b, cc, d, d0.x - a * s0.x - cc * s0.y, d0.y - b * s0.x - d * s0.y);
          g.drawImage(img, 0, 0);
          g.restore();
        };
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++){
          const u0 = s.w * i / N, u1 = s.w * (i + 1) / N, v0 = s.h * j / N, v1 = s.h * (j + 1) / N;
          const A = { x: u0, y: v0 }, B = { x: u1, y: v0 }, C = { x: u1, y: v1 }, D = { x: u0, y: v1 };
          const a = P(u0, v0), b = P(u1, v0), cq = P(u1, v1), d = P(u0, v1);
          tri(A, B, C, a, b, cq); tri(A, C, D, a, cq, d);
        }
        s.prev = { c, x0, y0, k };
      }
    }
    requestRender();
  },

  /* draw: swap the layer's bitmap/transform for the preview during the image pass only */
  wrapDraw(){
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){
      const s = HCXf.s;
      if (!s || !HCXf.valid(s)) return dw.apply(this, arguments);
      if (!s.prev){
        const l = s.layer, x = l.tx, y = l.ty, move = HCXf.translation(s);
        if (move){ l.tx += move.dx; l.ty += move.dy; }
        let result;
        try { result = dw.apply(this, arguments); } finally { l.tx = x; l.ty = y; }
        HCXf.overlay(ctx); return result;
      }
      const l = s.layer, keep = { img: l.img, tiles: l.tiles, tx: l.tx, ty: l.ty, scale: l.scale, rot: l.rot, mirror: l.mirror, warp: l.warp };
      const p = s.prev;
      Object.assign(l, { img: p.c, tiles: null, tx: p.x0 + p.c.width / (2 * p.k), ty: p.y0 + p.c.height / (2 * p.k),
                         scale: 1 / p.k, rot: 0, mirror: false, warp: null });
      let r;
      try { r = dw.apply(this, arguments); } finally { Object.assign(l, keep); }
      HCXf.overlay(ctx);
      return r;
    };
  },
  overlay(ctx){
    const s = HCXf.s; if (!s) return;
    const z = View.zoom, fx = View.flip ? -1 : 1, d = s.dst;
    ctx.save(); ctx.translate(View.panX + (View._paneDX || 0), View.panY); ctx.scale(z * fx, z);
    ctx.strokeStyle = "#2ee6ff"; ctx.lineWidth = 1.5 / z; ctx.setLineDash([6 / z, 4 / z]);
    ctx.beginPath(); d.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.closePath(); ctx.stroke();
    ctx.setLineDash([]);
    for (const hd of HCXf.handles()){
      const sel = s.sel && s.sel.kind === hd.kind && s.sel.i === hd.i, r = (hd.kind === "corner" ? 7 : 5.5) / z;
      ctx.fillStyle = sel ? "#ff3df2" : hd.kind === "move" ? "#ffffff" : "#2ee6ff"; ctx.strokeStyle = "#000"; ctx.lineWidth = 1.2 / z;
      ctx.beginPath();
      if (hd.kind === "move"){ ctx.arc(hd.x, hd.y, r, 0, 7); ctx.moveTo(hd.x - 2 * r, hd.y); ctx.lineTo(hd.x + 2 * r, hd.y); ctx.moveTo(hd.x, hd.y - 2 * r); ctx.lineTo(hd.x, hd.y + 2 * r); }
      else ctx.rect(hd.x - r, hd.y - r, 2 * r, 2 * r);
      ctx.fill(); ctx.stroke();
      if (hd.kind === "corner"){   // crosshair in the corner handle for precise placement on a via
        ctx.strokeStyle = "#000"; ctx.lineWidth = 1 / z; ctx.beginPath();
        ctx.moveTo(hd.x - r, hd.y); ctx.lineTo(hd.x + r, hd.y); ctx.moveTo(hd.x, hd.y - r); ctx.lineTo(hd.x, hd.y + r); ctx.stroke();
      }
    }
    ctx.restore();
  },

  /* ---------- interaction ---------- */
  hit(w){
    const tol = 10 / View.zoom;
    let best = null;
    for (const hd of HCXf.handles()){ const d = Math.hypot(hd.x - w.x, hd.y - w.y); if (d < tol && (!best || d < best.d)) best = { ...hd, d }; }
    if (best) return best;
    const d = HCXf.s.dst;
    let positive = false, negative = false;
    for (let i = 0; i < 4; i++){
      const a = d[i], b = d[(i + 1) % 4];
      const cross = (b.x - a.x) * (w.y - a.y) - (b.y - a.y) * (w.x - a.x);
      positive ||= cross > 0; negative ||= cross < 0;
      if (positive && negative) return null;
    }
    return {kind: "move", i: -1};
  },
  moveHandle(sel, dx, dy, shift){
    const s = HCXf.s, d = (sel.base || s.dst).map(p => ({...p}));
    if (sel.kind === "move") d.forEach(p => { p.x += dx; p.y += dy; });
    else if (sel.kind === "edge"){ for (const i of [sel.i, (sel.i + 1) % 4]){ d[i].x += dx; d[i].y += dy; } }
    else if (shift && sel.base){
      // proportional scale about the opposite corner (from the shape at drag start)
      const o = sel.base[(sel.i + 2) % 4], c0 = sel.base[sel.i];
      const cur = { x: c0.x + dx, y: c0.y + dy };
      const v0x = c0.x - o.x, v0y = c0.y - o.y, f = ((cur.x - o.x) * v0x + (cur.y - o.y) * v0y) / (v0x * v0x + v0y * v0y || 1);
      if (f <= 0) return;
      sel.base.forEach((p, i) => { d[i].x = o.x + (p.x - o.x) * f; d[i].y = o.y + (p.y - o.y) * f; });
    } else { d[sel.i].x += dx; d[sel.i].y += dy; }
    if (!HCXf.convex(d)) return;
    s.dst = d;
    s.dirty = true;
  },
  install(){
    HCXf.wrapDraw();
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    const W = (e) => { const pt = canvasPoint(e); return screenToWorld(pt.x, pt.y); };
    host.addEventListener("pointerdown", e => {
      const s = HCXf.s; if (!s || e.button !== 0 || (typeof Keys !== "undefined" && Keys.space)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (s.busy || s.drag || !HCXf.valid(s)) return;
      const w = W(e), h = HCXf.hit(w);
      if (!h) return;
      s.sel = { kind: h.kind, i: h.i };
      s.drag = { id: e.pointerId, base: s.dst.map(p => ({...p})), start: w };
      requestRender();
    }, true);
    window.addEventListener("pointermove", e => {
      const s = HCXf.s; if (!s || s.drag?.id !== e.pointerId) return;
      e.stopImmediatePropagation();
      const w = W(e);
      HCXf.moveHandle({ ...s.sel, base: s.drag.base }, w.x - s.drag.start.x, w.y - s.drag.start.y, e.shiftKey);
      if (!s._raf){ s._raf = requestAnimationFrame(() => { s._raf = 0; HCXf.render(); }); }
    }, true);
    const release = e => { const s = HCXf.s; if (s?.drag?.id === e.pointerId){ s.drag = null; e.stopImmediatePropagation(); HCXf.render(); } };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("keydown", e => {
      const s = HCXf.s; if (!s) return;
      const t = e.target; if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      if (e.key === "Escape"){ e.preventDefault(); e.stopImmediatePropagation(); HCXf.cancel(); return; }
      if (e.key === "Enter"){ e.preventDefault(); e.stopImmediatePropagation(); HCXf.apply(); return; }
      const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (dir && s.sel && !s.busy && !s.drag){
        e.preventDefault(); e.stopImmediatePropagation();
        const st = (e.shiftKey ? 10 : 1) / View.zoom;
        HCXf.moveHandle(s.sel, dir[0] * st * (View.flip ? -1 : 1), dir[1] * st, false); HCXf.render();
      }
    }, true);
    // toolbar button + action bar
    const deskew = document.getElementById("btn-deskew");
    if (deskew && !document.getElementById("btn-hcxf")){
      const b = document.createElement("button");
      b.id = "btn-hcxf"; b.textContent = "Transform";
      b.title = "Drag anywhere inside the active photo to move it. Corners skew; edge handles stretch. Shift-drag a corner to scale proportionally. Arrow keys nudge. Enter applies, Esc cancels.";
      b.addEventListener("click", () => HCXf.start());
      deskew.parentNode.insertBefore(b, deskew.nextSibling);
      const bar = document.createElement("div");
      bar.id = "hcxf-bar"; bar.hidden = true;
      bar.style.cssText = "display:none;gap:4px;align-items:center;flex-wrap:wrap;padding:6px;margin:4px 0;border:1px solid #2ee6ff;border-radius:6px;font-size:11px";
      bar.innerHTML = '<b style="color:#2ee6ff">Transform</b><span id="hcxf-name" style="opacity:.8"></span>' +
        '<button type="button" id="hcxf-apply">Apply</button><button type="button" id="hcxf-reset">Reset</button><button type="button" id="hcxf-cancel">Cancel</button>' +
        '<div style="width:100%;opacity:.75">Drag inside photo to move · corners skew · edges stretch · Shift + corner scales · arrows nudge</div>';
      const list = document.getElementById("layer-list");
      list.parentNode.insertBefore(bar, list);
      bar.querySelector("#hcxf-apply").onclick = () => HCXf.apply();
      bar.querySelector("#hcxf-reset").onclick = () => HCXf.reset();
      bar.querySelector("#hcxf-cancel").onclick = () => HCXf.cancel();
      HCXf.ui(false);
    }
    const section = document.getElementById("image-layer-section");
    if (section){
      const pref = "pcbreveng.imageLayersOpen";
      try { section.open = localStorage.getItem(pref) !== "false"; } catch(e){}
      section.addEventListener("toggle", () => {
        if (!section.open && HCXf.s) HCXf.cancel();
        try { localStorage.setItem(pref, String(section.open)); } catch(e){}
      });
    }
  },
  ui(on){
    const bar = document.getElementById("hcxf-bar"), b = document.getElementById("btn-hcxf");
    if (bar){ bar.hidden = !on; bar.style.display = on ? "flex" : "none"; const n = bar.querySelector("#hcxf-name"); if (n) n.textContent = on ? HCXf.s.layer.name : "";
      const a = bar.querySelector("#hcxf-apply"); if (a){ a.disabled = false; a.textContent = "Apply"; } }
    if (b) b.classList.toggle("active", !!on);
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCXf.install());
else HCXf.install();
