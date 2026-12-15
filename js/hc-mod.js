/* ===== hc-mod.js — HouseControl fork: modification ("mod") layer =====
   Purpose: keep the AS-BUILT board (what the factory made) separate from OUR changes
   (added parts such as a reed switch, bodge wires, cut-and-rejump traces) while both live
   in one project and one live schematic.

   • MOD toggle (top bar, key Shift+M): while on, every part / trace / via you create is
     tagged  obj.mod = true  and drawn with a magenta dashed outline.
   • Inspector: a "Modification" checkbox on any selection (single, multi, box) to tag or
     untag existing objects.
   • View filter (top bar): All · As-built · Mods only — hides objects while drawing only;
     nothing is deleted.
   • Export dialog → Variant: "Modified (as-built + mods)" or "As-built (mods removed)".
     As-built removes mod objects on a temporary copy, re-derives net connectivity (so nets
     that were only joined by a mod wire split again), exports, then restores the project
     exactly. Plus a "Mod change list" (Markdown) of everything tagged.
   Data: the flag is a plain field on the object, so save files, autosave, undo and
   multiplayer carry it without changes to upstream code. */
"use strict";
const HCMod = {
  on: false,
  view: "all",            // all | asbuilt | mods
  variant: "modified",    // export variant: modified | asbuilt
  _seen: null,
  COLOR: "#ff3df2",

  kinds: ["components", "traces", "vias"],
  all(){ const o = []; for (const k of HCMod.kinds) for (const x of (State[k] || [])) o.push(x); return o; },
  count(){ return HCMod.all().filter(x => x.mod).length; },

  /* ---------- tagging newly created objects while MOD is on ---------- */
  seed(){ HCMod._seen = new Set(HCMod.all().map(o => o.id)); },
  stampNew(){
    if (!HCMod.on || !HCMod._seen) return;
    let n = 0;
    for (const o of HCMod.all()){
      if (o.id == null || HCMod._seen.has(o.id)) continue;
      HCMod._seen.add(o.id);
      if (!o.mod){ o.mod = true; n++; }
    }
    if (n){ HCMod.refreshBadge(); if (typeof Autosave !== "undefined") Autosave.dirty = true; }
  },
  setOn(v){
    HCMod.on = !!v;
    if (HCMod.on) HCMod.seed(); else HCMod._seen = null;
    const b = document.getElementById("btn-hcmod");
    if (b) b.classList.toggle("active", HCMod.on);
    document.body.classList.toggle("hc-mod-on", HCMod.on);
    UI.toast(HCMod.on ? "MOD mode ON — new parts, traces and vias are tagged as modifications"
                      : "MOD mode off — new objects are as-built");
    requestRender();
  },

  /* ---------- selection helpers ---------- */
  selObjs(){
    const out = new Set();
    const add = (s) => {
      if (!s) return;
      if (s.type === "comp" || s.type === "pin"){ if (s.comp) out.add(s.comp); }
      else if (s.type === "via" && s.via) out.add(s.via);
      else if (s.type === "trace" && s.trace) out.add(s.trace);
    };
    add(UI.sel);
    for (const t of (UI.traceSel || [])) out.add(t);
    for (const s of (UI.boxSel || [])) add(s);
    for (const p of (UI.pinSel || [])) if (p.comp) out.add(p.comp);
    return [...out];
  },
  setMod(objs, v){
    if (!objs.length) return;
    pushUndo(v ? "tag as modification" : "untag modification");
    for (const o of objs){ if (v) o.mod = true; else delete o.mod; }
    if (typeof Autosave !== "undefined") Autosave.dirty = true;
    HCMod.refreshBadge(); UI.refreshInspector(); requestRender();
  },

  /* ---------- drawing ---------- */
  visible(o){
    if (HCMod.view === "asbuilt") return !o.mod;
    if (HCMod.view === "mods") return !!o.mod;
    return true;
  },
  /* run fn with mod/as-built objects filtered out of the live arrays, then restore */
  withFiltered(pred, fn){
    const b = (typeof activeBoard === "function") ? activeBoard() : null;
    const saved = {};
    for (const k of HCMod.kinds){
      saved[k] = State[k];
      State[k] = State[k].filter(pred);
      if (b) b[k] = State[k];
    }
    try { return fn(); }
    finally { for (const k of HCMod.kinds){ State[k] = saved[k]; if (b) b[k] = saved[k]; } }
  },
  overlay(ctx){
    if (HCMod.view === "asbuilt") return;
    const mods = HCMod.all().filter(o => o.mod);
    if (!mods.length) return;
    const fx = View.flip ? -1 : 1, z = View.zoom;
    ctx.save();
    ctx.translate(View.panX + (View._paneDX || 0), View.panY);
    ctx.scale(z * fx, z);
    ctx.strokeStyle = HCMod.COLOR; ctx.fillStyle = HCMod.COLOR;
    ctx.setLineDash([7/z, 5/z]); ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const o of mods){
      if (o.points){                                   // trace
        if (typeof traceVisible === "function" && !traceVisible(o) && HCMod.view !== "mods") continue;
        ctx.lineWidth = (o.width || State.traceW) + 6/z;
        ctx.globalAlpha = 0.35;
        ctx.beginPath(); o.points.forEach((p,i) => i ? ctx.lineTo(p.x,p.y) : ctx.moveTo(p.x,p.y)); ctx.stroke();
        ctx.globalAlpha = 1; ctx.lineWidth = 1.5/z;
        ctx.beginPath(); o.points.forEach((p,i) => i ? ctx.lineTo(p.x,p.y) : ctx.moveTo(p.x,p.y)); ctx.stroke();
      } else if (o.pins){                              // component
        let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
        try {
          const fp = compFootprint(o);
          fp.pins.forEach(fpin => { const p = pinWorldPos(o, fpin); x0=Math.min(x0,p.x); y0=Math.min(y0,p.y); x1=Math.max(x1,p.x); y1=Math.max(y1,p.y); });
        } catch(e){}
        if (!isFinite(x0)){ x0 = x1 = o.x; y0 = y1 = o.y; }
        const m = Math.max(10/z, 0.8 * State.pxPerMm * (o.scale || 1));
        ctx.lineWidth = 2/z; ctx.globalAlpha = 1;
        ctx.strokeRect(x0-m, y0-m, (x1-x0)+2*m, (y1-y0)+2*m);
        ctx.setLineDash([]);
        ctx.font = "bold " + (11/z) + "px sans-serif";
        ctx.save(); ctx.translate(x0-m, y0-m-3/z); if (fx < 0) ctx.scale(-1, 1);
        ctx.fillText("MOD", fx < 0 ? -26/z : 0, 0); ctx.restore();
        ctx.setLineDash([7/z, 5/z]);
      } else if (o.x != null){                         // via
        ctx.lineWidth = 2/z; ctx.globalAlpha = 1;
        ctx.beginPath(); ctx.arc(o.x, o.y, (o.r || State.viaR) + 5/z, 0, Math.PI*2); ctx.stroke();
      }
    }
    ctx.restore();
  },

  /* ---------- export variants ---------- */
  asBuilt(fn){
    if (!HCMod.count()) return fn();
    const snap = snapshot();
    try {
      for (const k of HCMod.kinds) State[k] = State[k].filter(o => !o.mod);
      boardsSyncScalars();
      // nets that were only joined through a mod part/wire must split again
      const ids = new Set();
      for (const c of State.components) for (const p of c.pins) if (p.netId) ids.add(p.netId);
      for (const v of State.vias) if (v.netId) ids.add(v.netId);
      for (const t of State.traces) if (t.netId) ids.add(t.netId);
      for (const id of ids) try { splitNetByConnectivity(id); } catch(e){}
      return fn();
    } finally {
      applySnapshot(snap);
    }
  },
  changeList(){
    const L = ["# Modification change list", "", "Project: " + (State.boards[State.boardIdx]?.name || ""), ""];
    const netName = id => { const n = (typeof getNet === "function") ? getNet(id) : null; return n ? n.name : (id ? "#" + id : "—"); };
    const comps = State.components.filter(c => c.mod), tr = State.traces.filter(t => t.mod), vi = State.vias.filter(v => v.mod);
    L.push("## Added / changed parts (" + comps.length + ")", "", "| Ref | Value | Part | Footprint | Side | Pins → nets |", "|---|---|---|---|---|---|");
    for (const c of comps){
      let fpName = ""; try { fpName = c.kicad || compFootprint(c).kicad || compFootprint(c).label || ""; } catch(e){}
      L.push("| " + [c.ref, c.value || "", c.part || "", fpName, c.side || "",
        c.pins.map((p,i) => (p.num || i+1) + "→" + netName(p.netId)).join(", ")].join(" | ") + " |");
    }
    L.push("", "## Added wires / traces (" + tr.length + ")", "", "| Side | Net | Width px | Points |", "|---|---|---|---|");
    for (const t of tr) L.push("| " + [t.side, netName(t.netId), (t.width||"").toString(), t.points.length].join(" | ") + " |");
    L.push("", "## Added vias / holes (" + vi.length + ")", "");
    for (const v of vi) L.push("- " + netName(v.netId) + " at (" + Math.round(v.x) + ", " + Math.round(v.y) + ")");
    L.push("", "Generated by PCB RevEng (HouseControl fork). As-built netlist: Export → Variant: As-built.");
    return L.join("\n") + "\n";
  },

  /* ---------- UI ---------- */
  refreshBadge(){
    const b = document.getElementById("btn-hcmod");
    if (b){ const n = HCMod.count(); b.querySelector("span").textContent = n ? "Mod (" + n + ")" : "Mod"; }
  },
  injectUI(){
    const css = document.createElement("style");
    css.textContent = `
      #btn-hcmod.active{ background:${HCMod.COLOR}; color:#000; }
      body.hc-mod-on #canvas, body.hc-mod-on canvas#c{ outline:3px solid ${HCMod.COLOR}; outline-offset:-3px; }
      .hc-mod-row{ margin-top:8px; padding:6px; border:1px dashed ${HCMod.COLOR}; border-radius:6px; }
      .hc-mod-row label{ display:flex; gap:6px; align-items:center; cursor:pointer; }
      #hcmod-view{ margin-left:4px; }`;
    document.head.appendChild(css);

    const note = document.querySelector('[data-tool="note"]');
    if (note && !document.getElementById("btn-hcmod")){
      const b = document.createElement("button");
      b.id = "btn-hcmod"; b.className = "tool";
      b.title = "MOD mode (Shift+M): new parts, traces and vias are tagged as modifications (added reed switch, bodge wires…). Shown in magenta; exportable separately from the as-built board.";
      b.innerHTML = "&#9881;<span>Mod</span>";
      b.addEventListener("click", () => HCMod.setOn(!HCMod.on));
      note.parentNode.insertBefore(b, note.nextSibling);
      const sel = document.createElement("select");
      sel.id = "hcmod-view";
      sel.title = "Show: everything, only the as-built board, or only the modifications";
      sel.innerHTML = '<option value="all">All</option><option value="asbuilt">As-built</option><option value="mods">Mods only</option>';
      sel.addEventListener("change", () => { HCMod.view = sel.value; requestRender(); });
      b.parentNode.insertBefore(sel, b.nextSibling);
    }

    const arr = document.getElementById("export-arrange-row");
    if (arr && !document.getElementById("export-variant")){
      const row = document.createElement("label");
      row.className = "dlg-row";
      row.innerHTML = 'Variant <select id="export-variant">' +
        '<option value="modified">Modified — as-built + modifications</option>' +
        '<option value="asbuilt">As-built — modifications removed, nets re-derived</option></select>' +
        ' <button type="button" id="export-modlist" title="Download a Markdown list of every part, wire and via tagged as a modification">Mod change list</button>';
      arr.parentNode.insertBefore(row, arr);
      const vs = row.querySelector("#export-variant");
      vs.addEventListener("change", () => {
        HCMod.variant = vs.value;
        const f = document.getElementById("export-format");   // re-run the dialog's preview
        if (f) f.dispatchEvent(new Event("change", { bubbles: true }));
      });
      row.querySelector("#export-modlist").addEventListener("click", () =>
        downloadFile("modifications.md", HCMod.changeList(), "text/markdown"));
    }
  },

  install(){
    // stamp new objects + badge on every render request (cheap: Set lookups)
    const rr = window.requestRender;
    window.requestRender = function(){ try { HCMod.stampNew(); } catch(e){} return rr.apply(this, arguments); };
    // view filter + overlay around the world draw
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){
      const r = HCMod.view === "all" ? dw.call(this, ctx) : HCMod.withFiltered(o => HCMod.visible(o), () => dw.call(this, ctx));
      try { HCMod.overlay(ctx); } catch(e){}
      return r;
    };
    // export variant
    for (const name of ["netlistFor", "schPreviewSVG"]){
      const f = window[name];
      if (typeof f !== "function") continue;
      window[name] = function(){ const a = arguments, self = this;
        return HCMod.variant === "asbuilt" ? HCMod.asBuilt(() => f.apply(self, a)) : f.apply(self, a); };
    }
    // inspector checkbox
    const ri = UI.refreshInspector;
    UI.refreshInspector = function(){
      const r = ri.apply(this, arguments);
      try {
        const objs = HCMod.selObjs();
        if (objs.length){
          const box = document.getElementById("inspector");
          const all = objs.every(o => o.mod), some = objs.some(o => o.mod);
          const d = document.createElement("div");
          d.className = "hc-mod-row";
          d.innerHTML = '<label><input type="checkbox" id="hcmod-cb"> Modification' +
            (objs.length > 1 ? " (" + objs.length + " objects)" : "") + '</label>';
          box.appendChild(d);
          const cb = d.querySelector("#hcmod-cb");
          cb.checked = all; cb.indeterminate = some && !all;
          cb.addEventListener("change", () => HCMod.setMod(objs, cb.checked));
        }
      } catch(e){}
      HCMod.refreshBadge();
      return r;
    };
    window.addEventListener("keydown", (e) => {
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "M" || e.key === "m")){ e.preventDefault(); e.stopImmediatePropagation(); HCMod.setOn(!HCMod.on); }
    }, true);
    HCMod.injectUI();
    HCMod.refreshBadge();
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCMod.install());
else HCMod.install();
