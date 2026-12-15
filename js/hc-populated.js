/* ===== hc-populated.js — HouseControl fork: "Populated" (DNP) flag per part =====
   Every part is populated by default. Untick "Populated" in the inspector to mark it
   Do-Not-Populate (c.dnp = true, like KiCad's DNP attribute):
     • board view: drawn faded with a red cross over the body
     • schematic tab: drawn faded
     • KiCad .kicad_sch export: (dnp yes); BOM: listed separately as "(DNP)"
     • 3D view (when added) should honour c.dnp the same way
   Plain field on the part, so save files, autosave, undo and live rooms carry it. */
"use strict";
const HCPop = {
  ALPHA: 0.3,
  setDnp(c, dnp){ if (dnp) c.dnp = true; else delete c.dnp; },

  install(){
    // ---- board view ----
    const dc = window.drawComponent;
    if (typeof dc === "function"){
      // fading is done inside drawComponent (view/draw.js multiplies its alpha by 0.3 for DNP);
      // here we only add the red cross on top
      window.drawComponent = function(ctx, c){
        const r = dc.apply(this, arguments);
        if (c && c.dnp) try { HCPop.cross(ctx, c); } catch(e){}
        return r;
      };
    }
    // ---- schematic tab ----
    const sd = window.schDrawSymbol;
    if (typeof sd === "function"){
      window.schDrawSymbol = function(ctx, c){
        if (!c || !c.dnp) return sd.apply(this, arguments);
        ctx.save(); ctx.globalAlpha *= HCPop.ALPHA;
        try { return sd.apply(this, arguments); } finally { ctx.restore(); }
      };
    }
    // ---- BOM: DNP parts form their own lines ----
    const eb = window.exportBOM;
    if (typeof eb === "function"){
      window.exportBOM = function(){
        const touched = [];
        for (const c of allOf("components")) if (c.dnp){ touched.push([c, c.value]); c.value = (c.value || "") + " (DNP)"; }
        try { return eb.apply(this, arguments); } finally { for (const [c, v] of touched) c.value = v; }
      };
    }
    // ---- inspector checkbox ----
    const ri = UI.refreshInspector;
    UI.refreshInspector = function(){
      const r = ri.apply(this, arguments);
      try { HCPop.row(); } catch(e){}
      return r;
    };
  },

  cross(ctx, c){
    const fp = compFootprint(c); if (!fp || !fp.body) return;
    const bw = (fp.body.w || 1) / 2, bh = (fp.body.h || 1) / 2;
    const P = (u, v) => compMmToWorld(c, u, v);
    const a = P(-bw, -bh), b = P(bw, bh), d = P(bw, -bh), e = P(-bw, bh);
    ctx.save();
    ctx.globalAlpha = 0.85; ctx.strokeStyle = "#ff4d4d"; ctx.lineWidth = Math.max(1.5, 2 / (View.zoom || 1));
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.moveTo(d.x, d.y); ctx.lineTo(e.x, e.y); ctx.stroke();
    ctx.restore();
  },

  row(){
    const sel = UI.sel;
    if (!sel || !sel.comp || (UI.pinSel && UI.pinSel.length) || (UI.boxSel && UI.boxSel.length)) return;
    const c = sel.comp, box = document.getElementById("inspector");
    const sec = box && box.querySelector(".insp-section");
    if (!sec || sec.querySelector("#hc-populated")) return;
    const row = document.createElement("div");
    row.className = "insp-row";
    row.innerHTML = '<label>Populated</label><label style="display:flex;align-items:center;gap:6px;width:auto;color:#aab4c2;font-size:11px">' +
      '<input type="checkbox" id="hc-populated"> fitted on the board (untick = DNP)</label>';
    const locks = sec.querySelector(".insp-row");
    if (locks && locks.nextSibling) sec.insertBefore(row, locks.nextSibling); else sec.appendChild(row);
    const cb = row.querySelector("#hc-populated");
    cb.checked = !c.dnp;
    cb.disabled = typeof compEditLocked === "function" && compEditLocked(c);
    cb.addEventListener("change", () => {
      if (typeof mpDenied === "function" && mpDenied("editObjects", "change parts")){ cb.checked = !c.dnp; return; }
      pushUndo((cb.checked ? "populate " : "DNP ") + c.ref);
      HCPop.setDnp(c, !cb.checked);
      if (typeof markDirty === "function") markDirty();
      requestRender();
      if (typeof Sch !== "undefined" && typeof Sch.requestRender === "function") try { Sch.requestRender(); } catch(e){}
    });
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCPop.install());
else HCPop.install();
