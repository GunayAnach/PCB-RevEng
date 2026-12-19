/* ===== ui/layers.js — layer panel ===== */
"use strict";

/* ---------------- layer panel ---------------- */
UI.refreshLayerList = () => {
  const list = $("#layer-list");
  list.innerHTML = "";
  // image replace / delete are host-only during a multiplayer session
  const mpLock = (typeof mpGuestLocked === "function" && mpGuestLocked()) ? "disabled" : "";
  const dh = $("#drop-hint");
  dh.style.display = State.layers.length ? "none" : "flex";
  if (!State.layers.length) dh.classList.remove("faded");   // show fresh; activity re-fades it
  for (const l of State.layers){
    const card = document.createElement("div");
    card.className = "layer-card" + (l.id === UI.activeLayerId ? " active" : "");
    card.innerHTML = `
      <div class="layer-head">
        <button class="vis" title="Show / hide">${l.visible ? "👁" : "—"}</button>
        <div class="name" style="flex:0 1 auto;cursor:pointer;${(l.visible && !(View.sideOff||{})[l.side]) ? "" : "opacity:.5;text-decoration:line-through"}" data-tip="Click the name to show ONLY this side (its photo, traces, copper and parts; the other side is hidden). Click it again for both sides. Clicking elsewhere on the card just selects it, so both sides can be overlaid with the opacity sliders; the eye hides / shows the photo only." title="${l.url ? "Hosted image — loaded live from "+escAttr(l.url)+" and NOT saved in the project" : escAttr(l.name)}">${l.url ? "🔗 " : ""}${escAttr(l.name)}</div>
        <span class="layer-pick" style="flex:1;align-self:stretch;min-width:12px;cursor:default" title="Click here (or anywhere on the card) to select this layer"></span>
        <button class="del" title="Remove layer" ${mpLock}>✕</button>
      </div>
      <div class="layer-row">
        <select class="side-sel" title="Which physical side this photo shows" ${mpLock}>${sideOptionsHtml(l.side)}</select>
        <label title="Mirror image horizontally (back-side photos usually need this so they align with the front)">
          <input type="checkbox" class="mir" ${l.mirror?"checked":""} ${mpLock}>⇋</label>
        <label title="Lock layer against accidental dragging"><input type="checkbox" class="lock" ${l.locked?"checked":""} ${mpLock}>🔒</label>
        <button class="repl" title="Replace this layer's image with another file — position, scale, rotation, mirror and alignment are kept" ${mpLock}>🖼⇆</button>
      </div>
      <input type="range" class="op" min="0" max="100" value="${Math.round(l.opacity*100)}" title="Opacity">`;
    card.querySelector(".side-sel").value = l.side;
    card.querySelector(".name").addEventListener("click", (e)=>{
      // the name SOLOS this side: selects it, shows its photo + copper and the view of that side,
      // hides the other side (photo + copper). Clicking the name of the soloed side again shows
      // both again. The rest of the card only selects (both sides can stay on for overlaying).
      e.stopPropagation();
      View.sideOff = View.sideOff || {};
      const others = State.layers.filter(x => x.side !== l.side && (x.side === "front" || x.side === "back"));
      const solo = l.visible && !View.sideOff[l.side] && others.every(x => !x.visible) &&
                   ["front", "back"].every(s => s === l.side || View.sideOff[s]);
      if (solo){
        for (const x of State.layers) x.visible = true;
        View.sideOff = {};
        UI.toast("Both sides shown · use the opacity sliders to blend");
      } else {
        for (const x of State.layers) x.visible = x.side === l.side || (x.side !== "front" && x.side !== "back" && x.visible);
        if (l.opacity < 0.05) l.opacity = 1;
        View.sideOff = {}; for (const s of ["front", "back"]) if (s !== l.side) View.sideOff[s] = true;
        UI.activeLayerId = l.id;
        UI.setDrawSide(l.side);
        if (typeof toggleFlip === "function" && !View.split &&
            ((l.side === "back" && !View.flip) || (l.side === "front" && View.flip))) toggleFlip();
        if (typeof markDirty === "function") markDirty();
        UI.toast((SIDE_LABELS[l.side] || l.side) + " only: its photo and copper · click the name again for both sides");
      }
      UI.refreshLayerList(); requestRender();
    });
    card.addEventListener("click", (e)=>{
      if (e.target.closest("button,select,input,label")) return;
      UI.activeLayerId = l.id;
      // selecting a card only selects it (and the draw side); showing / hiding a side is done
      // with its name (photo + copper) or its eye (photo only)
      UI.refreshLayerList();
      if (typeof markDirty === "function") markDirty();   // persist the new active layer for reload
      UI.setDrawSide(l.side); // selecting the back image switches drawing to Back, etc.
      UI.autoXrayForLayer(l); // selecting the X-ray image turns on X-ray view
      // double-click (2nd click; the 1st click rebuilt the card, so a native dblclick never fires)
      // SHOWS this layer (solo, like the 1…0 keys) and switches the view to its side:
      // back → mirrored, front → normal
      if (e.detail >= 2){
        if (View.split){
          View.paneLayer.left = l.id; View.paneSide.left = l.side;
          UI.refreshSplitControls();
        } else {
          for (const x of State.layers) x.visible = (x === l);
          l.opacity = Math.max(l.opacity, 0.9);
        }
        if (typeof toggleFlip === "function" &&
            ((l.side === "back" && !View.flip) || (l.side === "front" && View.flip))) toggleFlip();
        UI.refreshLayerList(); requestRender();
      }
    });
    card.querySelector(".vis").addEventListener("click", ()=>{ l.visible = !l.visible; UI.refreshLayerList(); requestRender(); });
    card.querySelector(".del").addEventListener("click", ()=>{
      if (typeof mpBlockImageOp === "function" && mpBlockImageOp()) return;   // host-only in multiplayer
      if (!confirm("Remove layer “" + l.name + "”?")) return;
      State.layers = State.layers.filter(x => x !== l);
      if (UI.activeLayerId === l.id) UI.activeLayerId = State.layers[0]?.id ?? null;
      if (typeof markImagesDirty === "function") markImagesDirty();
      UI.refreshLayerList(); requestRender();
    });
    card.querySelector(".side-sel").addEventListener("change", (e)=>{
      if (typeof mpBlockImageOp === "function" && mpBlockImageOp()){ e.target.value = l.side; return; }
      const was = l.side;
      l.side = e.target.value;
      // back photos are mirrored by default (only while not yet warped/aligned)
      if (!l.warp){
        if (l.side === "back" && was !== "back" && !l.mirror){
          l.mirror = true; UI.toast("Layer mirrored ⇋ (back-side photo default)");
        } else if (was === "back" && l.side !== "back" && l.mirror){
          l.mirror = false;
        }
      }
      UI.setDrawSide(l.side);
      UI.refreshLayerList(); requestRender();
    });
    card.querySelector(".mir").addEventListener("change", (e)=>{
      if (typeof mpBlockImageOp === "function" && mpBlockImageOp()){ e.target.checked = l.mirror; return; }
      l.mirror = e.target.checked;
      if (l.warp){ // warped layers mirror in image space: W · diag(-1,1)
        l.warp = { a:-l.warp.a, b:-l.warp.b, c:l.warp.c, d:l.warp.d };
      }
      requestRender();
    });
    card.querySelector(".lock").addEventListener("change", (e)=>{
      if (typeof mpBlockImageOp === "function" && mpBlockImageOp()){ e.target.checked = l.locked; return; }
      l.locked = e.target.checked;
    });
    card.querySelector(".repl").addEventListener("click", (e)=>{
      if (typeof mpBlockImageOp === "function" && mpBlockImageOp()) return;   // host-only in multiplayer
      UI.showContextMenu(e.clientX, e.clientY, [
        { label:"Replace from file…", action:()=>{
            UI._replaceLayerId = l.id;
            $("#file-layer-replace").click();
          } },
        { label:"Replace from URL… (loaded live, not saved)", action:()=>{
            UI.openUrlDialog((u)=> replaceLayerImageFromURL(l, u));
          } },
      ]);
    });
    card.querySelector(".op").addEventListener("input", (e)=>{
      l.opacity = e.target.value/100;
      if (!l.visible){ l.visible = true; card.querySelector(".vis").textContent = "👁"; }   // dragging the slider brings a hidden photo back to blend
      requestRender(); });
    list.appendChild(card);
  }
  UI.refreshXrayBtn();
  UI.refreshSplitControls();   // keep the split-view layer dropdowns in sync with the layer list
};

