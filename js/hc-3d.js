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
    const netName = id => (id != null && getNet(id)) ? getNet(id).name : "";
    const traces = hide.traces ? [] : State.traces
      .filter(t => t.points.length > 1 && copper.has(t.side) && !t.pen && !t.mod)
      .map(t => [t.side, mm(t.width || State.traceW), t.points.map(P), netName(t.netId)]);
    // painted copper planes: the builder unions each plane's shapes (minus erasures) into
    // a filled KiCad copper zone of its net
    const planes = hide.traces || typeof HCPlane === "undefined" ? [] : HCPlane.planes()
      .filter(pl => copper.has(pl.side) && pl.shapes.length)
      .map(pl => [pl.side, netName(pl.netId), pl.shapes.map(sh => sh[0] === "s" || sh[0] === "e" ? [sh[0], mm(sh[1]), sh[2].map(P)] : [sh[0], sh[1].map(P)])]);
    if (typeof HCSilk !== "undefined") HCSilk.ensure();      // every part gets a placed silkscreen reference
    const vias = hide.vias ? [] : State.vias.map(v => {
      const { lo, hi, sides } = viaSpanIdx(v), d = 2 * (v.r || State.viaR);
      return [mm(v.x), mm(v.y), mm(d), mm(Math.min(d * 0.9, 2 * (v.hole || State.viaHole))), sides[lo], sides[hi], netName(v.netId)];
    }).filter(v => copper.has(v[4]) && copper.has(v[5]));
    const pours = hide.traces ? [] : (State.hcPours || [])
      .filter(q => q.pts && q.pts.length >= 3 && copper.has(q.side))
      .map(q => [q.side, HCBoard.flatten(q, 12).map(P)]);
    const components = State.components.filter(c => c.side === "front" || c.side === "back").map(c => {
      const fp = compFootprint(c), s = c.scale || 1;
      // footprint candidates, best first; the KiCad service takes the first that exists and
      // otherwise the closest-named library footprint whose pads match (picker names are bare)
      const model = [];
      const lib = String(fp.kicad || ""), mR = /^Resistor_SMD:R_(\w+?_\d+Metric)$/.exec(lib), pre = String(c.ref || "").replace(/\d+$/, "").toUpperCase();
      if (c.kicad && c.kicad.length > 3 && c.kicad !== lib) model.push(c.kicad);      // picked by hand
      if (mR){       // a 2-pad chip: use the body its reference says (capacitor, LED, diode, inductor)
        const kind = { C: "Capacitor_SMD:C_", LED: "LED_SMD:LED_", D: "Diode_SMD:D_", L: "Inductor_SMD:L_", FB: "Inductor_SMD:L_" }[pre];
        if (kind) model.push(kind + mR[1]);
      }
      if (lib) model.push(lib);
      return {
        ref: c.ref, value: c.value || "", side: c.side, x: mm(c.x), y: mm(c.y), angle: c.rot || 0,
        dnp: !!c.dnp, model, uuid: typeof kicadSymUuid === "function" ? kicadSymUuid(c) : undefined, fpname: fp.id || c.fpId || "",
        silk: typeof HCSilk !== "undefined" ? HCSilk.exportOf(c) : null,
        pads: fp.pins.map((pin, pi) => {
          const q = pinWorldPos(c, pin), tht = pin.shape === "circle" && pin.tht !== false;
          return [String(pin.num), mm(q.x), mm(q.y), +(pin.w * s).toFixed(4), +(pin.h * s).toFixed(4),
                  pin.copperShape || pin.shape || "rect", tht ? +((pin.hole || pin.w * 0.6) * s).toFixed(4) : 0, pin.name !== "NPTH",
                  netName(c.pins[pi] && c.pins[pi].netId)];
        }),
      };
    });
    return {
      layerCount: State.layerCount || 2, thickness: 1.6, outline: outline.map(P), traces, planes, planeClearance: typeof HCPlane !== "undefined" ? HCPlane.CLEAR_MM : 0.4, vias, pours, components,
      options: { mask: $("#pcb3d-mask").value, silk: $("#pcb3d-silk").value,
                 hideComponents: !!hide.components, hideLabels: !!hide.labels },
    };
  },

  /* KiCad builds the real board and exports it as GLB; the viewer orbits it live */
  async viewer(){
    if (window.HC3DView) return window.HC3DView;
    await new Promise(r => window.addEventListener("hc3dview-ready", r, { once: true }));
    return window.HC3DView;
  },
  opts(){ return { mask: $("#pcb3d-mask").value, silk: $("#pcb3d-silk").value }; },
  async render(){
    const wrap = $("#pcb3d-wrap"), status = $("#pcb3d-status"), seq = ++this.seq;
    status.textContent = "Building the 3D model with KiCad…";
    wrap.classList.add("busy");
    try {
      const V = await this.viewer(); V.init(wrap);
      const body = JSON.stringify({ board: this.payload(), format: "glb" });
      if (body === this.lastBody && V.model){ V.colours(this.opts()); status.textContent = this.hint; return; }
      const res = await fetch("/api/board-3d", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (!res.ok) throw new Error((await res.text()).slice(0, 220) || "HTTP " + res.status);
      const buf = await res.arrayBuffer();
      if (seq !== this.seq) return;                     // a newer request superseded this one
      await V.load(buf, this.opts());
      this.lastBody = body;
      status.textContent = this.hint;
    } catch (e) {
      if (seq === this.seq) status.textContent = "3D model failed: " + e.message;
    } finally {
      if (seq === this.seq) wrap.classList.remove("busy");
    }
  },
  hint: "KiCad model · drag to orbit · right-drag / Shift-drag to pan · scroll or pinch to zoom · double-click to reset",
  later(ms){ clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), ms || 350); },
  enter(){ this.render(); },

  wire(){
    const pref = k => { try { return localStorage.getItem("pcbreveng.3d." + k); } catch(e){ return null; } };
    const save = (k, v) => { try { localStorage.setItem("pcbreveng.3d." + k, v); } catch(e){} };
    for (const id of ["mask", "silk"]){
      const el = $("#pcb3d-" + id); if (pref(id)) el.value = pref(id);
      el.addEventListener("change", () => { save(id, el.value); window.HC3DView?.colours(this.opts()); });   // recolour, no re-export
    }
    for (const b of document.querySelectorAll("[data-3d-view]")) b.addEventListener("click", () => window.HC3DView?.preset(b.dataset["3dView"]));
    const hide = this.hidden();
    for (const key of ["components","traces","labels","vias"]){
      const box = $("#pcb3d-hide-" + key); box.checked = !!hide[key];
      box.addEventListener("change", () => { const h = this.hidden(); h[key] = box.checked; save("hide", JSON.stringify(h)); this.later(0); });
    }
    $("#pcb3d-kicad").addEventListener("click", async () => {
      const status = $("#pcb3d-status"); status.textContent = "Building the KiCad board…";
      try {
        const res = await fetch("/api/board-3d", { method: "POST", headers: { "Content-Type": "application/json" },
                                                    body: JSON.stringify({ board: this.payload(), format: "kicad_pcb" }) });
        if (!res.ok) throw new Error((await res.text()).slice(0, 220));
        const a = document.createElement("a"); a.href = URL.createObjectURL(await res.blob());
        a.download = ((State.projectName || (typeof activeBoard === "function" && activeBoard()?.name) || "board") + "").replace(/[^\w.-]+/g, "_") + ".kicad_pcb"; a.click();
        status.textContent = "KiCad board downloaded · open it in KiCad's PCB editor (pen areas are copper zones: press B to refill)";
      } catch (e){ status.textContent = "KiCad export failed: " + e.message; }
    });
    $("#pcb3d-snap").addEventListener("click", () => {
      const V = window.HC3DView; if (!V?.model) return;
      const a = document.createElement("a"); a.href = V.snapshot(); a.download = "board-3d.png"; a.click();
    });
    $("#pcb3d-render").addEventListener("click", () => this.later(0));
  },
};
