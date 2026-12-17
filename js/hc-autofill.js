/* ===== hc-autofill.js — fill copper areas from the photo (copper pen helpers) =====
   Autofill zone: click a trace (picks the net), then click an area: the area is flood-filled
   on the side's PHOTO (pixels of the same copper colour as where you clicked), never
   crossing other nets' copper (+0.4 mm clearance) or the board edge. With no photo the fill
   takes all free space up to other nets' copper and the edge (a KiCad-style zone fill).
   Autofill all: every net with traces on this side is grown from its traces over the
   copper area it sits on (largest nets first); nets that are only a thin track stay traces.
   A fill is a painted-plane polygon ["p", pts, 1] (flag 1 = a fill: it was built to keep clear
   of other nets, so it never shorts them; other nets' copper inside it is cut out with
   clearance on screen, in Gerbers and by KiCad's zone filler). Same-net traces it covers are
   absorbed into it (the trace objects go; vias, parts, labels, silkscreen stay).
   One undo step per fill. */
"use strict";
const HCFill = {
  mode: null,            // null | "pick" (click a trace) | "area" (click the area)
  net: null,
  tolKey: "pcbreveng.fillTol",
  tol(){ const v = parseFloat((document.getElementById("fill-tol") || {}).value); return Number.isFinite(v) ? v : 40; },
  ppm(){ return State.pxPerMm > 0 ? State.pxPerMm : 10; },

  /* ---------- raster grid over the board ---------- */
  grid(){
    let poly = typeof HCBoard !== "undefined" ? HCBoard.outlinePoly() : null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const ext = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
    if (poly && poly.length >= 3) for (const q of poly) ext(q.x, q.y);
    else { poly = null;
      for (const c of State.components) ext(c.x, c.y);
      for (const t of State.traces) for (const q of t.points) ext(q.x, q.y);
      for (const v of State.vias) ext(v.x, v.y);
      const m = 3 * this.ppm(); x0 -= m; y0 -= m; x1 += m; y1 += m; }
    let s = 0.08 * this.ppm();
    const area = (x1 - x0) * (y1 - y0); if (area / (s * s) > 2.2e6) s = Math.sqrt(area / 2.2e6);
    const gw = Math.ceil((x1 - x0) / s) + 1, gh = Math.ceil((y1 - y0) / s) + 1;
    return { x0, y0, s, gw, gh, poly };
  },
  canvas(G){
    const cv = document.createElement("canvas"); cv.width = G.gw; cv.height = G.gh;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.setTransform(1 / G.s, 0, 0, 1 / G.s, -G.x0 / G.s, -G.y0 / G.s);
    return [cv, ctx];
  },
  alphaMask(ctx, G){
    const d = ctx.getImageData(0, 0, G.gw, G.gh).data, m = new Uint8Array(G.gw * G.gh);
    for (let i = 0; i < m.length; i++) m[i] = d[i * 4 + 3] > 8 ? 1 : 0;
    return m;
  },
  photo(side, G){
    const l = (State.layers || []).find(l => l.img && l.img.width && l.side === side && l.visible !== false) ||
              (State.layers || []).find(l => l.img && l.img.width && l.side === side);
    if (!l) return null;
    const [, ctx] = this.canvas(G);
    ctx.translate(l.tx, l.ty);
    if (l.warp) ctx.transform(l.warp.a, l.warp.b, l.warp.c, l.warp.d, 0, 0);
    else { ctx.rotate(l.rot * Math.PI / 180); ctx.scale(l.scale * (l.mirror ? -1 : 1), l.scale); }
    try { ctx.drawImage(l.img, -l.img.width / 2, -l.img.height / 2); return ctx.getImageData(0, 0, G.gw, G.gh).data; }
    catch(e){ console.warn("autofill: photo not readable", e); return null; }
  },
  /* draw copper of the nets `keep(netId)` selects on `side`, grown by `grow` world px */
  drawCopper(ctx, side, keep, grow){
    const k = this.ppm();
    ctx.fillStyle = ctx.strokeStyle = "#000"; ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const t of State.traces){
      if (t.side !== side || t.points.length < 1 || !keep(t.netId)) continue;
      ctx.lineWidth = (t.width || 3) + 2 * grow; ctx.beginPath(); ctx.moveTo(t.points[0].x, t.points[0].y);
      for (const q of t.points.slice(1)) ctx.lineTo(q.x, q.y); if (t.points.length === 1) ctx.lineTo(t.points[0].x + 0.01, t.points[0].y); ctx.stroke();
    }
    for (const v of State.vias){ if (!viaOnSide(v, side) || !keep(v.netId)) continue;
      ctx.beginPath(); ctx.arc(v.x, v.y, (v.r || State.viaR) + grow, 0, Math.PI * 2); ctx.fill(); }
    for (const c of State.components){
      const fp = compFootprint(c), s = c.scale || 1;
      c.pins.forEach((p, i) => { const f = fp.pins[i]; if (!f || !keep(p.netId)) return;
        const tht = f.shape === "circle" && f.tht !== false; if (!tht && c.side !== side) return;
        const q = pinWorldPos(c, f), w = f.w * s * k, h = f.h * s * k;
        ctx.save(); ctx.translate(q.x, q.y); ctx.rotate((c.rot || 0) * Math.PI / 180); ctx.beginPath();
        if (f.shape === "circle") ctx.arc(0, 0, Math.max(w, h) / 2 + grow, 0, Math.PI * 2);
        else ctx.rect(-w / 2 - grow, -h / 2 - grow, w + 2 * grow, h + 2 * grow);
        ctx.fill(); ctx.restore(); });
    }
    if (typeof HCPlane !== "undefined") for (const pl of HCPlane.planes(side)){
      if (!keep(pl.netId)) continue;
      for (const sh of pl.shapes){
        if (sh[0] === "e" || sh[0] === "x") continue;
        const pts = sh[0] === "s" ? sh[2] : sh[1];
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y);
        if (sh[0] === "s"){ if (pts.length === 1) ctx.lineTo(pts[0].x + 0.01, pts[0].y); ctx.lineWidth = sh[1] + 2 * grow; ctx.stroke(); }
        else { ctx.closePath(); ctx.fill(); if (grow > 0){ ctx.lineWidth = 2 * grow; ctx.stroke(); } }
      }
    }
  },
  /* cells a fill of `net` may not enter: outside the board, other nets' copper + clearance */
  blocked(side, net, G, extra){
    const [, ctx] = this.canvas(G);
    if (G.poly){ ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillRect(0, 0, G.gw, G.gh); ctx.restore();
      ctx.globalCompositeOperation = "destination-out"; ctx.beginPath(); ctx.moveTo(G.poly[0].x, G.poly[0].y);
      for (const q of G.poly.slice(1)) ctx.lineTo(q.x, q.y); ctx.closePath(); ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      // keep the copper inside the board edge by the same distance as painted copper
      ctx.lineWidth = 2 * HCPlane.edge(); ctx.stroke(); }
    this.drawCopper(ctx, side, id => id !== net, HCPlane.clearance());
    const m = this.alphaMask(ctx, G);
    if (extra) for (let i = 0; i < m.length; i++) if (extra[i]) m[i] = 1;
    return m;
  },
  sameNet(side, net, G){ const [, ctx] = this.canvas(G); this.drawCopper(ctx, side, id => id === net, 0); return this.alphaMask(ctx, G); },
  cell(G, w){ const i = Math.floor((w.x - G.x0) / G.s), j = Math.floor((w.y - G.y0) / G.s); return i >= 0 && j >= 0 && i < G.gw && j < G.gh ? j * G.gw + i : -1; },
  refColour(photo, G, idx){
    const i0 = idx % G.gw, j0 = (idx / G.gw) | 0, R = [], Gc = [], Bc = [];
    for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++){
      const i = i0 + di, j = j0 + dj; if (i < 0 || j < 0 || i >= G.gw || j >= G.gh) continue;
      const o = (j * G.gw + i) * 4; R.push(photo[o]); Gc.push(photo[o + 1]); Bc.push(photo[o + 2]); }
    const med = a => a.sort((x, y) => x - y)[a.length >> 1];
    return [med(R), med(Gc), med(Bc)];
  },
  /* flood from the seeds over cells of the reference colour (or same-net copper) */
  flood(G, seeds, photo, blocked, allowed, region, tol){
    const n = G.gw * G.gh, q = new Int32Array(n); let added = 0;
    const tol2 = tol * tol;
    for (const sd of seeds){
      if (sd < 0 || region[sd] || blocked[sd]) continue;
      const ref = photo ? this.refColour(photo, G, sd) : null;
      const ok = c => {
        if (blocked[c] || region[c]) return false;
        if (allowed && allowed[c]) return true;
        if (!ref) return true;
        const o = c * 4, dr = photo[o] - ref[0], dg = photo[o + 1] - ref[1], db = photo[o + 2] - ref[2];
        return photo[o + 3] > 0 && dr * dr + dg * dg + db * db <= tol2;
      };
      if (!ok(sd) && !(allowed && allowed[sd])) continue;
      let h = 0, t = 0; q[t++] = sd; region[sd] = 1; added++;
      while (h < t){
        const c = q[h++], i = c % G.gw;
        const nb = [i > 0 ? c - 1 : -1, i < G.gw - 1 ? c + 1 : -1, c - G.gw, c + G.gw];
        for (const d of nb){ if (d < 0 || d >= n || !ok(d)) continue; region[d] = 1; q[t++] = d; added++; }
      }
    }
    return added;
  },
  /* close pin-holes (silkscreen text, glare) one cell wide, never into blocked cells */
  smooth(G, region, blocked){
    const W = G.gw, H = G.gh, d = new Uint8Array(region);
    for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++){
      const c = j * W + i; if (region[c] || blocked[c]) continue;
      if ((region[c - 1] + region[c + 1] + region[c - W] + region[c + W]) >= 3) d[c] = 1;
    }
    region.set(d);
  },
  /* KiCad-style edges. The raster only decides WHERE the pour goes; its edges against other
     nets / the board edge must not be raster steps. So: (1) a 3x3 majority pass removes photo
     speckle, (2) the region is grown ~0.25 mm INTO the blocked band around other nets' copper
     and the board edge (never across it: the band is ≥ 0.6 mm wide) so its stair-stepped
     border is hidden there, and (3) the exact round clearance (0.4 mm around every via circle,
     pad ellipse / rectangle and curved trace) plus the 0.3 mm board-edge keep-out are then cut
     geometrically when drawn, in Gerbers and by KiCad's zone filler. Photo-traced edges are
     smoothed (Chaikin) so they read as drawn curves, not pixels. */
  refine(G, region, blocked){
    const W = G.gw, H = G.gh, n = W * H;
    // majority filter (twice) inside the allowed area
    for (let pass = 0; pass < 2; pass++){
      const out = new Uint8Array(region);
      for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++){
        const c = j * W + i; if (blocked[c]) continue;
        let s = 0; for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) s += region[c + dj * W + di];
        out[c] = s >= 5 ? 1 : 0;
      }
      region.set(out);
    }
    // grow into the blocked keep-out band only (hidden under the geometric clearance cut)
    const steps = Math.max(1, Math.round(0.25 * this.ppm() / G.s));
    let cur = region;
    for (let k = 0; k < steps; k++){
      const nx = new Uint8Array(cur);
      for (let c = 0; c < n; c++){
        if (cur[c] || !blocked[c]) continue;
        const i = c % W;
        if ((i > 0 && cur[c - 1]) || (i < W - 1 && cur[c + 1]) || (c >= W && cur[c - W]) || (c + W < n && cur[c + W])) nx[c] = 1;
      }
      cur = nx;
    }
    return cur;
  },
  chaikin(pts, iters){
    let p = pts;
    for (let k = 0; k < iters; k++){
      const o = [];
      for (let i = 0; i < p.length; i++){ const a = p[i], b = p[(i + 1) % p.length];
        o.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 }, { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 }); }
      p = o;
    }
    return p;
  },
  /* outer outlines of the filled region (marching squares) → world polygons */
  outlines(G, region){
    const W = G.gw + 2, H = G.gh + 2, v = (i, j) => (i < 1 || j < 1 || i > G.gw || j > G.gh) ? 0 : region[(j - 1) * G.gw + (i - 1)];
    const adj = new Map(), key = (x, y) => x * 65536 + y;
    const link = (a, b) => { const ka = key(a[0], a[1]), kb = key(b[0], b[1]);
      (adj.get(ka) || adj.set(ka, []).get(ka)).push(kb); (adj.get(kb) || adj.set(kb, []).get(kb)).push(ka); };
    for (let j = 0; j < H - 1; j++) for (let i = 0; i < W - 1; i++){
      const idx = v(i, j) * 8 + v(i + 1, j) * 4 + v(i + 1, j + 1) * 2 + v(i, j + 1);
      if (!idx || idx === 15) continue;
      const T = [2 * i + 1, 2 * j], R = [2 * i + 2, 2 * j + 1], B = [2 * i + 1, 2 * j + 2], L = [2 * i, 2 * j + 1];
      const segs = { 1:[[L,B]], 2:[[B,R]], 3:[[L,R]], 4:[[T,R]], 5:[[T,R],[L,B]], 6:[[T,B]], 7:[[T,L]], 8:[[T,L]],
                     9:[[T,B]], 10:[[T,L],[B,R]], 11:[[T,R]], 12:[[L,R]], 13:[[R,B]], 14:[[L,B]] }[idx];
      for (const [a, b] of segs) link(a, b);
    }
    const seen = new Set(), loops = [];
    for (const start of adj.keys()){
      if (seen.has(start)) continue;
      const loop = []; let prev = -1, cur = start;
      while (cur !== undefined && !seen.has(cur)){
        seen.add(cur); loop.push(cur);
        const nx = adj.get(cur).find(k => k !== prev && !seen.has(k)); prev = cur; cur = nx;
      }
      if (loop.length >= 4) loops.push(loop.map(k => ({ x: G.x0 + ((Math.floor(k / 65536)) / 2 - 0.5) * G.s, y: G.y0 + ((k % 65536) / 2 - 0.5) * G.s })));
    }
    const inPoly = HCPlane.inPoly, area = pts => { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y); return Math.abs(a / 2); };
    const minA = 0.25 * this.ppm() * this.ppm();
    // keep outer outlines only (depth 0); holes are other nets' copper, cut by clearance anyway
    return loops.filter(L => area(L) >= minA && !loops.some(o => o !== L && inPoly(o, L[0].x, L[0].y)))
                .map(L => { const sm = this.chaikin(L, 3);
                  return HCPen.simplify(sm.concat([sm[0]]), G.s * 0.35).slice(0, -1); }).filter(L => L.length >= 3);
  },

  /* ---------- actions ---------- */
  /* 4-neighbour dilation of `m` by `steps` cells, only into cells where ok(c) */
  dilate(G, m, steps, ok){
    const W = G.gw, n = W * G.gh; let cur = m;
    for (let k = 0; k < steps; k++){
      const nx = new Uint8Array(cur); let grew = 0;
      for (let c = 0; c < n; c++){
        if (cur[c] || !ok(c)) continue; const i = c % W;
        if ((i > 0 && cur[c - 1]) || (i < W - 1 && cur[c + 1]) || (c >= W && cur[c - W]) || (c + W < n && cur[c + W])){ nx[c] = 1; grew++; }
      }
      cur = nx; if (!grew) break;
    }
    return cur;
  },
  GAP_MM: 0.35,   // openings narrower than ~2x this between traces / pads count as closed
  /* Zone fill = the enclosed area around the click, like KiCad's island of a zone:
     - ALL drawn copper is a wall, the net's own traces too (before, the fill was allowed to run
       ALONG its own net's traces and came out in a far corner of the board);
     - small openings between trace ends / pads are closed (walls grown by GAP_MM for the flood,
       the fill is then grown back to the real clearance line, so it only peeks into a gap);
     - finally the fill takes in the same-net copper it touches (≤0.6 mm deep), joining it. */
  fillAt(side, net, w, opts){
    const G = this.grid(), photo = this.photo(side, G), blocked = this.blocked(side, net, G, opts && opts.extra);
    const same = this.sameNet(side, net, G), n = G.gw * G.gh, region = new Uint8Array(n);
    const sd = this.cell(G, w);
    if (sd < 0) return { error: "outside the board" };
    if (blocked[sd]) return { error: "that spot is another net's copper (or too close to it / the board edge)" };
    if (opts && opts.erase){                              // erase: the painted area itself is the region
      this.flood(G, [sd], photo, blocked, same, region, this.tol()); this.smooth(G, region, blocked);
      return { G, region: this.refine(G, region, blocked), photo: !!photo, cells: region.reduce((a, b) => a + b, 0) };
    }
    const wall = new Uint8Array(n); for (let c = 0; c < n; c++) wall[c] = blocked[c] || same[c] ? 1 : 0;
    const gap = Math.max(0, Math.round(this.GAP_MM * this.ppm() / G.s));
    let walls = this.dilate(G, wall, gap, () => true);
    if (walls[sd]) walls = wall;                         // clicked in a narrow spot: no gap closing there
    if (wall[sd]){                                       // clicked ON the net's own trace: start beside it
      const W = G.gw; let s2 = -1;
      for (let r = 1; r < 40 && s2 < 0; r++) for (const c of [sd - r, sd + r, sd - r * W, sd + r * W]) if (c >= 0 && c < n && !walls[c]){ s2 = c; break; }
      if (s2 < 0) return { error: "click in the empty area to fill, next to the trace" };
      this.flood(G, [s2], photo, walls, null, region, this.tol());
    } else this.flood(G, [sd], photo, walls, null, region, this.tol());
    // grow back to the real walls (the clearance line), then join touching same-net copper
    let reg = this.dilate(G, region, gap + 1, c => !wall[c]);
    reg = this.dilate(G, reg, Math.max(1, Math.round(0.6 * this.ppm() / G.s)), c => !!same[c] && !blocked[c]);
    region.set(reg);
    this.smooth(G, region, blocked);
    const cells = region.reduce((a, b) => a + b, 0);
    return { G, region: this.refine(G, region, blocked), photo: !!photo, cells };
  },
  commitRegion(side, net, G, region, label, noUndo){
    const polys = this.outlines(G, region);
    if (!polys.length) return 0;
    if (!noUndo) pushUndo(label || "autofill zone");
    const shapes = polys.map(pts => ["p", pts, 1]);
    const pl = HCPlane.of(side, net, true);
    for (const sh of shapes) pl.shapes.push(sh);
    // same-net (and netless) traces under the fill are absorbed: one copper area
    const hits = HCPen.contacts({ side, shapes });
    let absorbed = 0;
    for (const h of hits){
      if (h.kind === "plane") continue;
      if (h.netId == null && h.kind !== "pin"){ h.obj.netId = net; }
      if (h.kind === "trace" && h.obj.netId === net && !h.obj.mod && h.obj.side === side){
        const i = State.traces.indexOf(h.obj);
        if (i >= 0){ pl.shapes.push(["s", h.obj.width || State.traceW, h.obj.points.map(q => ({ x: q.x, y: q.y }))]); State.traces.splice(i, 1); absorbed++; }
      }
    }
    return { polys: polys.length, absorbed };
  },
  /* Erase mode: one click on painted / filled copper removes that connected area */
  eraseAt(side, w){
    const pl = HCPlane.planes(side).find(p => HCPlane.coversPt(p, w.x, w.y, 0));
    if (!pl){ UI.toast("Autofill erase: click on painted or filled copper"); return; }
    const r = this.fillAt(side, pl.netId, w, { erase: true });
    if (r.error){ UI.toast("Autofill erase: " + r.error); return; }
    const polys = this.outlines(r.G, r.region);
    if (!polys.length){ UI.toast("Autofill erase: nothing to erase there"); return; }
    pushUndo("autofill erase " + getNet(pl.netId).name);
    for (const pts of polys) pl.shapes.push(["x", pts]);
    this.refreshButtons(); HCPen.after();      // stays active: click more areas, Esc ends
    UI.setHint("Autofill erase: removed a " + getNet(pl.netId).name + " area · click another area, Esc to finish · Ctrl+Z undoes it");
  },
  eraseAll(){
    const side = UI.copperSide(), list = HCPlane.planes(side);
    if (!list.length){ UI.toast("No painted or filled copper on " + side); return; }
    if (!confirm("Erase ALL painted / filled copper on " + side + " (" + list.length + " net area(s))? Absorbed traces go with it. Ctrl+Z undoes it.")) return;
    pushUndo("erase all fills " + side);
    State.hcPours = State.hcPours.filter(p => !list.includes(p));
    HCPen.after();
    UI.setHint("Erased all painted / filled copper on " + side + " · Ctrl+Z undoes it");
  },
  zoneClick(w, e){
    const side = UI.copperSide();
    if (e && e.shiftKey && !HCPen.erasing() && this.mode === "area"){ this.mode = "pick"; }   // Shift+click: new net
    if (HCPen.erasing()){ this.eraseAt(side, w); return; }
    if (this.mode === "pick"){
      // same nearest-copper pick as the pen (and it sets the pen's join net too)
      const before = HCPen.target; HCPen.target = null; HCPen.pickTarget(w);
      if (!HCPen.targetNet()){ HCPen.target = before; HCPen.setTarget(before); return; }
      this.net = HCPen.targetNet(); this.mode = "area";
      UI.setHint("Autofill zone: " + getNet(this.net).name + " — now click inside the area to fill (Esc cancels)");
      this.refreshButtons(); requestRender(); return;
    }
    if (this.mode === "area"){
      const net = this.net, r = this.fillAt(side, net, w);
      if (r.error){ UI.toast("Autofill zone: " + r.error); return; }
      const G = r.G, total = G.gw * G.gh;
      if (r.cells > total * 0.6 && r.photo){ UI.toast("Autofill zone: that colour runs over most of the board — lower Tol and try again"); return; }
      const res = this.commitRegion(side, net, G, r.region, "autofill zone " + getNet(net).name);
      this.refreshButtons(); HCPen.after();      // stays active until Esc: keep clicking areas
      UI.setHint(res ? "Autofill zone: " + getNet(net).name + " filled (" + (r.cells * G.s * G.s / this.ppm() / this.ppm()).toFixed(1) + " mm²" +
        (res.absorbed ? ", " + res.absorbed + " trace(s) absorbed" : "") + (r.photo ? ", from the photo" : ", no photo: free space up to other nets") + ") · click the next area, Shift+click a trace for another net, Esc to finish"
        : "Autofill zone: nothing to fill there");
    }
  },
  fillAll(){
    const side = UI.copperSide(), G = this.grid(), photo = this.photo(side, G);
    if (!photo){ UI.toast("Autofill all needs the " + side + " photo layer (it reads the copper areas from the photo)"); return; }
    const nets = new Map();
    for (const t of State.traces) if (t.side === side && !t.mod && t.netId != null && getNet(t.netId) && t.points.length)
      nets.set(t.netId, (nets.get(t.netId) || 0) + t.points.length);
    const order = [...nets.keys()].sort((a, b) => nets.get(b) - nets.get(a));
    const claimed = new Uint8Array(G.gw * G.gh), grow = Math.max(1, Math.ceil(HCPlane.clearance() / G.s)), total = G.gw * G.gh;
    const done = []; let undone = false, absorbed = 0;
    for (const net of order){
      const blocked = this.blocked(side, net, G, this.dilate(G, claimed, grow)), allowed = this.sameNet(side, net, G);
      const region = new Uint8Array(total), seeds = [];
      for (const t of State.traces){ if (t.side !== side || t.netId !== net || t.mod) continue;
        for (let k = 0; k < t.points.length; k++){ const a = t.points[k], b = t.points[Math.min(k + 1, t.points.length - 1)];
          const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (0.3 * this.ppm())));
          for (let j = 0; j < n; j++) seeds.push(this.cell(G, { x: a.x + (b.x - a.x) * j / n, y: a.y + (b.y - a.y) * j / n })); } }
      const cells = this.flood(G, seeds, photo, blocked, allowed, region, this.tol());
      const own = allowed.reduce((s, v) => s + v, 0);
      // a fill only where the net sits on a real copper AREA, not just its own track
      if (cells < Math.max(1.5 * this.ppm() * this.ppm() / (G.s * G.s), 3 * own) || cells > total * 0.5) continue;
      this.smooth(G, region, blocked);
      if (!undone){ pushUndo("autofill all " + side); undone = true; }
      const r = this.commitRegion(side, net, G, this.refine(G, region, blocked), null, true);
      if (r){ absorbed += r.absorbed; done.push(getNet(net).name); for (let i = 0; i < total; i++) if (region[i]) claimed[i] = 1; }
    }
    HCPen.after();
    UI.setHint(done.length ? "Autofill all (" + side + "): filled " + done.length + " net(s): " + done.slice(0, 8).join(", ") + (done.length > 8 ? "…" : "") +
      (absorbed ? " · " + absorbed + " trace(s) absorbed" : "") + " · Ctrl+Z undoes all of it" : "Autofill all: no copper areas found under the traces on " + side + " (try a higher Tol)");
  },
  dilate(G, m, r){
    const W = G.gw, H = G.gh; let cur = m;
    for (let k = 0; k < r; k++){ const nx = new Uint8Array(cur);
      for (let j = 0; j < H; j++) for (let i = 0; i < W; i++){ const c = j * W + i; if (cur[c]) continue;
        if ((i > 0 && cur[c - 1]) || (i < W - 1 && cur[c + 1]) || (j > 0 && cur[c - W]) || (j < H - 1 && cur[c + W])) nx[c] = 1; }
      cur = nx; }
    return cur;
  },
  /* traces of a net that lie on (touch) one of its fills become part of the fill */
  absorbAll(){
    let n = 0, pushed = false;
    for (const pl of HCPlane.planes()){
      for (const t of State.traces.slice()){
        if (t.side !== pl.side || t.netId !== pl.netId || t.mod || !HCPlane.rawTrace(pl, t)) continue;
        if (!pushed){ pushUndo("absorb traces into fills"); pushed = true; }
        pl.shapes.push(["s", t.width || State.traceW, t.points.map(q => ({ x: q.x, y: q.y }))]);
        State.traces.splice(State.traces.indexOf(t), 1); n++;
      }
    }
    HCPen.after();
    UI.setHint(n ? "Absorbed " + n + " hand-drawn trace(s) into their fills (vias, parts, labels and silkscreen stay) · Ctrl+Z undoes it" : "No traces lie on a fill of their own net");
  },
  refreshButtons(){
    const er = typeof HCPen !== "undefined" && HCPen.erasing(), b = document.getElementById("fill-zone"), a = document.getElementById("fill-all");
    if (b){ b.classList.toggle("active", !!this.mode); b.setAttribute("aria-pressed", this.mode ? "true" : "false"); }
    if (b) b.textContent = this.mode === "pick" ? "Click a trace…" : this.mode === "area" ? "Click the area…" : er ? "Autoerase zone" : "Autofill zone";
    if (a) a.textContent = er ? "Erase all" : "Autofill all";
  },
  install(){
    const bar = document.getElementById("pen-bar"); if (!bar || document.getElementById("fill-zone")) return;
    bar.insertAdjacentHTML("beforeend",
      '<button type="button" id="fill-zone" class="tb-btn" title="Autofill zone: click a trace (it picks the net and colour), then click inside the copper area to fill. The fill follows the copper area in the photo and stays clear of other nets\' copper and the board edge; traces of that net under it are absorbed. Esc cancels.">Autofill zone</button>' +
      '<button type="button" id="fill-all" class="tb-btn" title="Autofill all: for every net with traces on this side, find the copper area its traces sit on in the photo and fill it with that net (thin tracks stay traces). Other nets are never crossed. One Ctrl+Z undoes it all.">Autofill all</button>' +
      '<label class="tb-label" for="fill-tol" title="Colour tolerance for the photo fill: higher = spreads over more varied copper shades, lower = stops at smaller colour changes">Tol</label>' +
      '<input id="fill-tol" type="number" min="5" max="150" step="5" value="40" style="width:46px" title="Colour tolerance for the photo fill: higher = spreads over more varied copper shades, lower = stops at smaller colour changes">' +
      '<label class="tb-label" for="plane-clear" title="Gap (mm) kept between painted / filled copper and copper of OTHER nets: traces, pads, vias. Applies on screen, to Autofill, Gerbers and the KiCad zones. Typical: 0.2 (fab minimum) to 0.5 (ground pours)">Gap</label>' +
      '<input id="plane-clear" type="number" min="0.1" max="3" step="0.05" style="width:52px" title="Gap (mm) kept between painted / filled copper and copper of OTHER nets: traces, pads, vias. Applies on screen, to Autofill, Gerbers and the KiCad zones. Typical: 0.2 (fab minimum) to 0.5 (ground pours)">' +
      '<button type="button" id="fill-absorb" class="tb-btn" title="Remove hand-drawn traces that lie on a fill of their own net: their copper becomes part of the fill. Vias, parts, labels and silkscreen stay.">Absorb traces</button>');
    this.refreshButtons();
    const clr = document.getElementById("plane-clear");
    clr.value = HCPlane.CLEAR_MM;
    clr.addEventListener("change", () => { HCPlane.CLEAR_MM = clr.value; clr.value = HCPlane.CLEAR_MM; markDirty(); requestRender();
      UI.setHint("Gap to other nets: " + HCPlane.CLEAR_MM + " mm (existing fills are re-cut on screen and in exports; re-run Autofill to fill into a smaller gap)"); });
    const tol = document.getElementById("fill-tol");
    try { const v = localStorage.getItem(this.tolKey); if (v) tol.value = v; } catch(e){}
    tol.addEventListener("change", () => { try { localStorage.setItem(this.tolKey, tol.value); } catch(e){} });
    document.getElementById("fill-zone").addEventListener("click", () => {
      // toggles; starts straight in the area step when the pen already has a join net
      const tn = HCPen.targetNet();
      this.mode = this.mode ? null : (HCPen.erasing() || tn != null ? "area" : "pick"); this.net = this.mode && !HCPen.erasing() ? tn : null; this.refreshButtons();
      if (this.mode === "area" && this.net != null){ UI.setHint("Autofill zone: " + getNet(this.net).name + " — click inside each area to fill · Shift+click a trace for another net · Esc to finish"); return; }
      if (this.mode) UI.setHint(HCPen.erasing() ? "Autofill erase: click inside the painted / filled area to remove (Esc cancels)" : "Autofill zone: click a trace of the net to fill with (Esc cancels)"); });
    document.getElementById("fill-all").addEventListener("click", () => HCPen.erasing() ? this.eraseAll() : this.fillAll());
    const modeSel = document.getElementById("pen-mode");
    if (modeSel){
      try { const v = localStorage.getItem("pcbreveng.penMode"); if (v) modeSel.value = v; } catch(e){}
      modeSel.addEventListener("change", () => { try { localStorage.setItem("pcbreveng.penMode", modeSel.value); } catch(e){} this.mode = null; this.refreshButtons(); requestRender(); });
    }
    document.getElementById("fill-absorb").addEventListener("click", () => this.absorbAll());
    window.addEventListener("keydown", e => { if (e.key === "Escape" && this.mode){ this.mode = null; this.refreshButtons(); UI.setHint("Autofill zone off"); } }, true);
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => {
      if (!this.mode || Tools.name !== "pen" || e.button !== 0 || Keys.space) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const pt = canvasPoint(e); this.zoneClick(screenToWorld(pt.x, pt.y), e);
    }, true);
    this.refreshButtons();
    const st = window.setTool;
    window.setTool = function(name){ if (name !== "pen" && HCFill.mode){ HCFill.mode = null; HCFill.refreshButtons(); } return st.apply(this, arguments); };
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCFill.install()); else HCFill.install();
