/* ===== hc-tips.js — hover help for every section of the workbench =====
   One place for the tooltips: what a control does, and the rules behind it that came
   out of real use (how nets join, what Board layout keeps, how the 3D model is made…).
   Applied to static controls at load, and to menus/panels created later (observer).
   Controls with no tip of their own borrow their label's tip. */
"use strict";
const HCTips = {
  byId: {
    /* ---------- Board view: tools ---------- */
    "toolbar": "Board tools. S Select · C Component · W Trace · V Via · K Cut · Pen paints copper · Note. Middle-drag or Space-drag pans with any tool; two-finger drag pans and pinch zooms on a trackpad.",
    "draw-side": "Copper side you draw on: new traces, pen strokes and parts go here [D cycles]. Only copper on this side is snapped to and joined; through-hole pads and through vias reach both sides.",
    "btn-flip": "Look at the board from the back (mirrored), like turning the real PCB over [F]. Changes the view only, never the board.",
    "btn-xray": "X-ray: show both sides at once. The side you are NOT drawing on is dimmed; you still draw on the Draw-on side.",
    "btn-split": "Split view [Y]: Front left, Back right, one shared camera, so the same spot lines up in both halves. Draw or select in either half.",
    "btn-ratsnest": "Ratsnest airwires (click to cycle). Net = shortest tree joining every pad/via of a net (unrouted connections show as thin lines); Star = spokes from the selected pad. Hover a net to isolate it.",
    "net-search": "Find a net by name and highlight its pads, vias and traces. Auto names like N$197 are just labels: two items with the same name are not proof they are joined by copper (right-click → Split net by copper separates them).",
    "btn-check": "List pads that still have no net.",
    "btn-shuffle-net-colors": "New colours for the unprotected nets; connections are not changed. Schematic wires use the same colours.",
    "chk-hidecomponents": "Hide parts and pads in the board view (also stops them being selected). Handy with the Pen tool to paint copper around parts.",
    "chk-hidetraces": "Hide every trace and pen stroke (they can't be selected while hidden).",
    "chk-hidevias": "Hide every via (they can't be selected while hidden).",
    "chk-hidelabels": "Hide the editor's floating ref/value labels. Showing them turns the Silkscreen view off.",
    "chk-hideimage": "Hide all photo layers at once without changing each layer's own visibility.",
    "chk-silk": "Silkscreen: each part's reference at real printed size, where it will be on the board and in KiCad. Turning it on hides the floating Labels. In Select, drag a label to move it (0.05 mm grid, Shift = free), R over a label turns it 90°.",
    "pen-bar": "Copper pen settings: size (also [ / ]) and the net for paint that touches no copper yet. Drag paints, Ctrl/⌘+clicks make a filled polygon (inside click cuts in), Alt-drag erases.",
    /* ---------- Photo automation ---------- */
    "hc-photo-place": "AutoPlace Parts: AI looks at the photos and suggests footprints. You review them; values start as “?” and no nets are assigned. Correct the pads before AutoTrace.",
    "hc-photo-trace": "AutoTrace: follows copper on the photo between pads and vias and proposes routes to review. It never merges two existing nets and skips large copper areas. Tick “Pads aligned to photos” first.",
    "hc-photo-polarity": "Does copper look lighter or darker than the solder mask on these photos?",
    "hc-photo-sensitivity": "Minimum brightness difference counted as copper; lower finds fainter traces but more noise.",
    "hc-photo-all": "Tick every proposed route.",
    "hc-photo-apply": "Create the ticked routes as traces (one undo step).",
    "hc-photo-discard": "Throw the proposals away; nothing on the board changes.",
    /* ---------- Schematic ---------- */
    "sch-arrange": "Choose a layout; it applies at once and is remembered (undoable). Board layout / Board tracing put parts where they sit on the PCB, turned like the board. Symbols you moved or rotated by hand stay put in Board layout and Compact; IC-centred, Sorted, Closest and Optimized move every symbol and forget hand placement. Shift+Compact resets hand placement.",
    "sch-compact": "Pull the current layout together until symbols just clear each other, keeping who is left/right/above/below. Hand-placed symbols stay; Shift-click moves them too.",
    "sch-fit": "Zoom to fit every symbol.",
    "sch-routing-guides": "Dashed guides for schematic wires still to draw. They are not PCB errors.",
    "sch-autolabels": "Show each connected pin's net name (faint). N pins a movable label to the hovered pin or wire instead (manual labels are exported).",
    "sch-export": "Export a KiCad schematic (.kicad_sch) with this arrangement.",
    "sch-pcb-check": "Re-check the board copper and list pads to review: split nets (same name, separate copper) and copper touching two nets. Click one to jump to it on the board.",
    "sch-pcb-overlay": "Draw schematic wires from the PCB's copper, in the Board view net colours (dashed = split copper island). Your own wires are never rewritten.",
    "sch-name-gnd": "Name the largest unnamed net GND (undoable). Never done automatically.",
    "sch-make-editable": "Turn the PCB-derived wires into normal schematic wires you can select, drag and bend.",
    "sch-hide-components": "Hide schematic symbols (this browser only).",
    "sch-hide-wires": "Hide schematic wires (this browser only).",
    "sch-hide-nets": "Hide net names on wires (this browser only).",
    "sch-hide-autonames": "Hide automatic names like N$197 until you name the net.",
    "sch-hide-labels": "Hide net labels you placed (this browser only).",
    "sch-hide-pinrefs": "Hide the IC pin each passive pin connects to, e.g. U1:18.",
    /* ---------- 3D ---------- */
    "pcb3d-wrap": "KiCad's 3D model of this board. Left-drag orbits (any angle, underneath too), right / middle / Shift-drag pans, scroll or pinch zooms toward the cursor, double-click returns to the last view.",
    "pcb3d-mask": "Solder mask colour. Recolours instantly; traces show through it as lighter raised lines like in KiCad.",
    "pcb3d-silk": "Silkscreen colour. Recolours instantly.",
    "pcb3d-render": "Rebuild the 3D model from the board as it is now (after editing traces, parts or silkscreen). Takes a few seconds.",
    "pcb3d-snap": "Save the current 3D view as a PNG.",
    "pcb3d-hide-components": "Bare board: no part bodies (rebuilds).",
    "pcb3d-hide-traces": "Leave out traces, painted planes and pours (rebuilds).",
    "pcb3d-hide-labels": "Leave out reference designators / part silkscreen (rebuilds).",
    "pcb3d-hide-vias": "Leave out vias (rebuilds).",
    "btn-stack3d": "Vias 3D: an exploded view of the copper layers and the vias joining them. The realistic board is the 3D tab.",
    /* ---------- other tabs / dialogs ---------- */
    "bom-addcol": "Add your own column to the BOM (e.g. supplier, notes).",
    "bom-export": "Download the BOM as CSV.",
    "nets-search": "Filter the net list by name.",
    "nets-expand": "Open every net to show its pads, vias and traces.",
    "nets-collapse": "Close every net.",
    "export-format": "File format to export.",
    "export-download": "Save the export as a file.",
    "export-copy": "Copy the export to the clipboard.",
  },
  /* menu items and buttons created on the fly, matched by their text */
  byText: [
    [/^Split net .* by copper/, "Each separate piece of copper carrying this name becomes its own net; the biggest keeps the name. Use it when two things share a name only because of an earlier merge (e.g. J2 pins 4 and 5 both on N$197). One undo step."],
    [/^Merge|^Join .*net/i, "Joining nets renames the other net EVERYWHERE on the board, including copper that never touches this one. Deleting the joining trace later won't undo that; use Split net by copper."],
    [/^Rename net/i, "Renaming onto a name that already exists joins the two nets everywhere on the board."],
    [/^Delete/i, "Delete (undoable). Removing a trace or via that was the only link splits an auto-named N$ net into separate nets; named nets are only offered the split."],
  ],
  apply(root){
    root = root || document;
    for (const [id, tip] of Object.entries(HCTips.byId)){
      const el = (root.getElementById ? root : document).getElementById(id);
      if (el && !el.dataset.hcTip){ el.title = tip; el.dataset.hcTip = "1";
        const lab = el.closest("label"); if (lab && !lab.dataset.hcTip){ lab.title = tip; lab.dataset.hcTip = "1"; } }
    }
    const views = { iso: "Iso: three-quarter view from the top front.", top: "Top: straight down, as in the Board view.",
                    bottom: "Bottom: the board turned over (like picking it up and flipping it), seen from straight above, so back-side parts stand up towards you.", isoBack: "Iso back: the board turned over and seen at three-quarter view: back-side parts such as SW3 point up. Iso / Top turn it back." };
    document.querySelectorAll("[data-3d-view]").forEach(b => { if (!b.title) b.title = views[b.dataset["3dView"]] || ""; });
    // controls without a tip borrow it from their label (and labels from their control)
    document.querySelectorAll("input, select, button, textarea").forEach(el => {
      if (el.title) return;
      const lab = el.closest("label[title]") || (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"][title]`));
      if (lab) el.title = lab.title;
    });
    document.querySelectorAll("label:not([title])").forEach(lab => {
      const c = lab.querySelector("[title]") || (lab.htmlFor && document.getElementById(lab.htmlFor));
      if (c && c.title) lab.title = c.title;
    });
  },
  textTip(el){
    if (el.title || el.nodeType !== 1) return;
    const t = (el.textContent || "").trim();
    for (const [re, tip] of HCTips.byText) if (re.test(t)){ el.title = tip; return; }
  },
  install(){
    HCTips.apply();
    new MutationObserver(ms => {
      for (const m of ms) for (const n of m.addedNodes){
        if (n.nodeType !== 1) continue;
        if (n.id === "ctx-menu" || n.classList.contains("ctx-item")) n.querySelectorAll(".ctx-item").forEach(HCTips.textTip);
        if (n.classList.contains("ctx-item")) HCTips.textTip(n);
      }
    }).observe(document.body, { childList: true });
    setTimeout(() => HCTips.apply(), 1500);    // panels injected after load (HCBoard, photo automation…)
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCTips.install());
else HCTips.install();
