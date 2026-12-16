/* ===== hc-silk.js — Silkscreen reference labels =====
   Each part's reference designator as it would be printed on the board: real size
   (mm text height), its own position next to the part, movable so labels never sit on
   top of each other (C17/C18) or on pads. Saved per component as
     c.silk = { dx, dy, rot, h, man, hide }   dx/dy = mm from the part centre (board frame)
   and exported to the KiCad board (3D tab) as each footprint's Reference text.

   Silkscreen on ⇄ Labels: showing the silkscreen hides the editor's floating ref/value
   labels and showing those labels turns the silkscreen view off.
   In Select: drag a label to move it · R over a label turns it 90° · Shift-drag ignores grid. */
"use strict";
const HCSilk = {
  boxes: [], drag: null, hover: null,
  KEY: "pcbreveng.silk",
  pref(){ try { return JSON.parse(localStorage.getItem(HCSilk.KEY) || "{}") || {}; } catch(e){ return {}; } },
  save(p){ try { localStorage.setItem(HCSilk.KEY, JSON.stringify(Object.assign(HCSilk.pref(), p))); } catch(e){} },
  on(){ return !!View.silk; },
  height(){ const h = +HCSilk.pref().h; return h > 0 ? h : 0.6; },     // mm (KiCad default ref text is 1 mm; 0.6 suits dense 0402/0603 boards)
  ppm(){ return State.pxPerMm > 0 ? State.pxPerMm : 10; },
  parts(){ return State.components.filter(c => c.side === "front" || c.side === "back"); },

  /* text box in world px for a part with its current/candidate silk */
  measure: (() => { let cv; return (txt, hpx) => { cv = cv || document.createElement("canvas").getContext("2d"); cv.font = "600 100px Segoe UI, sans-serif"; return cv.measureText(txt).width / 100 * hpx * 1.0; }; })(),
  box(c, s){
    s = s || c.silk; const k = HCSilk.ppm(), h = (s.h || HCSilk.height()) * k, w = HCSilk.measure(c.ref, h);
    const x = c.x + s.dx * k, y = c.y + s.dy * k, vert = (s.rot || 0) % 180 !== 0;
    const bw = (vert ? h : w) / 2, bh = (vert ? w : h) / 2;
    return { x0: x - bw, y0: y - bh, x1: x + bw, y1: y + bh, x, y };
  },
  bodyBox(c){
    const fp = compFootprint(c), s = (c.scale || 1) * HCSilk.ppm(), a = (c.rot || 0) * Math.PI / 180;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const ext = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
    const bw = fp.body.w / 2 * s, bh = fp.body.h / 2 * s, ca = Math.abs(Math.cos(a)), sa = Math.abs(Math.sin(a));
    ext(c.x - (ca * bw + sa * bh), c.y - (sa * bw + ca * bh)); ext(c.x + (ca * bw + sa * bh), c.y + (sa * bw + ca * bh));
    fp.pins.forEach(f => { const q = pinWorldPos(c, f), r = Math.max(f.w, f.h) * s / 2; ext(q.x - r, q.y - r); ext(q.x + r, q.y + r); });
    return { x0, y0, x1, y1 };
  },

  /* Place every label not moved by hand: try spots around the part, keep the one that
     overlaps the least other labels / pads / bodies on that side. */
  autoPlace(all){
    const k = HCSilk.ppm(), H = HCSilk.height(), gap = 0.25 * k;
    const parts = HCSilk.parts();
    const bodies = new Map(parts.map(c => [c.id, HCSilk.bodyBox(c)]));
    const ov = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
    const placed = parts.filter(c => c.silk && c.silk.man && !all).map(c => ({ side: c.side, b: HCSilk.box(c) }));
    const order = parts.filter(c => all || !c.silk || !c.silk.man)
      .sort((a, b) => (bodies.get(b.id).x1 - bodies.get(b.id).x0) * (bodies.get(b.id).y1 - bodies.get(b.id).y0) - (bodies.get(a.id).x1 - bodies.get(a.id).x0) * (bodies.get(a.id).y1 - bodies.get(a.id).y0));
    for (const c of order){
      const B = bodies.get(c.id), h = H * k, w = HCSilk.measure(c.ref, h);
      const cands = [];
      for (const [rot, g] of [[0, gap], [90, gap], [0, gap + h], [90, gap + h]]){
        const hw = (rot ? h : w) / 2, hh = (rot ? w : h) / 2, cx = (B.x0 + B.x1) / 2, cy = (B.y0 + B.y1) / 2, gap = g;
        cands.push([cx, B.y0 - gap - hh, rot], [cx, B.y1 + gap + hh, rot], [B.x0 - gap - hw, cy, rot], [B.x1 + gap + hw, cy, rot],
                   [B.x0 - gap - hw, B.y0 - gap - hh, rot], [B.x1 + gap + hw, B.y0 - gap - hh, rot],
                   [B.x0 - gap - hw, B.y1 + gap + hh, rot], [B.x1 + gap + hw, B.y1 + gap + hh, rot]);
      }
      let best = null;
      cands.forEach(([x, y, rot], i) => {
        const s = { dx: (x - c.x) / k, dy: (y - c.y) / k, rot, h: H };
        const b = HCSilk.box(c, s);
        let cost = i * 0.01 * h * h + (rot ? 0.3 * h * h : 0);            // prefer close, above, horizontal
        for (const p of placed) if (p.side === c.side) cost += 4 * ov(b, p.b);
        for (const o of parts) if (o.side === c.side) cost += 2 * ov(b, bodies.get(o.id));
        if (!best || cost < best.cost) best = { cost, s, b };
      });
      c.silk = Object.assign({}, c.silk || {}, best.s, { man: false });
      placed.push({ side: c.side, b: best.b });
    }
  },
  ensure(){ if (HCSilk.parts().some(c => !c.silk)) HCSilk.autoPlace(false); },

  /* ---------- view ---------- */
  setOn(v){
    View.silk = !!v; HCSilk.save({ on: View.silk });
    const s = document.getElementById("chk-silk"); if (s) s.checked = View.silk;
    if (View.silk){ HCSilk.ensure(); if (!View.hideLabels) toggleHideLabels(); }
    else if (View.hideLabels) toggleHideLabels();
    requestRender();
  },
  overlay(ctx){
    HCSilk.boxes = [];
    if (!View.silk || View.hideComponents) return;
    HCSilk.ensure();
    const side = effDrawSide(), z = View.zoom, k = HCSilk.ppm(), col = HCSilk.pref().color || "#f4f4f0";
    ctx.save(); ctx.setTransform(View.dpr, 0, 0, View.dpr, 0, 0);
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const c of HCSilk.parts()){
      const s = c.silk; if (!s || s.hide) continue;
      const near = c.side === side, hpx = (s.h || HCSilk.height()) * k * z;
      if (hpx < 3) continue;
      const b = HCSilk.box(c), p = worldToScreen(b.x, b.y);
      ctx.save(); ctx.translate(p.x, p.y); if ((s.rot || 0) % 360) ctx.rotate(-(s.rot) * Math.PI / 180);
      ctx.font = "600 " + hpx.toFixed(1) + "px Segoe UI, sans-serif";
      ctx.globalAlpha = near ? 1 : 0.28;
      ctx.lineWidth = Math.max(1.5, hpx * 0.18); ctx.strokeStyle = "rgba(0,0,0,.75)"; ctx.strokeText(c.ref, 0, 0);
      ctx.fillStyle = (HCSilk.hover === c || HCSilk.drag && HCSilk.drag.c === c) ? "#ffe066" : col; ctx.fillText(c.ref, 0, 0);
      ctx.restore();
      if (near){ const a = worldToScreen(b.x0, b.y0), d = worldToScreen(b.x1, b.y1);
        HCSilk.boxes.push({ c, x0: Math.min(a.x, d.x) - 2, y0: Math.min(a.y, d.y) - 2, x1: Math.max(a.x, d.x) + 2, y1: Math.max(a.y, d.y) + 2 }); }
    }
    ctx.restore();
  },
  hit(pt){ for (let i = HCSilk.boxes.length - 1; i >= 0; i--){ const b = HCSilk.boxes[i]; if (pt.x >= b.x0 && pt.x <= b.x1 && pt.y >= b.y0 && pt.y <= b.y1) return b.c; } return null; },

  /* ---------- pointer (Select tool) ---------- */
  down(e){
    if (!View.silk || Tools.name !== "select" || e.button !== 0 || Keys.space) return;
    const pt = canvasPoint(e), c = HCSilk.hit(pt); if (!c) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (typeof mpDenied === "function" && mpDenied("editComps", "move silkscreen")) return;
    pushUndo("move silkscreen " + c.ref);
    const w = screenToWorld(pt.x, pt.y);
    HCSilk.drag = { c, wx: w.x, wy: w.y, dx: c.silk.dx, dy: c.silk.dy, moved: false };
    try { View.canvas.setPointerCapture(e.pointerId); } catch(_){}
  },
  move(e){
    if (!View.silk) return;
    const pt = canvasPoint(e);
    const d = HCSilk.drag;
    if (!d){
      if (Tools.name !== "select") return;
      const h = HCSilk.hit(pt); if (h !== HCSilk.hover){ HCSilk.hover = h; requestRender(); }
      if (h){ View.canvas.style.cursor = "move"; UI.setStatusPad && UI.setStatusPad("Silkscreen " + h.ref + " · drag to move · R turns it 90°"); }
      return;
    }
    e.stopImmediatePropagation();
    const w = screenToWorld(pt.x, pt.y), k = HCSilk.ppm();
    let dx = d.dx + (w.x - d.wx) / k, dy = d.dy + (w.y - d.wy) / k;
    if (!e.shiftKey){ dx = Math.round(dx * 20) / 20; dy = Math.round(dy * 20) / 20; }      // 0.05 mm grid
    d.moved = d.moved || Math.hypot(w.x - d.wx, w.y - d.wy) * View.zoom > 3;
    d.c.silk.dx = dx; d.c.silk.dy = dy; d.c.silk.man = true;
    requestRender();
  },
  up(e){
    const d = HCSilk.drag; if (!d) return;
    e.stopImmediatePropagation(); HCSilk.drag = null;
    if (!d.moved){ cancelUndo(); d.c.silk.dx = d.dx; d.c.silk.dy = d.dy; UI.select({ type: "comp", comp: d.c }); }
    else markDirty();
    requestRender();
  },
  rotate(c){
    pushUndo("rotate silkscreen " + c.ref);
    c.silk.rot = ((c.silk.rot || 0) + 90) % 180; c.silk.man = true; markDirty(); requestRender();
  },
  setHeight(h){
    h = Math.max(0.3, Math.min(3, +h || 0.8)); HCSilk.save({ h });
    pushUndo("silkscreen size");
    for (const c of HCSilk.parts()) if (c.silk) c.silk.h = h;
    HCSilk.autoPlace(false);                                    // re-fit the labels nobody moved by hand
    markDirty(); requestRender();
  },

  /* KiCad export: absolute mm position, angle, height, hidden */
  exportOf(c){
    if (!c.silk) return null;
    const k = HCSilk.ppm(), s = c.silk;
    return [+((c.x / k) + s.dx).toFixed(4), +((c.y / k) + s.dy).toFixed(4), s.rot || 0, s.h || HCSilk.height(), !!s.hide];
  },

  install(){
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => HCSilk.down(e), true);
    window.addEventListener("pointermove", e => HCSilk.move(e), true);
    window.addEventListener("pointerup", e => HCSilk.up(e), true);
    window.addEventListener("keydown", e => {
      const t = e.target; if (!View.silk || !HCSilk.hover || (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName))) return;
      if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey){ e.preventDefault(); e.stopImmediatePropagation(); HCSilk.rotate(HCSilk.hover); }
    }, true);
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){ const r = dw.apply(this, arguments); try { HCSilk.overlay(ctx); } catch(e){ console.warn(e); } return r; };
    const chk = document.getElementById("chk-silk"), size = document.getElementById("silk-size"), auto = document.getElementById("silk-auto");
    if (chk) chk.addEventListener("change", () => HCSilk.setOn(chk.checked));
    if (size){ size.value = HCSilk.height(); size.addEventListener("change", () => HCSilk.setHeight(size.value)); }
    if (auto) auto.addEventListener("click", e => {
      pushUndo("auto-place silkscreen"); HCSilk.autoPlace(e.shiftKey); markDirty(); if (!View.silk) HCSilk.setOn(true); requestRender();
      UI.toast(e.shiftKey ? "All silkscreen labels re-placed (hand-moved ones too) — undoable" : "Silkscreen labels placed; hand-moved ones kept (Shift-click re-places those too) — undoable");
    });
    // showing the editor's own labels turns the silkscreen view off (and the reverse in setOn)
    const hl = document.getElementById("chk-hidelabels");
    if (hl) hl.addEventListener("change", () => { if (!hl.checked && View.silk){ View.silk = false; HCSilk.save({ on: false }); if (chk) chk.checked = false; requestRender(); } });
    if (HCSilk.pref().on) setTimeout(() => HCSilk.setOn(true), 0);
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCSilk.install());
else HCSilk.install();
