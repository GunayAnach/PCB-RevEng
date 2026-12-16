/* ===== hc-pen.js — Copper pen (etch-resist marker) =====
   Like the resist pens used for hand-etched boards: paint where copper should STAY.
   Each stroke is a wide, round-ended copper track on the current copper side, so it is
   plain KiCad copper (exported as tracks of that width), joins connectivity, colours
   like its net, and is selectable / deletable like any trace.

   · The stroke takes the net of the copper it lands on (pad, via, trace, earlier stroke).
   · Netless copper it covers (e.g. an unassigned via) joins that net.
   · A stroke that would touch copper of TWO different nets is refused with an error and
     the clashing copper flashes red: nothing is changed.
   · Each stroke is one undo step (Ctrl+Z steps back one stroke at a time).
   · Size: the slider in the pen bar, or [ and ] while the pen is active. */
"use strict";
const HCPen = {
  pts: null, side: null, cursor: null, flash: null, hits: null,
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

  /* ---------- contact test: everything of `side` this stroke's copper touches ---------- */
  contacts(t){
    const out = [], bb = traceBBox(t);
    for (const o of State.traces){
      if (o === t || o.side !== t.side || o.points.length < 2) continue;
      if (!bboxOverlap(bb, traceBBox(o))) continue;
      if (tracesOverlap(t, o)) out.push({ kind: "trace", obj: o, netId: o.netId });
    }
    for (const v of State.vias) if (viaTouchesTrace(v, t)) out.push({ kind: "via", obj: v, netId: v.netId });
    for (const c of State.components){
      const fp = compFootprint(c);
      c.pins.forEach((p, i) => {
        const f = fp.pins[i]; if (!f || f.name === "NPTH" || p.nc) return;
        const tht = f.shape === "circle" && f.tht !== false;
        if (!tht && c.side !== t.side) return;
        for (let k = 1; k < t.points.length; k++)
          if (padHitsSeg(c, f, t.points[k - 1], t.points[k], t.width / 2, 0)){ out.push({ kind: "pin", obj: p, comp: c, f, netId: p.netId }); break; }
      });
    }
    return out;
  },
  netsOf(list){ return [...new Set(list.map(h => h.netId).filter(id => id != null && getNet(id)))]; },

  /* ---------- pointer ---------- */
  world(e){ const pt = canvasPoint(e); updatePane(pt); return screenToWorld(pt.x, pt.y); },
  down(e){
    if (!HCPen.active() || e.button !== 0 || Keys.space) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (typeof mpDenied === "function" && mpDenied("editTraces", "paint copper")) return;
    const w = HCPen.world(e);
    HCPen.side = UI.copperSide(); HCPen.pts = [w]; HCPen.hits = null;
    try { View.canvas.setPointerCapture(e.pointerId); } catch(_){}
    requestRender();
  },
  move(e){
    if (!HCPen.active()) return;
    const w = HCPen.world(e); HCPen.cursor = w;
    if (HCPen.pts){
      e.stopImmediatePropagation();
      const last = HCPen.pts[HCPen.pts.length - 1];
      if (Math.hypot(w.x - last.x, w.y - last.y) >= Math.max(HCPen.wpx() / 6, 1.5 / View.zoom)) HCPen.pts.push(w);
      // live colour: the net the stroke is currently landing on
      if (HCPen.pts.length % 4 === 0){
        const nets = HCPen.netsOf(HCPen.contacts(HCPen.trace(HCPen.pts)));
        HCPen.hits = nets;
      }
    }
    requestRender();
  },
  up(e){
    if (!HCPen.pts) return;
    e.stopImmediatePropagation();
    const pts = HCPen.pts; HCPen.pts = null; HCPen.hits = null;
    HCPen.commit(pts);
    requestRender();
  },
  trace(pts){
    let p = pts.length > 1 ? HCPen.simplify(pts, HCPen.wpx() * 0.12) : [pts[0], { x: pts[0].x + 0.01, y: pts[0].y }];
    return { id: -1, side: HCPen.side, netId: null, points: p.map(q => ({ x: q.x, y: q.y })), width: HCPen.wpx(), pen: true };
  },
  simplify(pts, tol){
    if (pts.length < 3) return pts.slice();
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length){
      const [a, b] = st.pop(); let md = -1, mi = -1;
      for (let i = a + 1; i < b; i++){ const d = distToSeg(pts[i].x, pts[i].y, pts[a], pts[b]); if (d > md){ md = d; mi = i; } }
      if (md > tol){ keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  },
  commit(pts){
    const t = HCPen.trace(pts);
    const hits = HCPen.contacts(t), nets = HCPen.netsOf(hits);
    if (nets.length > 1){
      HCPen.flash = { items: hits.filter(h => h.netId != null), until: Date.now() + 2500, stroke: t };
      setTimeout(requestRender, 2600);
      (UI.warn || UI.toast)("Pen stroke NOT applied: it would short " + nets.map(id => getNet(id).name).join(" and ") +
        ". The clashing copper is flashing red. Paint around it or use a smaller pen ( [ ).");
      return;
    }
    pushUndo("pen stroke");
    let netId = nets[0];
    if (netId == null){
      const want = ((document.getElementById("pen-net") || {}).value || "").trim();
      netId = (want ? (findNetByName(want) || createNet(want)) : createNet()).id;
    }
    t.id = nextId(); t.netId = netId;
    State.traces.push(t);
    let adopted = 0;
    for (const h of hits) if (h.netId == null){ h.obj.netId = netId; adopted++; }
    markDirty(); UI.refreshNets && UI.refreshNets(); HCPcbWiring && (HCPcbWiring._cache = null);
    UI.setHint("Pen: painted " + (getNet(netId) || {}).name + (adopted ? " · " + adopted + " netless item(s) joined it" : "") +
      (nets.length ? "" : " · touched no copper, so it got its own net") + " · Ctrl+Z removes the last stroke");
  },

  /* ---------- drawing ---------- */
  overlay(ctx){
    const z = View.zoom, fx = View.flip ? -1 : 1;
    const strokeOf = (pts, w, col, a) => {
      ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y);
      if (pts.length === 1) ctx.lineTo(pts[0].x + 0.01, pts[0].y); ctx.stroke();
    };
    ctx.save();
    ctx.translate(View.panX + (View._paneDX || 0), View.panY); ctx.scale(z * fx, z);
    if (HCPen.pts){
      const n = HCPen.hits || [];
      const col = n.length > 1 ? "#ff3b3b" : n.length === 1 ? netColor(n[0]) : "#e8e8e8";
      strokeOf(HCPen.pts, HCPen.wpx(), col, 0.6);
    }
    const f = HCPen.flash;
    if (f && Date.now() < f.until){
      const on = Math.floor(Date.now() / 250) % 2 === 0;
      strokeOf(f.stroke.points, f.stroke.width, "#ff3b3b", on ? 0.45 : 0.15);
      ctx.strokeStyle = "#ff3b3b"; ctx.lineWidth = 3 / z; ctx.globalAlpha = on ? 1 : 0.4;
      for (const h of f.items){
        if (h.kind === "trace") strokeOf(h.obj.points, (h.obj.width || 3) + 4 / z, "#ff3b3b", on ? 0.7 : 0.25);
        else if (h.kind === "via"){ ctx.beginPath(); ctx.arc(h.obj.x, h.obj.y, (h.obj.r || State.viaR) + 3 / z, 0, Math.PI * 2); ctx.stroke(); }
        else { const q = pinWorldPos(h.comp, h.f); ctx.beginPath(); ctx.arc(q.x, q.y, Math.max(h.f.w, h.f.h) * State.pxPerMm / 2 + 3 / z, 0, Math.PI * 2); ctx.stroke(); }
      }
      requestRender();
    }
    if (HCPen.active() && HCPen.cursor && !HCPen.pts){
      ctx.globalAlpha = 0.9; ctx.strokeStyle = "#fff"; ctx.lineWidth = 1 / z; ctx.setLineDash([3 / z, 3 / z]);
      ctx.beginPath(); ctx.arc(HCPen.cursor.x, HCPen.cursor.y, HCPen.wpx() / 2, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();
  },

  install(){
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => HCPen.down(e), true);
    window.addEventListener("pointermove", e => HCPen.move(e), true);
    window.addEventListener("pointerup", e => HCPen.up(e), true);
    host.addEventListener("dblclick", e => { if (HCPen.active()) e.stopImmediatePropagation(); }, true);
    window.addEventListener("keydown", e => {
      const t = e.target; if (!HCPen.active() || (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName))) return;
      if (e.key === "[" || e.key === "]"){ e.preventDefault(); e.stopImmediatePropagation(); HCPen.setWidth(HCPen.width() * (e.key === "]" ? 1.25 : 0.8)); }
      else if (e.key === "Escape" && HCPen.pts){ e.stopImmediatePropagation(); HCPen.pts = null; requestRender(); }
    }, true);
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){ const r = dw.apply(this, arguments); try { HCPen.overlay(ctx); } catch(e){} return r; };
    TOOL_HINTS.pen = "Paint copper that should stay (like an etch-resist pen) · the stroke takes the net it lands on · touching two nets is refused · [ / ] size · Ctrl+Z undoes one stroke · Hide Components to paint around parts";
    const st = window.setTool;
    window.setTool = function(name){
      const r = st.apply(this, arguments);
      const bar = document.getElementById("pen-bar"); if (bar) bar.hidden = name !== "pen";
      if (name === "pen") View.canvas.style.cursor = "crosshair";
      return r;
    };
    const r = document.getElementById("pen-size");
    if (r){ r.addEventListener("input", () => HCPen.setWidth(+r.value)); HCPen.setWidth(HCPen.width()); }
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCPen.install());
else HCPen.install();
