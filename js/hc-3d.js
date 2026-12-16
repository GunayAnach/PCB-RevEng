/* ===== hc-3d.js — KiCad-rendered 3D board tab =====
   Sends the board geometry (mm) to the Studio's KiCad service, which builds a real
   .kicad_pcb (library footprints + 3D models, coloured stackup) and renders it with
   KiCad's own 3D renderer. Viewing never changes the project. */
"use strict";

const HC3D = {
  view: { side: "top", rotate: [-40, 0, 25], zoom: 1, perspective: true },
  seq: 0, url: null, timer: null,
  presets: {
    iso:    { side: "top",    rotate: [-40, 0, 25],  perspective: true },
    top:    { side: "top",    rotate: [0, 0, 0],     perspective: false },
    bottom: { side: "bottom", rotate: [0, 0, 0],     perspective: false },
    isoBack:{ side: "bottom", rotate: [-40, 0, -25], perspective: true },
  },
  hidden(){ try { return JSON.parse(localStorage.getItem("pcbreveng.3d.hide") || "{}") || {}; } catch(e){ return {}; } },

  payload(){
    const k = State.pxPerMm > 0 ? State.pxPerMm : 10, mm = v => +(v / k).toFixed(4), P = q => [mm(q.x), mm(q.y)];
    const hide = this.hidden();
    let outline = typeof HCBoard !== "undefined" ? HCBoard.outlinePoly() : null;
    if (!outline || outline.length < 3){
      // no drawn board edge: use the bounding box of everything plus a 2 mm margin
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      const ext = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
      for (const c of State.components){ const r = compRadius(c); ext(c.x - r, c.y - r); ext(c.x + r, c.y + r); }
      for (const t of State.traces) for (const q of t.points) ext(q.x, q.y);
      for (const v of State.vias) ext(v.x, v.y);
      if (!Number.isFinite(x0)){ x0 = y0 = -20 * k; x1 = y1 = 20 * k; }
      const m = 2 * k;
      outline = [{x:x0-m,y:y0-m},{x:x1+m,y:y0-m},{x:x1+m,y:y1+m},{x:x0-m,y:y1+m}];
    }
    const copper = new Set(["front","back",...Array.from({length:10},(_,i)=>"inner"+(i+1))]);
    const traces = hide.traces ? [] : State.traces
      .filter(t => t.points.length > 1 && copper.has(t.side))
      .map(t => [t.side, mm(t.width || State.traceW), t.points.map(P)]);
    const vias = hide.vias ? [] : State.vias.map(v => {
      const { lo, hi, sides } = viaSpanIdx(v), d = 2 * (v.r || State.viaR);
      return [mm(v.x), mm(v.y), mm(d), mm(Math.min(d * 0.9, 2 * (v.hole || State.viaHole))), sides[lo], sides[hi]];
    }).filter(v => copper.has(v[4]) && copper.has(v[5]));
    const pours = hide.traces ? [] : (State.hcPours || [])
      .filter(q => q.pts && q.pts.length >= 3 && copper.has(q.side))
      .map(q => [q.side, HCBoard.flatten(q, 12).map(P)]);
    const components = State.components.filter(c => c.side === "front" || c.side === "back").map(c => {
      const fp = compFootprint(c), s = c.scale || 1;
      const name = c.kicad || fp.kicad || "";
      const model = /^[^:]+:[^:]+$/.test(name) ? name.split(":") : null;
      return {
        ref: c.ref, value: c.value || "", side: c.side, x: mm(c.x), y: mm(c.y), angle: c.rot || 0,
        dnp: !!c.dnp, model,
        pads: fp.pins.map(pin => {
          const q = pinWorldPos(c, pin), tht = pin.shape === "circle" && pin.tht !== false;
          return [String(pin.num), mm(q.x), mm(q.y), +(pin.w * s).toFixed(4), +(pin.h * s).toFixed(4),
                  pin.copperShape || pin.shape || "rect", tht ? +((pin.hole || pin.w * 0.6) * s).toFixed(4) : 0, pin.name !== "NPTH"];
        }),
      };
    });
    return {
      layerCount: State.layerCount || 2, thickness: 1.6, outline: outline.map(P), traces, vias, pours, components,
      options: { mask: $("#pcb3d-mask").value, silk: $("#pcb3d-silk").value,
                 hideComponents: !!hide.components, hideLabels: !!hide.labels },
    };
  },

  async render(){
    const wrap = $("#pcb3d-wrap"), status = $("#pcb3d-status"), seq = ++this.seq;
    const r = wrap.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
    const view = { ...this.view, w: Math.round(Math.max(320, r.width) * dpr), h: Math.round(Math.max(240, r.height) * dpr),
                   quality: $("#pcb3d-high").checked ? "high" : "basic" };
    status.textContent = "Rendering with KiCad…";
    wrap.classList.add("busy");
    try {
      const res = await fetch("/api/board-3d", { method: "POST", headers: { "Content-Type": "application/json" },
                                                  body: JSON.stringify({ board: this.payload(), view }) });
      if (!res.ok) throw new Error((await res.text()).slice(0, 220) || "HTTP " + res.status);
      const blob = await res.blob();
      if (seq !== this.seq) return;                     // a newer request superseded this one
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(blob);
      $("#pcb3d-img").src = this.url;
      status.textContent = "Rendered by KiCad · drag to orbit · pinch or scroll to zoom";
    } catch (e) {
      if (seq === this.seq) status.textContent = "3D render failed: " + e.message;
    } finally {
      if (seq === this.seq) wrap.classList.remove("busy");
    }
  },
  later(ms){ clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), ms || 350); },
  enter(){ this.render(); },

  wire(){
    const pref = k => { try { return localStorage.getItem("pcbreveng.3d." + k); } catch(e){ return null; } };
    const save = (k, v) => { try { localStorage.setItem("pcbreveng.3d." + k, v); } catch(e){} };
    for (const id of ["mask", "silk"]){
      const el = $("#pcb3d-" + id); if (pref(id)) el.value = pref(id);
      el.addEventListener("change", () => { save(id, el.value); this.later(0); });
    }
    $("#pcb3d-high").addEventListener("change", () => this.later(0));
    for (const b of document.querySelectorAll("[data-3d-view]")) b.addEventListener("click", () => {
      Object.assign(this.view, this.presets[b.dataset["3dView"]], { zoom: 1 }); this.later(0);
    });
    const hide = this.hidden();
    for (const key of ["components","traces","labels","vias"]){
      const box = $("#pcb3d-hide-" + key); box.checked = !!hide[key];
      box.addEventListener("change", () => { const h = this.hidden(); h[key] = box.checked; save("hide", JSON.stringify(h)); this.later(0); });
    }
    // drag to orbit (rendered on release), pinch / scroll to zoom
    const wrap = $("#pcb3d-wrap"), img = $("#pcb3d-img");
    let drag = null;
    wrap.addEventListener("pointerdown", e => { drag = { x: e.clientX, y: e.clientY, r: [...this.view.rotate] }; wrap.setPointerCapture(e.pointerId); });
    wrap.addEventListener("pointermove", e => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      this.view.rotate = [Math.max(-89, Math.min(89, drag.r[0] + dy * 0.4)), 0, ((drag.r[2] + dx * 0.4 + 540) % 360) - 180];
      img.style.transform = `perspective(900px) rotateX(${-dy * 0.15}deg) rotateY(${dx * 0.15}deg)`;
    });
    const end = () => { if (!drag) return; drag = null; img.style.transform = ""; this.view.perspective = true; this.later(0); };
    wrap.addEventListener("pointerup", end); wrap.addEventListener("pointercancel", end);
    const zoomBy = f => { this.view.zoom = Math.max(0.2, Math.min(6, this.view.zoom * f)); img.style.transform = `scale(${f})`; this.later(450); };
    let g = null;
    wrap.addEventListener("gesturestart", e => { e.preventDefault(); g = 1; }, { passive: false });
    wrap.addEventListener("gesturechange", e => { e.preventDefault(); if (g){ zoomBy(e.scale / g); g = e.scale; } }, { passive: false });
    wrap.addEventListener("gestureend", e => { e.preventDefault(); g = null; }, { passive: false });
    wrap.addEventListener("wheel", e => { e.preventDefault(); if (g === null) zoomBy(Math.exp(-Math.max(-0.3, Math.min(0.3, e.deltaY * (e.ctrlKey ? 0.012 : 0.002))))); }, { passive: false });
    $("#pcb3d-render").addEventListener("click", () => this.later(0));
  },
};
