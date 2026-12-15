/* ===== hc-board.js — HouseControl fork: board outline + copper pours =====
   Board outline (State.hcOutline: [{id, pts}]) and copper pours (State.hcPours:
   [{id, side, netId, pts}]) are both closed paths of anchors:
     {x, y, t:"s"|"c", hi:{x,y}|null, ho:{x,y}|null}
   t "s" = sharp corner, "c" = curve anchor; hi/ho are the incoming/outgoing Bézier
   handles (world px). A segment A→B is a cubic (A, A.ho||A, B.hi||B, B).

   Editing (while the Border step is open, or a pour is selected):
     drag an anchor / handle · click an edge in Add mode to insert · Sharp / Curve convert
     the selected anchor · Delete removes it · Draw mode: click points, click the first
     point (or Enter) to close · Esc leaves the mode.
   The outline shapes the 3D view and exports as an Edge.Cuts Gerber; pours fill
   copper on their side and can join every pad/via inside them to their net. */
"use strict";
const HCBoard = {
  edit: null,          // {kind:"outline"|"pour", id, mode:"select"|"add"|"draw"|"fill", sel:-1}
  drag: null,
  COL: "#f2d14b",

  /* ---------------- data ---------------- */
  ensure(){
    const b = activeBoard();
    for (const col of ["hcOutline", "hcPours"]){
      if (!Array.isArray(State[col])) State[col] = (b && Array.isArray(b[col])) ? b[col] : [];
      if (b) b[col] = State[col];
    }
  },
  outline(){ HCBoard.ensure(); return State.hcOutline[0] || null; },
  target(){
    const e = HCBoard.edit; if (!e) return null;
    if (e.kind === "outline") return HCBoard.outline();
    return State.hcPours.find(p => p.id === e.id) || null;
  },

  /* ---------------- geometry ---------------- */
  seg(path, i){
    const a = path.pts[i], b = path.pts[(i + 1) % path.pts.length];
    return [a, a.ho || a, b.hi || b, b];
  },
  bez([p0, p1, p2, p3], t){
    const u = 1 - t;
    return { x: u*u*u*p0.x + 3*u*u*t*p1.x + 3*u*t*t*p2.x + t*t*t*p3.x,
             y: u*u*u*p0.y + 3*u*u*t*p1.y + 3*u*t*t*p2.y + t*t*t*p3.y };
  },
  isLine(s){ return s[1] === s[0] && s[2] === s[3]; },
  flatten(path, steps){
    const out = [], n = path.pts.length;
    if (n < 2) return path.pts.map(p => ({ x: p.x, y: p.y }));
    for (let i = 0; i < n; i++){
      const s = HCBoard.seg(path, i);
      out.push({ x: s[0].x, y: s[0].y });
      if (!HCBoard.isLine(s)) for (let k = 1; k < (steps || 16); k++) out.push(HCBoard.bez(s, k / (steps || 16)));
    }
    return out;
  },
  outlinePoly(){ const o = HCBoard.outline(); return o && o.pts.length >= 3 ? HCBoard.flatten(o, 20) : null; },
  inside(poly, x, y){
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++){
      const a = poly[i], b = poly[j];
      if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  },
  /* curve handles from the neighbours (Catmull-Rom, 1/3 length) */
  smooth(path, i){
    const n = path.pts.length, p = path.pts[i];
    const a = path.pts[(i - 1 + n) % n], b = path.pts[(i + 1) % n];
    const tx = (b.x - a.x) / 6, ty = (b.y - a.y) / 6;
    p.t = "c"; p.hi = { x: p.x - tx, y: p.y - ty }; p.ho = { x: p.x + tx, y: p.y + ty };
  },
  sharp(p){ p.t = "s"; p.hi = null; p.ho = null; },
  /* split segment i at t, inserting a new anchor that keeps the curve's shape */
  splitAt(path, i, t){
    const n = path.pts.length, a = path.pts[i], b = path.pts[(i + 1) % n];
    const [p0, p1, p2, p3] = HCBoard.seg(path, i);
    const L = (u, v) => ({ x: u.x + (v.x - u.x) * t, y: u.y + (v.y - u.y) * t });
    const q0 = L(p0, p1), q1 = L(p1, p2), q2 = L(p2, p3), r0 = L(q0, q1), r1 = L(q1, q2), s = L(r0, r1);
    const line = HCBoard.isLine([p0, p1, p2, p3]);
    const np = line ? { x: s.x, y: s.y, t: "s", hi: null, ho: null } : { x: s.x, y: s.y, t: "c", hi: r0, ho: r1 };
    if (!line){ if (a.ho) a.ho = q0; if (b.hi) b.hi = q2; }
    path.pts.splice(i + 1, 0, np);
    return i + 1;
  },
  nearestEdge(path, w, tol){
    let best = null;
    for (let i = 0; i < path.pts.length; i++){
      const s = HCBoard.seg(path, i);
      for (let k = 0; k <= 40; k++){
        const t = k / 40, p = HCBoard.bez(s, t), d = Math.hypot(p.x - w.x, p.y - w.y);
        if (d < tol && (!best || d < best.d)) best = { i, t, d };
      }
    }
    return best;
  },

  /* ---------------- hit test ---------------- */
  hit(w){
    const path = HCBoard.target(); if (!path) return null;
    const tol = 9 / View.zoom, sel = HCBoard.edit.sel;
    if (sel >= 0 && path.pts[sel]){
      const p = path.pts[sel];
      for (const h of ["hi", "ho"]) if (p[h] && Math.hypot(p[h].x - w.x, p[h].y - w.y) < tol) return { type: "handle", i: sel, h };
    }
    for (let i = 0; i < path.pts.length; i++){
      const p = path.pts[i];
      if (Math.hypot(p.x - w.x, p.y - w.y) < tol) return { type: "anchor", i };
    }
    return null;
  },

  /* ---------------- pointer handling (capture, ahead of the app's tools) ---------------- */
  world(e){ const pt = canvasPoint(e); return screenToWorld(pt.x, pt.y); },
  down(e){
    const ed = HCBoard.edit;
    if (!ed || e.button !== 0 || (typeof Keys !== "undefined" && Keys.space)) return;
    const w = HCBoard.world(e);
    let path = HCBoard.target();
    e.preventDefault(); e.stopImmediatePropagation();
    if (ed.mode === "fill"){ HCBoard.fillAt(w); return; }
    if (ed.mode === "draw"){
      if (!path){ path = HCBoard.newPath(); }
      if (path.pts.length >= 3 && Math.hypot(path.pts[0].x - w.x, path.pts[0].y - w.y) < 10 / View.zoom){ HCBoard.setMode("select"); HCBoard.status("Shape closed."); return; }
      pushUndo("draw " + ed.kind);
      path.pts.push({ x: w.x, y: w.y, t: "s", hi: null, ho: null });
      ed.sel = path.pts.length - 1; HCBoard.changed(); return;
    }
    if (!path) return;
    const h = HCBoard.hit(w);
    if (h){
      pushUndo("edit " + ed.kind);
      ed.sel = h.i;
      HCBoard.drag = { ...h, moved: false, sx: w.x, sy: w.y, alt: e.altKey };
      HCBoard.panel(); requestRender(); return;
    }
    if (ed.mode === "add"){
      const ne = HCBoard.nearestEdge(path, w, 10 / View.zoom);
      if (ne){ pushUndo("add anchor"); ed.sel = HCBoard.splitAt(path, ne.i, ne.t); HCBoard.changed(); }
      return;
    }
    ed.sel = -1; HCBoard.panel(); requestRender();
  },
  move(e){
    const d = HCBoard.drag; if (!d) return;
    const path = HCBoard.target(); if (!path) return;
    const w = HCBoard.world(e), p = path.pts[d.i];
    d.moved = true;
    if (d.type === "anchor"){
      const dx = w.x - p.x, dy = w.y - p.y;
      p.x = w.x; p.y = w.y;
      for (const h of ["hi", "ho"]) if (p[h]){ p[h].x += dx; p[h].y += dy; }
    } else {
      p[d.h] = { x: w.x, y: w.y };
      const o = d.h === "hi" ? "ho" : "hi";
      if (!e.altKey && p[o]){     // smooth anchor: keep the opposite handle in line (Alt breaks it)
        const len = Math.hypot(p[o].x - p.x, p[o].y - p.y), vx = p.x - w.x, vy = p.y - w.y, l = Math.hypot(vx, vy) || 1;
        p[o] = { x: p.x + vx / l * len, y: p.y + vy / l * len };
      }
    }
    requestRender();
  },
  up(){ const d = HCBoard.drag; HCBoard.drag = null; if (d){ if (d.moved) HCBoard.changed(); else if (typeof cancelUndo === "function") cancelUndo(); } },

  newPath(){
    HCBoard.ensure();
    const ed = HCBoard.edit;
    if (ed.kind === "outline"){ State.hcOutline.length = 0; const o = { id: nextId(), pts: [] }; State.hcOutline.push(o); return o; }
    const pr = { id: nextId(), side: HCBoard.pourSide(), netId: HCBoard.pourNet(), pts: [] };
    State.hcPours.push(pr); ed.id = pr.id; HCBoard.pourList(); return pr;
  },
  changed(){ if (typeof markDirty === "function") markDirty(); HCBoard.panel(); requestRender(); },

  /* ---------------- modes & actions ---------------- */
  start(kind, id){ HCBoard.edit = { kind, id: id ?? null, mode: "select", sel: -1 }; HCBoard.panel(); requestRender(); },
  stop(){ HCBoard.edit = null; HCBoard.drag = null; HCBoard.panel(); requestRender(); },
  setMode(m){ if (!HCBoard.edit) return; HCBoard.edit.mode = HCBoard.edit.mode === m ? "select" : m; HCBoard.panel();
    const tips = { draw: "Click points around the edge; click the first point or press Enter to close.",
                   add: "Click on an edge to insert an anchor.", fill: "Click inside a copper area on the photo.",
                   select: "Drag anchors or their handles. Alt-drag a handle to break the curve." };
    HCBoard.status(tips[HCBoard.edit.mode]); },
  convert(kind){
    const path = HCBoard.target(), i = HCBoard.edit && HCBoard.edit.sel;
    if (!path || i == null || i < 0 || !path.pts[i]){ HCBoard.status("Select an anchor first."); return; }
    pushUndo(kind === "c" ? "curve anchor" : "sharp anchor");
    if (kind === "c") HCBoard.smooth(path, i); else HCBoard.sharp(path.pts[i]);
    HCBoard.changed();
  },
  delAnchor(){
    const path = HCBoard.target(), i = HCBoard.edit && HCBoard.edit.sel;
    if (!path || i == null || i < 0) return;
    pushUndo("delete anchor"); path.pts.splice(i, 1); HCBoard.edit.sel = Math.min(i, path.pts.length - 1); HCBoard.changed();
  },
  clearTarget(){
    const ed = HCBoard.edit; if (!ed) return;
    pushUndo("delete " + ed.kind);
    if (ed.kind === "outline") State.hcOutline.length = 0;
    else { const i = State.hcPours.findIndex(p => p.id === ed.id); if (i >= 0) State.hcPours.splice(i, 1); HCBoard.stop(); HCBoard.pourList(); }
    HCBoard.changed();
  },

  /* render the photo of a side into a world-frame canvas (same as Detect Vias) */
  worldShot(side, maxPx){
    const l = (State.layers || []).find(x => x.side === side && x.img) || (State.layers || []).find(x => x.img);
    if (!l) throw new Error("Load a PCB photo first.");
    const L = layerLinear(l), hw = l.img.width / 2, hh = l.img.height / 2;
    const cs = [[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([u,v]) => ({ x: l.tx + L.a*u + L.c*v, y: l.ty + L.b*u + L.d*v }));
    const x0 = Math.min(...cs.map(p => p.x)), y0 = Math.min(...cs.map(p => p.y));
    const x1 = Math.max(...cs.map(p => p.x)), y1 = Math.max(...cs.map(p => p.y));
    const s = Math.min(1, (maxPx || 2000) / Math.max(x1 - x0, y1 - y0));
    const c = HCPhoto.renderLayer(l, x0, y0, Math.round((x1 - x0) * s), Math.round((y1 - y0) * s), s);
    return { c, x0, y0, s };
  },
  async post(url, shot, meta){
    const blob = await new Promise(r => shot.c.toBlob(r, "image/png"));
    const f = new FormData(); f.set("image", blob, "board.png"); f.set("meta", JSON.stringify(meta));
    const r = await fetch(url, { method: "POST", body: f, signal: AbortSignal.timeout(90000) });
    if (!r.ok) throw new Error((await r.text()).replace(/^\{"detail":"?|"?\}$/g, "").slice(0, 160));
    return r.json();
  },
  toWorldPts(shot, pts){
    const path = { pts: pts.map(p => ({ x: p.x / shot.s + shot.x0, y: p.y / shot.s + shot.y0, t: p.t, hi: null, ho: null })) };
    path.pts.forEach((p, i) => { if (p.t === "c") HCBoard.smooth(path, i); });
    return path.pts;
  },
  async autoBorder(){
    try {
      HCBoard.status("Finding the board edge on the Front photo…");
      const shot = HCBoard.worldShot("front", 2000);
      const out = await HCBoard.post("/api/auto-border", shot, { pxPerMm: State.pxPerMm * shot.s, tolMm: 0.3, closeMm: 10 });
      pushUndo("Auto Border");
      HCBoard.ensure(); State.hcOutline.length = 0;
      State.hcOutline.push({ id: nextId(), pts: HCBoard.toWorldPts(shot, out.pts) });
      HCBoard.start("outline");
      HCBoard.changed();
      const w = (Math.sqrt(out.areaMm2)).toFixed(0);
      HCBoard.status(`Border found: ${out.pts.length} anchors, ~${out.areaMm2} mm². Drag anchors to the real edge, use Curve on rounded corners, then Done.`);
    } catch(e){ HCBoard.status("Auto Border: " + e.message); }
  },
  async fillAt(w){
    const side = HCBoard.pourSide();
    try {
      HCBoard.status("Filling copper area from the " + side + " photo…");
      const shot = HCBoard.worldShot(side, 2400);
      const tol = +(document.getElementById("hcb-pour-tol") || {}).value || 24;
      const outl = HCBoard.outlinePoly();
      if (outl && !HCBoard.inside(outl, w.x, w.y)) throw new Error("that point is outside the board border");
      const clip = outl ? outl.map(p => [Math.round((p.x - shot.x0) * shot.s), Math.round((p.y - shot.y0) * shot.s)]) : null;
      const out = await HCBoard.post("/api/pour-fill", shot, { pxPerMm: State.pxPerMm * shot.s,
        seed: [Math.round((w.x - shot.x0) * shot.s), Math.round((w.y - shot.y0) * shot.s)], tol, clip });
      pushUndo("pour from photo");
      HCBoard.ensure();
      const pr = { id: nextId(), side, netId: HCBoard.pourNet(), pts: HCBoard.toWorldPts(shot, out.pts) };
      State.hcPours.push(pr);
      HCBoard.edit = { kind: "pour", id: pr.id, mode: "select", sel: -1 };
      HCBoard.pourList(); HCBoard.changed();
      HCBoard.status(`Pour added (${out.areaMm2} mm², ${out.pts.length} anchors). Adjust it, then “Join pads & vias inside”.`);
    } catch(e){ HCBoard.status("Fill: " + e.message); }
  },

  /* ---------------- pours ---------------- */
  pourSide(){ const s = document.getElementById("hcb-pour-side"); return s ? s.value : "front"; },
  pourNet(){
    const name = ((document.getElementById("hcb-pour-net") || {}).value || "GND").trim() || "GND";
    const n = findNetByName(name) || findNetByName(name.toUpperCase()) || createNet(name);
    return n.id;
  },
  joinInside(){
    const pr = HCBoard.target();
    if (!pr || HCBoard.edit.kind !== "pour"){ HCBoard.status("Select a pour first."); return; }
    const poly = HCBoard.flatten(pr, 16);
    pushUndo("join pour " + (getNet(pr.netId) || {}).name);
    let keep = pr.netId, n = 0, refused = 0;
    const join = (id) => { if (id == null || id === keep) return true; const k = mergeNets(keep, id); if (k == null) return false; keep = k; return true; };
    for (const v of State.vias){
      if (!viaOnSide(v, pr.side) || !HCBoard.inside(poly, v.x, v.y)) continue;
      if (join(v.netId)){ v.netId = keep; n++; } else refused++;
    }
    for (const c of State.components){
      const fp = compFootprint(c);
      c.pins.forEach((p, i) => {
        const f = fp.pins[i]; if (!f || p.nc) return;
        const tht = f.shape === "circle" && f.tht !== false;
        if (!tht && c.side !== pr.side) return;
        const wp = pinWorldPos(c, f);
        if (!HCBoard.inside(poly, wp.x, wp.y)) return;
        if (join(p.netId)){ p.netId = keep; n++; } else refused++;
      });
    }
    for (const t of State.traces){
      if (t.side !== pr.side || !t.points.length) continue;
      const a = t.points[0], b = t.points[t.points.length - 1];
      if (HCBoard.inside(poly, a.x, a.y) || HCBoard.inside(poly, b.x, b.y)){ if (join(t.netId)){ t.netId = keep; n++; } else refused++; }
    }
    pr.netId = keep;
    UI.refreshNets && UI.refreshNets(); HCBoard.changed();
    HCBoard.status(`${n} pad(s)/via(s)/trace(s) joined to ${(getNet(keep) || {}).name}` + (refused ? `; ${refused} skipped (would short two protected nets)` : "") + ".");
  },
  pourList(){
    const box = document.getElementById("hcb-pours"); if (!box) return;
    HCBoard.ensure(); box.replaceChildren();
    for (const p of State.hcPours){
      const row = document.createElement("label"); row.className = "hcb-pour-row";
      const r = document.createElement("input"); r.type = "radio"; r.name = "hcb-pour";
      r.checked = !!(HCBoard.edit && HCBoard.edit.kind === "pour" && HCBoard.edit.id === p.id);
      r.onchange = () => { HCBoard.start("pour", p.id); HCBoard.pourList(); };
      row.append(r, document.createTextNode(` ${(getNet(p.netId) || {}).name || "?"} · ${p.side} · ${p.pts.length} pts`));
      box.append(row);
    }
    if (!State.hcPours.length) box.textContent = "No pours yet.";
  },

  /* ---------------- drawing ---------------- */
  pathOf(ctx, path){
    ctx.beginPath();
    const n = path.pts.length; if (!n) return;
    ctx.moveTo(path.pts[0].x, path.pts[0].y);
    for (let i = 0; i < n; i++){
      if (i === n - 1 && n < 3) break;
      const [, c1, c2, b] = HCBoard.seg(path, i);
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, b.x, b.y);
    }
    if (n >= 3) ctx.closePath();
  },
  overlay(ctx){
    HCBoard.ensure();
    const z = View.zoom, fx = View.flip ? -1 : 1, side = (typeof effDrawSide === "function") ? effDrawSide() : "front";
    ctx.save();
    ctx.translate(View.panX + (View._paneDX || 0), View.panY); ctx.scale(z * fx, z);
    if (!View.hideTraces) for (const p of State.hcPours){
      if (p.pts.length < 2) continue;
      const col = (typeof netColor === "function" && p.netId) ? netColor(p.netId) : "#c87533";
      HCBoard.pathOf(ctx, p);
      ctx.globalAlpha = p.side === side ? 0.28 : 0.08; ctx.fillStyle = col; ctx.fill();
      ctx.globalAlpha = p.side === side ? 0.9 : 0.25; ctx.strokeStyle = col; ctx.lineWidth = 1.5 / z;
      ctx.setLineDash([6 / z, 4 / z]); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
    const o = HCBoard.outline();
    if (o && o.pts.length >= 2){ HCBoard.pathOf(ctx, o); ctx.strokeStyle = HCBoard.COL; ctx.lineWidth = 2.5 / z; ctx.stroke(); }
    const path = HCBoard.target();
    if (path){
      const ed = HCBoard.edit, r = 5 / z;
      for (let i = 0; i < path.pts.length; i++){
        const p = path.pts[i], selp = i === ed.sel;
        if (selp) for (const h of ["hi", "ho"]) if (p[h]){
          ctx.strokeStyle = "#9fd3ff"; ctx.lineWidth = 1 / z;
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p[h].x, p[h].y); ctx.stroke();
          ctx.fillStyle = "#9fd3ff"; ctx.beginPath(); ctx.arc(p[h].x, p[h].y, r * 0.8, 0, 7); ctx.fill();
        }
        ctx.fillStyle = selp ? "#ff3df2" : (ed.kind === "outline" ? HCBoard.COL : "#ffffff");
        ctx.strokeStyle = "#000"; ctx.lineWidth = 1 / z;
        ctx.beginPath();
        if (p.t === "c") ctx.arc(p.x, p.y, r, 0, 7); else ctx.rect(p.x - r, p.y - r, 2 * r, 2 * r);
        ctx.fill(); ctx.stroke();
      }
    }
    ctx.restore();
  },

  /* ---------------- UI ---------------- */
  status(t){ const el = document.getElementById("hcb-status") || document.getElementById("hc-photo-status"); if (el && t) el.textContent = t; },
  panel(){
    for (const bar of document.querySelectorAll(".hcb-bar")){
      const kind = bar.dataset.kind, ed = HCBoard.edit, on = ed && ed.kind === kind;
      bar.classList.toggle("editing", !!on);
      for (const b of bar.querySelectorAll("[data-mode]")) b.classList.toggle("active", !!(on && ed.mode === b.dataset.mode));
    }
    const st = document.getElementById("hcb-outline-info");
    if (st){ const o = HCBoard.outline(); st.textContent = o ? `${o.pts.length} anchors` : "no outline yet"; }
  },
  toolbar(kind){
    const bar = document.createElement("div"); bar.className = "hcb-bar"; bar.dataset.kind = kind;
    const B = (icon, label, fn, mode) => { const b = document.createElement("button"); b.type = "button";
      b.innerHTML = `<span class="ic">${icon}</span>${label}`; b.title = label; if (mode) b.dataset.mode = mode; b.onclick = fn; bar.append(b); return b; };
    const need = (f) => () => { if (!HCBoard.edit || HCBoard.edit.kind !== kind){ if (kind === "outline") HCBoard.start("outline"); else { HCBoard.status("Select or create a pour first."); return; } } f(); };
    B("✎", "Draw", need(() => HCBoard.setMode("draw")), "draw");
    B("＋", "Add anchor", need(() => HCBoard.setMode("add")), "add");
    B("◆", "Sharp", need(() => HCBoard.convert("s")));
    B("◯", "Curve", need(() => HCBoard.convert("c")));
    B("⌫", "Delete point", need(() => HCBoard.delAnchor()));
    B("🗑", kind === "outline" ? "Clear outline" : "Delete pour", need(() => HCBoard.clearTarget()));
    return bar;
  },
  injectUI(){
    const sec = document.querySelector('section[aria-label="Photo automation"]');
    if (!sec || document.getElementById("hcb-steps")) return;
    const css = document.createElement("style");
    css.textContent = `#hcb-steps details{border:1px solid #2e3742;border-radius:6px;margin:4px 0;background:#161b22}
      #hcb-steps summary{cursor:pointer;padding:6px 8px;font-weight:600;list-style:none;display:flex;gap:6px;align-items:center}
      #hcb-steps summary::-webkit-details-marker{display:none}
      #hcb-steps summary .n{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;background:#2a3340;font-size:11px}
      #hcb-steps details[open] summary .n{background:#f2d14b;color:#000}
      #hcb-steps details[open] summary::after{content:"▾";margin-left:auto}#hcb-steps summary::after{content:"▸";margin-left:auto;opacity:.6}
      #hcb-steps .body{padding:2px 8px 8px;display:flex;flex-direction:column;gap:6px}
      #hcb-steps .row{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
      .hcb-bar{display:flex;flex-wrap:wrap;gap:3px}.hcb-bar button{padding:2px 6px;font-size:11px}
      .hcb-bar button .ic{margin-right:3px}.hcb-bar button.active{background:#f2d14b;color:#000}
      .hcb-bar.editing{outline:1px dashed #f2d14b;outline-offset:2px;border-radius:4px}
      .hcb-pour-row{display:block;font-size:11px}#hcb-steps .muted{font-size:11px;opacity:.75}`;
    document.head.appendChild(css);
    const $ = (id) => document.getElementById(id);
    const wrap = document.createElement("div"); wrap.id = "hcb-steps";
    const step = (n, title, hint, open) => { const d = document.createElement("details"); d.setAttribute("name", "hcb-steps"); if (open) d.open = true;
      d.innerHTML = `<summary><span class="n">${n}</span>${title}</summary><div class="body"></div>`;
      d.querySelector("summary").title = hint; wrap.append(d); return d.querySelector(".body"); };

    // 1. Border
    const s1 = step(1, "Board border", "Detect or draw the physical board edge, then adjust its outline.", true);
    const r1 = document.createElement("div"); r1.className = "row";
    const ab = document.createElement("button"); ab.type = "button"; ab.textContent = "Auto Border"; ab.title = "Find the board edge on the Front photo"; ab.onclick = () => HCBoard.autoBorder();
    const done = document.createElement("button"); done.type = "button"; done.textContent = "Done"; done.title = "Finish editing the border";
    done.onclick = () => { HCBoard.stop(); HCBoard.status("Border saved. It now shapes the 3D view and exports as Edge.Cuts."); };
    const info = document.createElement("span"); info.id = "hcb-outline-info"; info.className = "muted";
    r1.append(ab, done, info);
    s1.append(r1, HCBoard.toolbar("outline"));
    const tip = document.createElement("div"); tip.className = "muted"; tip.textContent = "Drag anchors; Alt-drag a handle to break a curve; Delete removes the selected anchor.";
    s1.append(tip);

    // 2. Parts
    const s2 = step(2, "AutoPlace parts", "Preview suggested footprints from the selected photo before placing them.");
    s2.append($("hc-photo-place"));
    const t2 = document.createElement("div"); t2.className = "muted"; t2.textContent = "Uses the selected photo layer. Then reposition/rotate parts so their pads sit on the photo.";
    s2.append(t2);

    // 3. Vias
    const s3 = step(3, "Detect vias", "Compare the aligned photos for candidate vias, then confirm each one.");
    s3.append($("hc-photo-via"));
    const v = document.createElement("div"); v.className = "row";
    v.innerHTML = `<label class="muted">Match radius <input id="hc-via-tol" type="number" value="0.45" min="0.1" max="2" step="0.05" style="width:4.5em"> mm</label>
      <label class="muted">Min score <input id="hc-via-front" type="number" value="0.55" min="0.3" max="0.95" step="0.05" style="width:4.5em"></label>`;
    s3.append(v);

    // 4. Trace
    const s4 = step(4, "AutoTrace tracks", "Preview likely copper paths between known pads and vias, then apply the ones you verify.");
    const aligned = $("hc-photo-aligned").closest("p");
    const det = $("hc-photo-polarity").closest("details");
    const traceReview = document.createElement("div"); traceReview.id = "hc-photo-trace-review";
    s4.append($("hc-photo-trace"), $("hc-photo-trace-progress"), $("hc-photo-trace-status"), aligned, det, traceReview);
    const pt = document.createElement("div");
    pt.innerHTML = `<div style="font-weight:600;margin-top:4px" title="Draw or detect a wide copper area, then review which pads and vias connect to its net.">Copper pours (ground / antenna)</div>
      <div class="row"><label class="muted">Side <select id="hcb-pour-side"><option value="front">Front</option><option value="back">Back</option></select></label>
      <label class="muted">Net <input id="hcb-pour-net" value="GND" style="width:6em"></label>
      <label class="muted">Fill tol <input id="hcb-pour-tol" type="number" value="24" min="2" max="60" style="width:3.5em"></label></div>
      <div class="row"><button type="button" id="hcb-pour-fill">🪣 Fill from photo</button><button type="button" id="hcb-pour-join">Join pads &amp; vias inside</button><button type="button" id="hcb-pour-done">Done</button></div>`;
    s4.append(pt, HCBoard.toolbar("pour"));
    const pl = document.createElement("div"); pl.id = "hcb-pours"; s4.append(pl);
    const st = document.createElement("p"); st.id = "hcb-status"; st.className = "panel-hint"; st.setAttribute("role", "status");
    st.textContent = "Start with the board border, then work down the steps.";

    const title = sec.querySelector(".panel-title");
    title.after(wrap);
    wrap.after(st);
    $("hc-photo-status").style.display = "none";
    // Shared status for parts and vias; Trace reports next to its own button.
    new MutationObserver(() => { st.textContent = $("hc-photo-status").textContent; }).observe($("hc-photo-status"), { childList: true, characterData: true, subtree: true });

    // exclusive accordion (native `name` where supported, JS fallback) + edit mode per step
    // Nested details (Trace contrast settings) aren't accordion steps.
    const all = [...wrap.children].filter(d => d.matches("details"));
    all.forEach((d, i) => d.addEventListener("toggle", () => {
      if (d.open) all.forEach(o => { if (o !== d) o.open = false; });
      if (i === 0){ if (d.open){ if (HCBoard.outline()) HCBoard.start("outline"); } else if (HCBoard.edit && HCBoard.edit.kind === "outline") HCBoard.stop(); }
      if (i === 3 && !d.open && HCBoard.edit && HCBoard.edit.kind === "pour") HCBoard.stop();
    }));
    $("hcb-pour-fill").onclick = () => {
      if (!HCBoard.edit || HCBoard.edit.kind !== "pour") HCBoard.edit = { kind: "pour", id: null, mode: "fill", sel: -1 };
      else HCBoard.edit.mode = "fill";
      HCBoard.panel(); HCBoard.status("Click inside a copper area (ground plane, antenna) on the " + HCBoard.pourSide() + " photo.");
    };
    $("hcb-pour-join").onclick = () => HCBoard.joinInside();
    $("hcb-pour-done").onclick = () => { HCBoard.stop(); HCBoard.pourList(); };
    // the pour toolbar's Draw with no pour selected starts a new one
    const pd = wrap.querySelector('.hcb-bar[data-kind="pour"] [data-mode="draw"]');
    pd.onclick = () => { HCBoard.edit = { kind: "pour", id: null, mode: "draw", sel: -1 }; HCBoard.panel(); HCBoard.status("Click points around the copper area; click the first point or press Enter to close."); };
    HCBoard.pourList(); HCBoard.panel();
  },

  install(){
    HCBoard.ensure();
    HCBoard.injectUI();
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => HCBoard.down(e), true);
    window.addEventListener("pointermove", e => { if (HCBoard.drag){ HCBoard.move(e); e.stopImmediatePropagation(); } }, true);
    window.addEventListener("pointerup", e => { if (HCBoard.drag){ HCBoard.up(e); e.stopImmediatePropagation(); } }, true);
    host.addEventListener("dblclick", e => { if (HCBoard.edit) e.stopImmediatePropagation(); }, true);
    window.addEventListener("keydown", e => {
      const t = e.target; if (!HCBoard.edit || (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName))) return;
      if (e.key === "Delete" || e.key === "Backspace"){ e.preventDefault(); e.stopImmediatePropagation(); HCBoard.delAnchor(); }
      else if (e.key === "Escape"){ e.stopImmediatePropagation(); if (HCBoard.edit.mode !== "select") HCBoard.setMode("select"); else HCBoard.stop(); }
      else if (e.key === "Enter" && HCBoard.edit.mode === "draw"){ e.preventDefault(); HCBoard.setMode("select"); }
    }, true);
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){ const r = dw.apply(this, arguments); try { HCBoard.overlay(ctx); } catch(e){} return r; };
    // after undo/redo/load the arrays are replaced — keep panel lists current
    const ru = window.requestRender;
    let last = null;
    window.requestRender = function(){ if (State.hcPours !== last){ last = State.hcPours; setTimeout(() => { HCBoard.pourList(); HCBoard.panel(); }, 0); } return ru.apply(this, arguments); };
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCBoard.install());
else HCBoard.install();
