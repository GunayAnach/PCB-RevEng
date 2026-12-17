/* ===== hc-pen.js — Copper pen: hand-painted copper planes =====
   Like an etch-resist marker: paint where copper should STAY. What you paint is a
   PLANE, not traces: one merged copper area per net and side, stored with the pours
   (State.hcPours entry { id, side, netId, pen:true, shapes:[…], pts:[] }) and exported
   to KiCad as a filled copper zone of that net (ground / power / antenna plane).

   shapes:  ["s", w, pts]  painted stroke (round ends, width w px)
            ["p", pts]     filled polygon (Ctrl-click points)
            ["e", w, pts]  erased stroke (Alt-drag)      ["x", pts] erased polygon (Ctrl+Alt clicks)

   · Drag: paint. The area takes the net of the copper it lands on.
   · Ctrl + clicks: 1st = start, 2nd = line, 3rd = filled triangle, 4th = quad…
     a click outside grows the shape to that point, a click INSIDE notches it in
     (cuts that space off). Releasing Ctrl fills it. Esc cancels.
   · Alt + drag (or Ctrl+Alt clicks) erases from the planes on this side.
   · A same-net trace the paint covers is absorbed into the plane (one copper area).
   · Touching copper of two different nets is refused with an error; the clash flashes.
   · Each stroke / polygon is one undo step. Size: slider or [ / ]. */
"use strict";
const HCPlane = {
  planes(side){ HCBoard.ensure(); return State.hcPours.filter(p => p.pen && Array.isArray(p.shapes) && (!side || p.side === side)); },
  of(side, netId, make){
    let pl = HCPlane.planes(side).find(p => p.netId === netId);
    if (!pl && make){ pl = { id: nextId(), side, netId, pen: true, shapes: [], pts: [] }; State.hcPours.push(pl); }
    return pl;
  },
  inPoly(pts, x, y){ let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++){ const a = pts[i], b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c; } return c; },
  segsOf(pts, closed){ const s = []; for (let i = 0; i < pts.length - 1; i++) s.push([pts[i], pts[i + 1]]);
    if (closed && pts.length > 2) s.push([pts[pts.length - 1], pts[0]]); if (pts.length === 1) s.push([pts[0], pts[0]]); return s; },
  /* does the plane's copper reach within r of point (x,y)? (later erasures win) */
  coversPt(pl, x, y, r){
    let on = false;
    for (const sh of pl.shapes){
      const er = sh[0] === "e" || sh[0] === "x";
      const pts = (sh[0] === "s" || sh[0] === "e") ? sh[2] : sh[1];
      const hit = (sh[0] === "s" || sh[0] === "e") ? HCPlane.segsOf(pts).some(([a, b]) => distToSeg(x, y, a, b) <= sh[1] / 2 + (er ? -r : r))
                : (er ? HCPlane.inPoly(pts, x, y) : HCPlane.inPoly(pts, x, y) || HCPlane.segsOf(pts, true).some(([a, b]) => distToSeg(x, y, a, b) <= r));
      if (hit) on = !er;
    }
    return on;
  },
  /* segment (half width hw) touching any painted shape (erasures ignored: conservative) */
  touchesSeg(pl, p0, p1, hw){
    for (const sh of pl.shapes){
      if (sh[0] === "s"){ if (HCPlane.segsOf(sh[2]).some(([a, b]) => segSegDist(a, b, p0, p1) <= sh[1] / 2 + hw)) return true; }
      else if (sh[0] === "p"){ if (HCPlane.inPoly(sh[1], p0.x, p0.y) || HCPlane.inPoly(sh[1], p1.x, p1.y) ||
                                   HCPlane.segsOf(sh[1], true).some(([a, b]) => segSegDist(a, b, p0, p1) <= hw)) return true; }
    }
    return false;
  },
  /* A plane keeps clearance from OTHER nets' copper that only its brush edge reaches
     (like a KiCad zone flowing around it); it only shorts to foreign copper that its
     centre line (or a filled polygon) actually crosses. Same-net / netless copper
     connects anywhere the paint touches it. */
  foreign(pl, netId){ return pl.netId != null && netId != null && netId !== pl.netId; },
  core(pl){
    const sig = pl.shapes.length; if (pl._core && pl._coreSig === sig && pl._coreOf === pl.shapes) return pl._core;
    // fills (["p", pts, 1]) were built to keep clear of other nets: they never short them
    const c = { side: pl.side, netId: pl.netId, shapes: pl.shapes.filter(s => s[0] === "s" || (s[0] === "p" && !s[2])).map(s => s[0] === "s" ? ["s", 0, s[2]] : s) };
    Object.defineProperty(pl, "_core", { value: c, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(pl, "_coreSig", { value: sig, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(pl, "_coreOf", { value: pl.shapes, writable: true, configurable: true, enumerable: false });
    return c;
  },
  touchTrace(pl, t){ return HCPlane.rawTrace(HCPlane.foreign(pl, t.netId) ? HCPlane.core(pl) : pl, t); },
  touchVia(pl, v){ return HCPlane.rawVia(HCPlane.foreign(pl, v.netId) ? HCPlane.core(pl) : pl, v); },
  touchPad(pl, c, f){ const i = compFootprint(c).pins.indexOf(f), p = i >= 0 ? c.pins[i] : null;
    return HCPlane.rawPad(HCPlane.foreign(pl, p && p.netId) ? HCPlane.core(pl) : pl, c, f); },
  touchPlane(a, b){ return HCPlane.foreign(a, b.netId) ? HCPlane.rawPlane(HCPlane.core(a), HCPlane.core(b)) : HCPlane.rawPlane(a, b); },
  rawTrace(pl, t){
    if (t.side !== pl.side || !t.points.length) return false;
    if (t.mod) return traceContactPts(t).some(q => HCPlane.coversPt(pl, q.x, q.y, (t.width || 3) / 2));
    return HCPlane.segsOf(t.points).some(([a, b]) => HCPlane.touchesSeg(pl, a, b, (t.width || 3) / 2));
  },
  rawVia(pl, v){ return viaOnSide(v, pl.side) && HCPlane.coversPt(pl, v.x, v.y, v.r || State.viaR); },
  rawPad(pl, c, f){
    const tht = f.shape === "circle" && f.tht !== false; if (!tht && c.side !== pl.side) return false;
    const q = pinWorldPos(c, f); if (HCPlane.coversPt(pl, q.x, q.y, 0)) return true;
    for (const sh of pl.shapes){
      if (sh[0] === "s"){ if (HCPlane.segsOf(sh[2]).some(([a, b]) => padHitsSeg(c, f, a, b, sh[1] / 2, 0))) return true; }
      else if (sh[0] === "p"){ if (HCPlane.segsOf(sh[1], true).some(([a, b]) => padHitsSeg(c, f, a, b, 0, 0))) return true; }
    }
    return false;
  },
  rawPlane(a, b){
    if (a === b || a.side !== b.side || !a.shapes.length || !b.shapes.length) return false;
    for (const sh of b.shapes){
      if (sh[0] === "s" && HCPlane.segsOf(sh[2]).some(([p, q]) => HCPlane.touchesSeg(a, p, q, sh[1] / 2))) return true;
      if (sh[0] === "p" && (HCPlane.segsOf(sh[1], true).some(([p, q]) => HCPlane.touchesSeg(a, p, q, 0)) ||
                            a.shapes.some(s2 => s2[0] !== "e" && s2[0] !== "x" && HCPlane.inPoly(sh[1], ...(q => [q.x, q.y])((s2[0] === "s" ? s2[2] : s2[1])[0]))))) return true;
    }
    return false;
  },

  // plane / fill clearance to other nets' copper (mm): pen bar "Gap", remembered per browser
  get CLEAR_MM(){ if (HCPlane._clr == null){ let v = NaN; try { v = parseFloat(localStorage.getItem("pcbreveng.planeClearMm")); } catch(e){}
    HCPlane._clr = Number.isFinite(v) && v >= 0.1 && v <= 3 ? v : 0.4; } return HCPlane._clr; },
  set CLEAR_MM(v){ HCPlane._clr = Math.max(0.1, Math.min(3, +v || 0.4)); try { localStorage.setItem("pcbreveng.planeClearMm", String(HCPlane._clr)); } catch(e){} },
  clearance(){ return HCPlane.CLEAR_MM * (State.pxPerMm > 0 ? State.pxPerMm : 10); },
  /* copper never reaches the board edge: painted / filled copper keeps this distance inside
     the outline (fab minimum is ~0.3 mm; KiCad's DRC gets the same copper-to-edge value) */
  EDGE_MM: 0.3,
  edge(){ return HCPlane.EDGE_MM * (State.pxPerMm > 0 ? State.pxPerMm : 10); },
  outline(){ const o = typeof HCBoard !== "undefined" && HCBoard.outlinePoly ? HCBoard.outlinePoly() : null; return o && o.length >= 3 ? o : null; },
  /* erase everything outside the outline and within edge() of it from a world-space buffer */
  clipToBoard(b){
    const o = HCPlane.outline(); if (!o) return;
    const e = HCPlane.edge(), B = 1e7;
    b.save(); b.globalCompositeOperation = "destination-out"; b.fillStyle = b.strokeStyle = "#000";
    b.beginPath(); b.rect(-B, -B, 2 * B, 2 * B); b.moveTo(o[0].x, o[0].y); for (const q of o.slice(1)) b.lineTo(q.x, q.y); b.closePath();
    b.fill("evenodd");
    b.beginPath(); b.moveTo(o[0].x, o[0].y); for (const q of o.slice(1)) b.lineTo(q.x, q.y); b.closePath();
    b.lineWidth = 2 * e; b.lineJoin = "round"; b.stroke();
    b.restore();
  },
  bbox(pl){
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const sh of pl.shapes){ if (sh[0] === "e" || sh[0] === "x") continue;
      const pts = sh[0] === "s" ? sh[2] : sh[1], r = sh[0] === "s" ? sh[1] / 2 : 0;
      for (const q of pts){ x0 = Math.min(x0, q.x - r); y0 = Math.min(y0, q.y - r); x1 = Math.max(x1, q.x + r); y1 = Math.max(y1, q.y + r); } }
    return { x0, y0, x1, y1 };
  },
  /* cut other nets' copper (plus clearance) out of the painted area, as a zone fill does */
  clearOthers(b, pl){
    if (pl.netId == null) return;
    const cl = HCPlane.clearance(), bb = HCPlane.bbox(pl), m = cl + 40;
    const near = (x, y, r) => x + r > bb.x0 - m && x - r < bb.x1 + m && y + r > bb.y0 - m && y - r < bb.y1 + m;
    b.globalCompositeOperation = "destination-out"; b.fillStyle = b.strokeStyle = "#000"; b.lineCap = "round"; b.lineJoin = "round";
    for (const t of State.traces){
      if (t.side !== pl.side || t.netId == null || t.netId === pl.netId || t.points.length < 2 || !t.points.some(q => near(q.x, q.y, t.width || 3))) continue;
      b.lineWidth = (t.width || 3) + 2 * cl; b.beginPath(); b.moveTo(t.points[0].x, t.points[0].y); for (const q of t.points.slice(1)) b.lineTo(q.x, q.y); b.stroke();
    }
    for (const v of State.vias){
      if (v.netId == null || v.netId === pl.netId || !viaOnSide(v, pl.side) || !near(v.x, v.y, v.r || State.viaR)) continue;
      b.beginPath(); b.arc(v.x, v.y, (v.r || State.viaR) + cl, 0, Math.PI * 2); b.fill();
    }
    const k = State.pxPerMm > 0 ? State.pxPerMm : 10;
    for (const c of State.components){
      const fp = compFootprint(c), s = c.scale || 1;
      c.pins.forEach((p, i) => { const f = fp.pins[i]; if (!f || p.netId == null || p.netId === pl.netId) return;
        const tht = f.shape === "circle" && f.tht !== false; if (!tht && c.side !== pl.side) return;
        const q = pinWorldPos(c, f), w = f.w * s * k, h = f.h * s * k; if (!near(q.x, q.y, Math.max(w, h))) return;
        b.save(); b.translate(q.x, q.y); b.rotate((c.rot || 0) * Math.PI / 180);
        if (f.shape === "circle"){ b.beginPath(); b.arc(0, 0, Math.max(w, h) / 2 + cl, 0, Math.PI * 2); b.fill(); }
        else { const r = f.shape === "oval" ? Math.min(w, h) / 2 + cl : cl; b.beginPath();
          if (b.roundRect) b.roundRect(-w / 2 - cl, -h / 2 - cl, w + 2 * cl, h + 2 * cl, r); else b.rect(-w / 2 - cl, -h / 2 - cl, w + 2 * cl, h + 2 * cl); b.fill(); }
        b.restore(); });
    }
    // other nets' painted areas / fills on this side, with clearance
    for (const o of HCPlane.planes(pl.side)){
      if (o === pl || o.netId === pl.netId) continue;
      for (const sh of o.shapes){
        if (sh[0] === "e" || sh[0] === "x") continue;
        const pts = sh[0] === "s" ? sh[2] : sh[1]; if (!pts.some(q => near(q.x, q.y, sh[0] === "s" ? sh[1] : 0))) continue;
        b.beginPath(); b.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) b.lineTo(q.x, q.y);
        if (sh[0] === "s"){ if (pts.length === 1) b.lineTo(pts[0].x + 0.01, pts[0].y); b.lineWidth = sh[1] + 2 * cl; b.stroke(); }
        else { b.closePath(); b.fill(); b.lineWidth = 2 * cl; b.stroke(); }
      }
    }
  },

  /* ---------- drawing: one solid area per plane, under the traces ---------- */
  draw(ctx){
    const list = HCPlane.planes(); if (!list.length) return;
    const cw = View.canvas.width, ch = View.canvas.height; if (!cw || !ch) return;
    let buf = HCPlane._buf; if (!buf) buf = HCPlane._buf = document.createElement("canvas");
    if (buf.width !== cw || buf.height !== ch){ buf.width = cw; buf.height = ch; }
    const b = buf.getContext("2d"), m = ctx.getTransform(), aSide = effDrawSide();
    for (const pl of list){
      if (!pl.shapes.length || (View.sideOff && View.sideOff[pl.side])) continue;
      if (typeof effXray === "function" && !effXray() && pl.side !== aSide && !View.split) { /* other side: faint */ }
      const sel = HCBoard.edit && HCBoard.edit.kind === "pour" && HCBoard.edit.id === pl.id;
      b.setTransform(1, 0, 0, 1, 0, 0); b.clearRect(0, 0, cw, ch); b.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
      b.lineCap = "round"; b.lineJoin = "round"; b.fillStyle = b.strokeStyle = pl.netId ? netColor(pl.netId) : "#c87533";
      for (const sh of pl.shapes){
        b.globalCompositeOperation = (sh[0] === "e" || sh[0] === "x") ? "destination-out" : "source-over";
        const pts = sh[0] === "s" || sh[0] === "e" ? sh[2] : sh[1];
        b.beginPath(); b.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) b.lineTo(q.x, q.y);
        if (sh[0] === "s" || sh[0] === "e"){ if (pts.length === 1) b.lineTo(pts[0].x + 0.01, pts[0].y); b.lineWidth = sh[1]; b.stroke(); }
        else { b.closePath(); b.fill(); }
      }
      HCPlane.clearOthers(b, pl);
      HCPlane.clipToBoard(b);
      b.globalCompositeOperation = "source-over";
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = (pl.side === aSide ? 0.82 : 0.22) * (typeof xrayDim === "function" ? xrayDim(pl.side) : 1);
      ctx.drawImage(buf, 0, 0);
      if (sel){ ctx.globalAlpha = 0.5; ctx.globalCompositeOperation = "lighter"; ctx.drawImage(buf, 0, 0); }
      ctx.restore();
    }
  },
};

const HCPen = {
  pts: null, side: null, cursor: null, flash: null, hits: null, erase: false,
  target: null,               // net the pen joins: picked by clicking a trace first
  poly: null,                 // Ctrl polygon being built: { pts, erase }
  key: "pcbreveng.penW",
  width(){ const v = parseFloat(localStorage.getItem(HCPen.key)); return Number.isFinite(v) && v > 0 ? v : 1.0; },   // mm
  setWidth(mm){
    mm = Math.max(0.1, Math.min(10, Math.round(mm * 20) / 20));
    try { localStorage.setItem(HCPen.key, String(mm)); } catch(e){}
    const r = document.getElementById("pen-size"), o = document.getElementById("pen-size-val");
    if (r) r.value = mm; if (o) o.textContent = mm.toFixed(2) + " mm";
    requestRender();
  },
  wpx(){ return HCPen.width() * (State.pxPerMm > 0 ? State.pxPerMm : 10); },
  active(){ return Tools.name === "pen"; },
  erasing(e){ const m = document.getElementById("pen-mode"); return !!((e && e.altKey) ^ (m && m.value === "erase")); },

  probe(shape){ return { side: HCPen.side, shapes: [shape] }; },
  /* Ctrl held? The event flag, or the Control key we saw go down ourselves: on some Mac
     setups (Ctrl-click = secondary click) the click event arrives without a usable ctrlKey,
     or only as a contextmenu event */
  ctrlHeld: false,
  ctrlOn(e){ return !!(e && e.ctrlKey) || HCPen.ctrlHeld; },
  /* ---------- the net to join: pick it first, then paint over its traces freely ---------- */
  targetNet(){ return HCPen.target != null && getNet(HCPen.target) ? HCPen.target : null; },
  setTarget(netId){
    HCPen.target = netId;
    const el = document.getElementById("pen-target");
    if (el){
      const n = netId != null && getNet(netId);
      el.innerHTML = n ? 'Joining <b style="color:' + netColor(netId) + '">' + n.name.replace(/</g, "&lt;") + '</b> <a href="#" id="pen-target-chg" title="Pick another trace (or Shift+click one)">change</a>'
                       : '<span style="color:#ffb648">click a trace to join…</span>';
      const a = document.getElementById("pen-target-chg");
      if (a) a.addEventListener("click", ev => { ev.preventDefault(); HCPen.setTarget(null); HCPen.askTarget(); });
    }
    requestRender();
  },
  askTarget(){
    UI.toast("Copper pen: click the TRACE (or pad / via) you want this plane to join. Then paint or Ctrl-click over it: it is absorbed into one copper area. (Empty area? Type a net name like GND in Net first.)");
    UI.setHint("Pen: click a trace to join · Fill/Erase menu: Erase needs no trace");
  },
  pickTarget(w){
    const side = UI.copperSide();
    // the copper NEAREST the click (anything containing the point = distance 0), not the
    // first object in the list: a loose pick radius at low zoom reached a neighbour first
    const hits = HCPen.contacts({ side, shapes: [["s", Math.max(8 / View.zoom, 2), [w]]] }).filter(h => h.netId != null && getNet(h.netId) && h.kind !== "plane");
    // painted AND autofilled areas under the click (fills are left out of contact tests so
    // they never short; for picking they count like any copper)
    for (const o of HCPlane.planes(side)) if (getNet(o.netId) && HCPlane.coversPt(o, w.x, w.y, 0)) hits.push({ kind: "plane", obj: o, netId: o.netId });
    const segD = (p, a, b) => { const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
      return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy); };
    const dist = h => {
      if (h.kind === "plane") return HCPlane.coversPt(h.obj, w.x, w.y, 0) ? 0 : 1e6;
      if (h.kind === "via") return Math.max(0, Math.hypot(w.x - h.obj.x, w.y - h.obj.y) - (h.obj.r || State.viaR));
      if (h.kind === "pin"){ if (HCPlane.rawPad({ side, shapes: [["s", 0, [w]]] }, h.comp, h.f)) return 0;
        const q = pinWorldPos(h.comp, h.f); return Math.hypot(w.x - q.x, w.y - q.y); }
      const pts = h.obj.points; let d = pts.length === 1 ? Math.hypot(w.x - pts[0].x, w.y - pts[0].y) : 1e9;
      for (const [a, b] of HCPlane.segsOf(pts)) d = Math.min(d, segD(w, a, b));
      return Math.max(0, d - (h.obj.width || 3) / 2);
    };
    // painted / filled copper and pads under the cursor win ties over traces running through them
    const rank = { plane: 0, pin: 1, via: 2, trace: 3 };
    hits.sort((a, b) => (dist(a) - dist(b)) || (rank[a.kind] - rank[b.kind]));
    const h = hits[0];
    if (h){ HCPen.setTarget(h.netId); UI.toast("Pen joins " + getNet(h.netId).name + ": paint over its traces to merge them into the plane"); return; }
    const want = ((document.getElementById("pen-net") || {}).value || "").trim();
    if (want){ const n = findNetByName(want) || createNet(want); HCPen.setTarget(n.id); UI.toast("Pen joins " + n.name); return; }
    UI.toast("No trace there. Click on a trace (or pad / via) of the net to join, or type a net name in Net for an empty area.");
  },
  contacts(pl){
    const out = [];
    // only copper that exists on the side being painted counts (vias and through-hole pads
    // are on both sides; front-only traces / SMD pads never touch a back plane)
    for (const t of State.traces) if (t.points.length && HCPlane.touchTrace(pl, t)) out.push({ kind: "trace", obj: t, netId: t.netId });
    for (const v of State.vias) if (HCPlane.touchVia(pl, v)) out.push({ kind: "via", obj: v, netId: v.netId });
    for (const c of State.components){
      const fp = compFootprint(c);
      c.pins.forEach((p, i) => { const f = fp.pins[i]; if (!f || f.name === "NPTH" || p.nc) return;
        if (HCPlane.touchPad(pl, c, f)) out.push({ kind: "pin", obj: p, comp: c, f, netId: p.netId }); });
    }
    for (const o of HCPlane.planes(pl.side)) if (HCPlane.touchPlane(o, pl)) out.push({ kind: "plane", obj: o, netId: o.netId });
    return out;
  },
  netsOf(list){ return [...new Set(list.map(h => h.netId).filter(id => id != null && getNet(id)))]; },
  hitTouches(pl, h){
    return h.kind === "trace" ? HCPlane.rawTrace(pl, h.obj) : h.kind === "via" ? HCPlane.rawVia(pl, h.obj)
         : h.kind === "pin" ? HCPlane.rawPad(pl, h.comp, h.f) : HCPlane.rawPlane(h.obj, pl);
  },
  /* What a shape would do: its net is the copper it reaches FIRST (where the stroke starts,
     or the polygon's first corner), so painting over a trace continues that trace. Other
     nets' copper that only the brush edge reaches is kept clear (as a zone does); copper of
     another net that the centre line / filled polygon crosses is a short → clash. */
  evaluate(shape, lock){
    const side = HCPen.side, hits = HCPen.contacts({ side, shapes: [shape] }), netted = hits.filter(h => h.netId != null && getNet(h.netId));
    let primary = lock != null && getNet(lock) ? lock : null;     // a polygon keeps the net it reached first
    if (netted.length && primary == null){
      const along = shape[0] === "s" ? shape[2] : shape[1], r = shape[0] === "s" ? shape[1] / 2 : 0;
      const step = Math.max(1, r / 2);
      outer: for (let i = 0; i < along.length; i++){
        const a = along[i], b = along[Math.min(i + 1, along.length - 1)], n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
        for (let j = 0; j < n; j++){
          const q = { x: a.x + (b.x - a.x) * j / n, y: a.y + (b.y - a.y) * j / n }, dot = { side, shapes: [["s", Math.max(2 * r, 1), [q]]] };
          // the centre line decides first; the brush edge only when nothing is under the centre
          const under = netted.find(h => HCPen.hitTouches({ side, shapes: [["s", 0, [q]]] }, h)) || netted.find(h => HCPen.hitTouches(dot, h));
          if (under){ primary = under.netId; break outer; }
        }
      }
      if (primary == null) primary = netted[0].netId;
    }
    const core = shape[0] === "s" ? { side, shapes: [["s", 0, shape[2]]] } : { side, shapes: [shape] };
    const clash = netted.filter(h => h.netId !== primary && HCPen.hitTouches(core, h));
    return { hits, primary, clash, cleared: netted.filter(h => h.netId !== primary && !clash.includes(h)).length };
  },
  liveEval(shape){
    // throttled, but the LAST shape is always evaluated (trailing call), so the warning
    // matches where the cursor stopped
    const now = performance.now(); HCPen._livePending = shape;
    if (HCPen._liveT && now - HCPen._liveT < 60){
      if (!HCPen._liveTimer) HCPen._liveTimer = setTimeout(() => { HCPen._liveTimer = null; HCPen._liveT = 0;
        if ((HCPen.pts || HCPen.poly) && HCPen._livePending) HCPen.liveEval(HCPen._livePending); requestRender(); }, 70);
      return;
    }
    HCPen._liveT = now; HCPen._livePending = null;
    const P = HCPen.poly;
    HCPen.live = HCPen.evaluate(shape, P ? P.net : HCPen.targetNet());
    // the polygon takes the net of the first copper it runs over, in drawing order, and keeps it
    if (P && P.net == null && HCPen.live.primary != null) P.net = HCPen.live.primary;
  },

  /* ---------- pointer ---------- */
  world(e){ const pt = canvasPoint(e); updatePane(pt); return screenToWorld(pt.x, pt.y); },
  down(e){
    // Ctrl-click (not ⌘) builds polygons on every OS. On a Mac, Chrome reports Ctrl-click as the
    // secondary button, so accept button 2 when Ctrl is held
    const ctrl = HCPen.ctrlOn(e);
    if (!HCPen.active() || Keys.space || !(e.button === 0 || (e.button === 2 && ctrl))) return;
    HCPen._downT = performance.now();
    e.preventDefault(); e.stopImmediatePropagation();
    if (typeof mpDenied === "function" && mpDenied("editTraces", "paint copper")) return;
    const w = HCPen.world(e);
    if (!HCPen.erasing(e) && (!HCPen.targetNet() || e.shiftKey)){ HCPen.pickTarget(w); return; }
    if (ctrl){
      // the same physical click can reach us twice on a Mac (contextmenu + pointerdown): one corner
      const now = performance.now(), last = HCPen._polyXY;
      if (last && now - HCPen._polyT < 400 && Math.hypot(last.x - e.clientX, last.y - e.clientY) < 3) return;
      HCPen._polyT = now; HCPen._polyXY = { x: e.clientX, y: e.clientY }; HCPen.polyClick(w, HCPen.erasing(e)); return; }
    HCPen.side = UI.copperSide(); HCPen.pts = [w]; HCPen.live = null; HCPen._liveT = 0; HCPen.erase = HCPen.erasing(e);
    if (!HCPen.erase) HCPen.liveEval(["s", HCPen.wpx(), HCPen.pts]);
    try { View.canvas.setPointerCapture(e.pointerId); } catch(_){}
    requestRender();
  },
  move(e){
    if (!HCPen.active()) return;
    if (View.canvas.style.cursor !== "none") View.canvas.style.cursor = "none";
    const w = HCPen.world(e); HCPen.cursor = w;
    if (HCPen.pts){
      e.stopImmediatePropagation();
      const last = HCPen.pts[HCPen.pts.length - 1];
      if (Math.hypot(w.x - last.x, w.y - last.y) >= Math.max(HCPen.wpx() / 6, 1.5 / View.zoom)) HCPen.pts.push(w);
      if (!HCPen.erase) HCPen.liveEval(["s", HCPen.wpx(), HCPen.pts]);
    } else if (HCPen.poly && !HCPen.poly.erase){
      const pts = HCPen.insertPt(HCPen.poly.pts, w);
      HCPen.liveEval(pts.length >= 3 ? ["p", pts] : ["s", HCPen.wpx(), pts]);
    }
    requestRender();
  },
  up(e){
    if (!HCPen.pts) return;
    e.stopImmediatePropagation();
    const pts = HCPen.simplify(HCPen.pts, HCPen.wpx() * 0.12); HCPen.pts = null; HCPen.live = null;
    if (HCPen.erase) HCPen.eraseShape(["e", HCPen.wpx(), pts]); else HCPen.commit(["s", HCPen.wpx(), pts], HCPen.targetNet());
    requestRender();
  },

  /* Ctrl polygon: grow outward from the nearest edge, or notch inward when clicked inside */
  polyClick(w, erase){
    if (!HCPen.poly){ HCPen.side = UI.copperSide(); HCPen.poly = { pts: [w], erase: !!erase, net: erase ? null : HCPen.targetNet() }; HCPen.live = null; }
    else HCPen.poly.pts = HCPen.insertPt(HCPen.poly.pts, w);
    if (!HCPen.poly.erase){ const p = HCPen.poly.pts; HCPen._liveT = 0; HCPen.liveEval(p.length >= 3 ? ["p", p] : ["s", HCPen.wpx(), p]); }
    UI.setHint("Pen polygon: " + HCPen.poly.pts.length + " point(s) · keep Ctrl held and click to add the next corner (in order; inside the shape = cut in) · release Ctrl to fill · Esc cancels");
    requestRender();
  },
  /* points are added IN CLICK ORDER: the new point follows the last one and the shape
     closes back to the first. (Inserting into the nearest edge made the preview jump between
     edges when two edges were similarly close; a click inside the shape still cuts it in,
     because the outline now runs in to that point and back out.) */
  insertPt(pts, w){ return pts.concat([w]); },

  polyDone(){
    const P = HCPen.poly; HCPen.poly = null; HCPen.live = null; if (!P) return;
    const pts = P.pts.map(q => ({ x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10 }));
    if (pts.length >= 3){ if (P.erase) HCPen.eraseShape(["x", pts]); else HCPen.commit(["p", pts], P.net); }
    else if (pts.length === 2 && !P.erase) HCPen.commit(["s", HCPen.wpx(), pts], P.net);       // two clicks = a line
    requestRender();
  },

  simplify(pts, tol){
    let out = pts;
    if (pts.length >= 3){
      const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
      const st = [[0, pts.length - 1]];
      while (st.length){
        const [a, b] = st.pop(); let md = -1, mi = -1;
        for (let i = a + 1; i < b; i++){ const d = distToSeg(pts[i].x, pts[i].y, pts[a], pts[b]); if (d > md){ md = d; mi = i; } }
        if (md > tol){ keep[mi] = 1; st.push([a, mi], [mi, b]); }
      }
      out = pts.filter((_, i) => keep[i]);
    }
    return out.map(q => ({ x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10 }));
  },
  commit(shape, lock){
    const ev = HCPen.evaluate(shape, lock), hits = ev.hits;
    if (ev.clash.length){
      HCPen.flash = { items: ev.clash, until: Date.now() + 2500, shape };
      setTimeout(requestRender, 2600);
      const what = h => h.kind === "pin" ? h.comp.ref + "." + h.obj.num + (h.comp.side !== HCPen.side ? " through-hole pad, also on this side" : "")
        : h.kind === "via" ? "via #" + h.obj.id + " (goes through to this side)" : h.kind + " " + (h.obj.id != null ? "#" + h.obj.id : "");
      (UI.warn || UI.toast)("Not painted: this " + (shape[0] === "p" ? "area" : "stroke") + " belongs to " + getNet(ev.primary).name + " but crosses " +
        [...new Set(ev.clash.map(h => getNet(h.netId).name + " (" + what(h) + ")"))].slice(0, 4).join(", ") +
        ". The crossed copper is flashing red: go around it, use a smaller pen ( [ ), or Alt-drag to erase.");
      return;
    }
    pushUndo(shape[0] === "p" ? "pen polygon" : "pen stroke");
    let netId = ev.primary;
    if (netId == null){
      const want = ((document.getElementById("pen-net") || {}).value || "").trim();
      netId = (want ? (findNetByName(want) || createNet(want)) : createNet()).id;
    }
    const pl = HCPlane.of(HCPen.side, netId, true);
    pl.shapes.push(shape);
    let adopted = 0, absorbed = 0;
    // every trace of this net (or netless) on this side that the new copper runs over is
    // ABSORBED: its copper moves into the plane and the trace object is removed, so the
    // polygon / stroke and the trace are one piece of copper. Other islands of the same net
    // (e.g. the same line coming back through vias) are absorbed the same way.
    for (const h of hits){
      if (h.kind === "plane") continue;
      if (h.netId == null){ h.obj.netId = netId; adopted++; }
      if (h.kind === "trace" && h.obj.netId === netId && !h.obj.mod && h.obj.side === pl.side){
        const i = State.traces.indexOf(h.obj);
        if (i >= 0){ pl.shapes.splice(pl.shapes.length - 1, 0, ["s", h.obj.width || State.traceW, h.obj.points.map(q => ({ x: q.x, y: q.y }))]); State.traces.splice(i, 1); absorbed++; }
      }
    }
    HCPen.after();
    UI.setHint("Pen: " + (getNet(netId) || {}).name + " plane on " + pl.side + (absorbed ? " · absorbed " + absorbed + " trace(s) into it" : "") +
      (adopted ? " · " + adopted + " netless item(s) joined" : "") + (ev.cleared ? " · kept clear of " + ev.cleared + " nearby item(s) of other nets" : "") +
      (ev.primary != null ? "" : " · touched no copper, so it has its own net") + " · Ctrl+Z undoes it");
  },
  eraseShape(shape){
    const probe = { side: HCPen.side, shapes: [shape[0] === "e" ? ["s", shape[1], shape[2]] : ["p", shape[1]]] };
    const hit = HCPlane.planes(HCPen.side).filter(pl => HCPlane.touchPlane(pl, probe));
    if (!hit.length){ UI.setHint("Pen eraser: no painted copper there (it erases pen planes only; delete traces with Select)"); return; }
    pushUndo("pen erase");
    for (const pl of hit) pl.shapes.push(shape);
    HCPen.after();
  },
  after(){
    markDirty(); UI.refreshNets && UI.refreshNets(); if (typeof HCPcbWiring !== "undefined") HCPcbWiring._cache = null;
    HCBoard.pourList && HCBoard.pourList(); requestRender();
  },

  /* ---------- overlay: live stroke / polygon, clash flash, brush ring ---------- */
  overlay(ctx){
    const z = View.zoom, fx = View.flip ? -1 : 1;
    const strokeOf = (pts, w, col, a) => {
      ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y);
      if (pts.length === 1) ctx.lineTo(pts[0].x + 0.01, pts[0].y); ctx.stroke();
    };
    const polyOf = (pts, col, a) => { ctx.globalAlpha = a; ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y); ctx.closePath(); ctx.fill(); };
    ctx.save();
    ctx.translate(View.panX + (View._paneDX || 0), View.panY); ctx.scale(z * fx, z);
    const L = HCPen.live, bad = !!(L && L.clash.length), blink = Math.floor(Date.now() / 250) % 2 === 0;
    const liveCol = bad ? "#ff3b3b" : L && L.primary != null ? netColor(L.primary) : "#e8e8e8";
    if (HCPen.pts){
      // the paint preview stops at the board edge, as the copper will
      const o = HCPlane.outline(); ctx.save();
      if (o && !HCPen.erase){ ctx.beginPath(); ctx.moveTo(o[0].x, o[0].y); for (const q of o.slice(1)) ctx.lineTo(q.x, q.y); ctx.closePath(); ctx.clip(); }
      strokeOf(HCPen.pts, HCPen.wpx(), HCPen.erase ? "#000" : liveCol, HCPen.erase ? 0.55 : bad ? (blink ? 0.7 : 0.35) : 0.6);
      ctx.restore();
    }
    if (HCPen.poly){
      const P = HCPen.poly, pts = HCPen.cursor ? HCPen.insertPt(P.pts, HCPen.cursor) : P.pts;
      if (pts.length >= 3) polyOf(pts, P.erase ? "#000" : liveCol, P.erase ? 0.5 : bad ? (blink ? 0.55 : 0.25) : 0.4);
      if (pts.length === 2) strokeOf(pts, HCPen.wpx(), liveCol, 0.4);
      ctx.globalAlpha = 1; ctx.strokeStyle = P.erase ? "#ff9b9b" : "#fff"; ctx.lineWidth = 1.5 / z; ctx.setLineDash([5 / z, 4 / z]);
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y); if (pts.length >= 3) ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "#fff"; for (const q of P.pts){ ctx.beginPath(); ctx.arc(q.x, q.y, 3 / z, 0, Math.PI * 2); ctx.fill(); }
    }
    const blinkItems = (items, on) => {
      ctx.strokeStyle = "#ff3b3b"; ctx.lineWidth = 3 / z; ctx.globalAlpha = on ? 1 : 0.4;
      for (const h of items){
        if (h.kind === "trace") strokeOf(h.obj.points, (h.obj.width || 3) + 4 / z, "#ff3b3b", on ? 0.7 : 0.25);
        else if (h.kind === "via"){ ctx.beginPath(); ctx.arc(h.obj.x, h.obj.y, (h.obj.r || State.viaR) + 3 / z, 0, Math.PI * 2); ctx.stroke(); }
        else if (h.kind === "pin"){ const q = pinWorldPos(h.comp, h.f); ctx.beginPath(); ctx.arc(q.x, q.y, Math.max(h.f.w, h.f.h) * State.pxPerMm / 2 + 3 / z, 0, Math.PI * 2); ctx.stroke(); }
        else if (h.kind === "plane"){ ctx.globalAlpha = on ? 0.5 : 0.2; for (const sh of h.obj.shapes) if (sh[0] === "s") strokeOf(sh[2], sh[1], "#ff3b3b", on ? 0.5 : 0.2); else if (sh[0] === "p") polyOf(sh[1], "#ff3b3b", on ? 0.5 : 0.2); }
        ctx.strokeStyle = "#ff3b3b"; ctx.lineWidth = 3 / z; ctx.globalAlpha = on ? 1 : 0.4;
      }
    };
    // live: what the stroke / polygon being drawn would cross, blinking while you draw
    if (bad && (HCPen.pts || HCPen.poly)){ blinkItems(L.clash, blink); requestRender(); }
    const f = HCPen.flash;
    if (f && Date.now() < f.until){
      const on = Math.floor(Date.now() / 250) % 2 === 0;
      if (f.shape[0] === "p") polyOf(f.shape[1], "#ff3b3b", on ? 0.45 : 0.15); else strokeOf(f.shape[2], f.shape[1], "#ff3b3b", on ? 0.45 : 0.15);
      blinkItems(f.items, on);
      requestRender();
    }
    if (HCPen.active() && HCPen.cursor && !HCPen.pts && !HCPen.poly){
      ctx.globalAlpha = 0.9; ctx.strokeStyle = HCPen.erasing() ? "#ff9b9b" : "#fff"; ctx.lineWidth = 1 / z; ctx.setLineDash([3 / z, 3 / z]);
      ctx.beginPath(); ctx.arc(HCPen.cursor.x, HCPen.cursor.y, HCPen.wpx() / 2, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    }
    // the pen's own crosshair, drawn at exactly the point a click places (the system
    // cursor is hidden over the board), so polygon corners land precisely under it
    if (HCPen.active() && HCPen.cursor){
      const c = HCPen.cursor, a = 7 / z, g = 2 / z;
      ctx.globalAlpha = 1; ctx.lineWidth = 3 / z; ctx.strokeStyle = "rgba(0,0,0,.75)";
      const cross = () => { ctx.beginPath(); ctx.moveTo(c.x - a, c.y); ctx.lineTo(c.x - g, c.y); ctx.moveTo(c.x + g, c.y); ctx.lineTo(c.x + a, c.y);
        ctx.moveTo(c.x, c.y - a); ctx.lineTo(c.x, c.y - g); ctx.moveTo(c.x, c.y + g); ctx.lineTo(c.x, c.y + a); ctx.stroke(); };
      cross(); ctx.lineWidth = 1.2 / z; ctx.strokeStyle = HCPen.erasing() ? "#ff9b9b" : "#fff"; cross();
    }
    ctx.restore();
  },

  install(){
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => HCPen.down(e), true);
    window.addEventListener("pointermove", e => HCPen.move(e), true);
    window.addEventListener("pointerup", e => HCPen.up(e), true);
    host.addEventListener("pointerleave", () => { if (HCPen.active()){ HCPen.cursor = null; requestRender(); } });
    host.addEventListener("dblclick", e => { if (HCPen.active()) e.stopImmediatePropagation(); }, true);
    host.addEventListener("contextmenu", e => {
      if (!HCPen.active() || !(HCPen.ctrlOn(e) || HCPen.poly)) return;
      e.preventDefault(); e.stopImmediatePropagation();         // Ctrl-click on a Mac = no menu
      // fallback: a Mac Ctrl-click that reached us ONLY as a context-menu event adds the corner
      const now = performance.now();
      if (HCPen.ctrlOn(e) && !(now - (HCPen._downT || 0) < 400) && !(now - (HCPen._polyT || 0) < 400)){
        if (!HCPen.erasing(e) && !HCPen.targetNet()){ HCPen.pickTarget(HCPen.world(e)); return; }
        HCPen._polyT = now; HCPen._polyXY = { x: e.clientX, y: e.clientY }; HCPen.polyClick(HCPen.world(e), HCPen.erasing(e));
      }
    }, true);
    // and one that arrived only as a legacy mousedown (no pointerdown)
    host.addEventListener("mousedown", e => {
      if (!HCPen.active() || !HCPen.ctrlOn(e)) return;
      if (performance.now() - (HCPen._downT || 0) < 400) return;
      try {
        HCPen.down({ button: e.button === 2 ? 2 : 0, ctrlKey: true, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey,
          clientX: e.clientX, clientY: e.clientY, offsetX: e.offsetX, offsetY: e.offsetY, target: e.target, currentTarget: View.canvas,
          pointerId: 1, pointerType: "mouse", preventDefault: () => e.preventDefault(), stopImmediatePropagation: () => e.stopImmediatePropagation() });
      } catch(err){ console.warn("pen mousedown fallback", err); }
    }, true);
    window.addEventListener("keydown", e => { if (e.key === "Control" && !HCPen.ctrlHeld){ HCPen.ctrlHeld = true;
      if (HCPen.active()) UI.setHint("Ctrl held: click the polygon corners · release Ctrl to fill"); } }, true);
    window.addEventListener("keyup", e => { if (e.key === "Control") HCPen.ctrlHeld = false; }, true);
    window.addEventListener("blur", () => { HCPen.ctrlHeld = false; });
    window.addEventListener("keydown", e => {
      const t = e.target; if (!HCPen.active() || (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName))) return;
      if (e.key === "[" || e.key === "]"){ e.preventDefault(); e.stopImmediatePropagation(); HCPen.setWidth(HCPen.width() * (e.key === "]" ? 1.25 : 0.8)); }
      else if (e.key === "Escape" && (HCPen.pts || HCPen.poly)){ e.stopImmediatePropagation(); HCPen.pts = null; HCPen.poly = null; requestRender(); }
    }, true);
    window.addEventListener("keyup", e => { if (HCPen.poly && e.key === "Control") HCPen.polyDone(); }, true);
    window.addEventListener("blur", () => { if (HCPen.poly) HCPen.polyDone(); });
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){ const r = dw.apply(this, arguments); try { HCPen.overlay(ctx); } catch(e){ console.warn(e); } return r; };
    TOOL_HINTS.pen = "Paint copper that stays (a plane, like an etch-resist pen) · it takes the net it lands on and absorbs same-net traces · Ctrl+clicks = filled polygon (click inside to cut in, release to fill) · Fill / Erase menu (or Alt) erases · [ / ] size · Ctrl+Z undoes one stroke";
    const st = window.setTool;
    window.setTool = function(name){
      if (HCPen.poly && name !== "pen") HCPen.poly = null;
      const r = st.apply(this, arguments);
      const bar = document.getElementById("pen-bar"); if (bar) bar.hidden = name !== "pen";
      if (name === "pen" && !HCPen.erasing()){ HCPen.setTarget(null); HCPen.askTarget(); }
      if (name === "pen") View.canvas.style.cursor = "none";
      return r;
    };
    const pl = HCBoard.pourList;
    HCBoard.pourList = function(){ const r = pl.apply(this, arguments);
      const box = document.getElementById("hcb-pours"); if (!box) return r;
      [...box.querySelectorAll(".hcb-pour-row")].forEach((row, i) => { const p = State.hcPours[i];
        if (p && p.pen){ const t = [...row.childNodes].find(n => n.nodeType === 3); if (t) t.textContent = ` ${(getNet(p.netId) || {}).name || "?"} · ${p.side} · painted plane (${p.shapes.length})`; } });
      return r; };
    const r = document.getElementById("pen-size");
    if (r){ r.addEventListener("input", () => HCPen.setWidth(+r.value)); HCPen.setWidth(HCPen.width()); }
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCPen.install());
else HCPen.install();
