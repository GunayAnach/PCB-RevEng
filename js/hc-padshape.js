/* Pad copper geometry: do not change the footprint's drill or layer reach. */
"use strict";
function hcEditSelectedPad(){
  const sel=UI.sel;
  if(sel?.type!=="pin" || mpDenied("editObjects","edit pads")) return;
  const c=sel.comp, pad=compFootprint(c).pins[sel.pinIdx];
  if(!pad || compEditLocked(c)) return;
  const box=document.createElement("dialog");
  box.innerHTML='<form method="dialog"><h3>Pad copper geometry</h3><label>Shape <select name="shape"><option value="circle">Circle</option><option value="oval">Oval</option><option value="rect">Rectangle</option></select></label><p><label>Width (mm) <input name="w" type="number" required min="0.01" max="100" step="any"></label></p><p><label>Height (mm) <input name="h" type="number" required min="0.01" max="100" step="any"></label></p><p class="pad-error" role="alert"></p><button type="button" class="cancel">Cancel</button> <button type="submit">Apply</button></form>';
  const form=box.querySelector("form"), {shape,w,h}=form.elements;
  shape.value=pad.copperShape || pad.shape;
  w.value=pad.w; h.value=pad.h;
  const sync=()=>{h.disabled=shape.value==="circle";};
  shape.onchange=sync; sync();
  form.querySelector(".cancel").onclick=()=>box.close();
  form.onsubmit=e=>{
    e.preventDefault();
    const width=w.valueAsNumber, height=h.disabled?width:h.valueAsNumber;
    const drill=pad.shape==="circle" && pad.tht!==false ? pad.hole || pad.w/2.5 : 0;
    if(![width,height].every(n=>Number.isFinite(n) && n>0 && n<=100) || Math.min(width,height)<=drill){
      form.querySelector(".pad-error").textContent="Copper dimensions must be positive and larger than the existing drill."; return;
    }
    if(UI.sel?.comp!==c || UI.sel?.pinIdx!==sel.pinIdx || !State.components.includes(c) || compEditLocked(c) || mpDenied("editObjects","edit pads")){ box.close(); return; }
    pushUndo("edit pad geometry");
    const ov={...c.fpParams?.padOv}, n=String(pad.num);
    ov[n]={...ov[n], w:width, h:height, shape:shape.value, ...(drill?{hole:drill}:{})};
    c.fpParams={...c.fpParams,padOv:ov}; delete c._fp;
    markDirty(); requestRender(); UI.refreshInspector(); box.close();
  };
  box.addEventListener("close",()=>box.remove());
  document.body.append(box); box.showModal();
}
document.addEventListener("DOMContentLoaded",()=>{
  const refresh=UI.refreshInspector;
  UI.refreshInspector=function(...args){
    const result=refresh.apply(this,args);
    const sel=UI.sel;
    if(sel?.type==="pin" && !UI.pinSel.length && !compEditLocked(sel.comp)){
      const btn=document.createElement("button"); btn.type="button"; btn.textContent="Pad size / shape…";
      btn.id="hc-padshape"; btn.onclick=hcEditSelectedPad; document.getElementById("inspector").append(btn);
    }
    return result;
  };
});
