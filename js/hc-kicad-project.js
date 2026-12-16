/* ===== hc-kicad-project.js — one-click complete KiCad project =====
   Export ▸ "KiCad project (.zip)": the Studio's KiCad builds and zips
     <name>.kicad_pro, <name>.kicad_sch (schematic, symbols linked to the footprints),
     <name>.kicad_pcb (board: footprints at their traced places with 3D models, tracks, vias,
     painted copper zones, outline, silkscreen), <name>.net (KiCad netlist), <name>-pos.csv
     (pick-and-place / 2D placement), <name>-bom.csv, gerber/ (+ drill), a schematic PDF and
     project libraries (PCB_RevEng.pretty for hand-traced footprints, easyeda.* for JLCPCB parts). */
"use strict";
const HCKiProj = {
  name(){
    const b = typeof activeBoard === "function" ? activeBoard() : null;
    return String((b && b.name) || State.name || "pcbreveng").replace(/[^\w.-]+/g, "_").slice(0, 60) || "pcbreveng";
  },
  payload(){
    // the whole board, whatever is hidden in the 3D tab
    const hid = HC3D.hidden; HC3D.hidden = () => ({});
    let board; try { board = HC3D.payload(); } finally { HC3D.hidden = hid; }
    board.options.hideComponents = false; board.options.hideLabels = false;
    const arrange = ($("#export-arrange") && $("#export-arrange").value) || "manual";
    return { name: HCKiProj.name(), board, sch: netlistFor("sch", arrange).text, bom: netlistFor("bom").text, netlist: netlistFor("kicad").text };
  },
  async export(btn){
    const old = btn && btn.textContent;
    if (btn){ btn.disabled = true; btn.textContent = "Building KiCad project…"; }
    try {
      const r = await fetch("/api/kicad-project", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(HCKiProj.payload()) });
      if (!r.ok) throw new Error((await r.text()).slice(0, 300) || ("HTTP " + r.status));
      const blob = await r.blob(), a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = HCKiProj.name() + "-kicad.zip";
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      UI.toast("KiCad project exported: " + a.download);
    } catch(e){ (UI.warn || UI.toast)("KiCad project export failed: " + e.message); }
    finally { if (btn){ btn.disabled = false; btn.textContent = old; } }
  },
  install(){
    const bar = document.querySelector("#export-dialog .dlg-buttons");
    if (!bar || document.getElementById("export-kicadproj")) return;
    const b = document.createElement("button");
    b.id = "export-kicadproj"; b.className = "primary"; b.textContent = "KiCad project (.zip)";
    b.title = "Complete KiCad 10 project in one zip: .kicad_pro, schematic (.kicad_sch, symbols linked to footprints), board (.kicad_pcb with footprints, 3D models, tracks, vias, painted copper zones, silkscreen), netlist (.net), 2D placement / pick-and-place (-pos.csv), BOM, Gerbers + drill, schematic PDF and project footprint libraries (hand-traced parts and JLCPCB imports with their 3D models). Built by KiCad on the Studio.";
    b.addEventListener("click", () => HCKiProj.export(b));
    bar.insertBefore(b, bar.firstChild.nextSibling);
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCKiProj.install()); else HCKiProj.install();
