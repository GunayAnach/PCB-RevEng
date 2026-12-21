/* ===== hc-autoalign.js — HouseControl fork additions =====
   1. "Auto" button in the Image layers toolbar: aligns the back photo onto the front
      photo with OpenCV on the container (/api/align) — board outline + drilled holes.
      The result is written into the layer's normal transform (warp/tx/ty), so the
      existing opacity slider, Align/Deskew tools and undo all keep working on it.
   2. Landmark alignment (perspective-correct): the existing 4-point Align tool is solved
      as a HOMOGRAPHY instead of an affine when the server is available, and the result is
      baked into the back photo's pixels (/api/warp) so vias line up across the whole board
      even when the photos were not taken square-on. Quality checks warn about clustered or
      collinear landmarks. Undo restores the original pixels.
   3. "Cycle" button: animates the back layer's transparency so you can check alignment.
   4. When served by our container, pre-fill the AI settings with the local relay
      (/ai/v1 → Hermes) unless the user has already chosen something.
   Kept in its own file so upstream updates merge cleanly. */
"use strict";
const HC = {
  served: location.protocol.startsWith("http"),
  MAX_UPLOAD: 2000,      // px, long side sent to the server

  async health(){
    try { const r = await fetch("/api/health", { cache: "no-store" }); return r.ok ? r.json() : null; }
    catch(e){ return null; }
  },

  _blob(img, maxSide){
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const s = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return new Promise(res => c.toBlob(b => res({ blob: b, s, w, h }), "image/jpeg", 0.9));
  },

  pickLayers(){
    const L = (State.layers || []).filter(l => l.img);
    const act = UI.activeLayer && UI.activeLayer();
    let back = act && act.img && act.side !== "front" ? act : L.find(l => l.side === "back");
    const front = L.find(l => l.side === "front" && l !== back);
    return { front, back };
  },

  async autoAlign(){
    const { front, back } = HC.pickLayers();
    if (!front || !back){ UI.toast("Auto-align needs a Front photo layer and a Back photo layer (set the side on each layer card)"); return; }
    if (back.locked){ UI.toast("“" + back.name + "” is locked"); return; }
    UI.toast("Auto-aligning “" + back.name + "” onto “" + front.name + "”…");
    let res;
    try {
      const [f, b] = await Promise.all([HC._blob(front.img, HC.MAX_UPLOAD), HC._blob(back.img, HC.MAX_UPLOAD)]);
      const fd = new FormData();
      fd.append("front", f.blob, "front.jpg");
      fd.append("back", b.blob, "back.jpg");
      fd.append("mirror", "true");
      const r = await fetch("/api/align", { method: "POST", body: fd });
      if (!r.ok) throw new Error((await r.text()).slice(0, 200));
      res = await r.json();
      res._sf = f.s; res._sb = b.s; res._fw = f.w; res._fh = f.h; res._bw = b.w; res._bh = b.h;
    } catch(e){ UI.toast("Auto-align failed: " + (e.message || e)); return; }

    if (res.h_refined && res.H){
      // perspective-correct fit available → bake it (H at upload scale → full-res px)
      const sf = res._sf, sb = res._sb, H0 = res.H;
      const H = [[H0[0][0]*sb/sf, H0[0][1]*sb/sf, H0[0][2]/sf],
                 [H0[1][0]*sb/sf, H0[1][1]*sb/sf, H0[1][2]/sf],
                 [H0[2][0]*sb,    H0[2][1]*sb,    H0[2][2]]];
      try {
        await HC.bakeHomography(back, front, H);
        UI.toast("Auto-aligned “" + back.name + "” with perspective correction (" + res.holes.matched + " holes, " + res.hole_rms_px + " px). Check with the opacity slider or Cycle. Ctrl+Z undoes.");
        return;
      } catch(e){ /* fall through to affine */ }
    }
    // affine (back px → front px) at upload scale → full-resolution image px
    const A = res.affine, k = res._sb / res._sf;
    const Al = { a: A[0][0]*k, c: A[0][1]*k, b: A[1][0]*k, d: A[1][1]*k };
    const At = { x: A[0][2] / res._sf, y: A[1][2] / res._sf };
    // layer model: world = (tx,ty) + L·(p − centre). Back must satisfy world_B(q) = world_F(A·q).
    const LF = layerLinear(front);
    const cF = { x: res._fw/2, y: res._fh/2 }, cB = { x: res._bw/2, y: res._bh/2 };
    const qx = Al.a*cB.x + Al.c*cB.y + At.x - cF.x;
    const qy = Al.b*cB.x + Al.d*cB.y + At.y - cF.y;
    pushUndo("auto-align " + back.name);
    back.warp = {
      a: LF.a*Al.a + LF.c*Al.b,  b: LF.b*Al.a + LF.d*Al.b,
      c: LF.a*Al.c + LF.c*Al.d,  d: LF.b*Al.c + LF.d*Al.d,
    };
    back.tx = front.tx + LF.a*qx + LF.c*qy;
    back.ty = front.ty + LF.b*qx + LF.d*qy;
    back.mirror = true;
    back.visible = true;
    if (!(back.opacity < 0.95)) back.opacity = 0.5;   // show both so the fit can be checked
    if (typeof markImagesDirty === "function") markImagesDirty();
    UI.refreshLayerList();
    requestRender();
    const q = Math.round((res.iou_affine ?? res.iou) * 100);
    UI.toast("Auto-aligned “" + back.name + "”: outline overlap " + q + "% (" + res.method +
             (res.holes && res.holes.matched ? ", " + res.holes.matched + " holes" : "") +
             (res.hole_rms_px != null ? ", hole fit " + res.hole_rms_px + " px" : "") +
             "). Check with the opacity slider or Cycle; for exact vias everywhere use Align (4 landmarks, perspective-corrected). Ctrl+Z undoes.");
  },

  /* back px -> front px homography: bake into back layer's pixels in the front's frame */
  async bakeHomography(back, front, H){
    const bw = back.img.naturalWidth || back.img.width, bh = back.img.naturalHeight || back.img.height;
    const fw = front.img.naturalWidth || front.img.width, fh = front.img.naturalHeight || front.img.height;
    const src = await HC._blob(back.img, Math.max(bw, bh));          // full resolution
    const fd = new FormData();
    fd.append("image", src.blob, "back.jpg");
    fd.append("H", JSON.stringify(H));
    fd.append("width", String(fw)); fd.append("height", String(fh));
    const r = await fetch("/api/warp", { method: "POST", body: fd });
    if (!r.ok) throw new Error((await r.text()).slice(0, 200));
    const blob = await r.blob();
    const dataURL = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataURL; });
    pushUndo("align (perspective) " + back.name);
    back.img = img; back.dataURL = dataURL; back.url = null;
    back.tiles = (typeof ImageTiles !== "undefined" && ImageTiles.shouldTile(img)) ? ImageTiles.build(img) : null;
    commitLayerImage(back);
    // pixels now live in the front photo's frame (already mirrored) → same transform as front
    const LF = layerLinear(front);
    back.warp = { a: LF.a, b: LF.b, c: LF.c, d: LF.d };
    back.tx = front.tx; back.ty = front.ty; back.rot = front.rot || 0; back.scale = front.scale || 1;
    back.mirror = false;
    back.visible = true;
    if (!(back.opacity < 0.95)) back.opacity = 0.5;
    if (typeof markImagesDirty === "function") markImagesDirty();
    UI.refreshLayerList();
    requestRender();
  },

  /* PCB-Tracer-style landmark quality checks (pts in one image's px) */
  landmarkWarnings(pts, w, h){
    const warn = [];
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    if (Math.max(...xs) < w/2) warn.push("all landmarks are in the left half — add one toward the right");
    if (Math.min(...xs) > w/2) warn.push("all landmarks are in the right half — add one toward the left");
    if (Math.max(...ys) < h/2) warn.push("all landmarks are in the top half — add one toward the bottom");
    if (Math.min(...ys) > h/2) warn.push("all landmarks are in the bottom half — add one toward the top");
    const span = Math.hypot(w, h);
    for (let i=0;i<pts.length;i++) for (let j=i+1;j<pts.length;j++) for (let k=j+1;k<pts.length;k++){
      const a = pts[i], b = pts[j], c = pts[k];
      const area2 = Math.abs((b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x));
      const longest = Math.max(Math.hypot(b.x-a.x,b.y-a.y), Math.hypot(c.x-a.x,c.y-a.y), Math.hypot(c.x-b.x,c.y-b.y));
      if (longest > 0 && area2 / longest < span * 0.01) { warn.push("three landmarks are almost in a straight line"); i = j = k = 99; }
    }
    return warn;
  },

  hookLandmarkAlign(){
    if (typeof applyPointAlign !== "function" || HC._origPointAlign) return;
    HC._origPointAlign = applyPointAlign;
    window.applyPointAlign = function(layer){
      const pts = Tools.alignPts || [];
      const front = (State.layers || []).find(l => l.side === "front" && l.img && l !== layer);
      if (!HC.serverOK || !front || !layer || !layer.img || pts.length < 8) return HC._origPointAlign(layer);
      const mov = pts.slice(0,4).map(p => worldToImagePx(layer, p.x, p.y));
      const ref = pts.slice(4,8).map(p => worldToImagePx(front, p.x, p.y));
      const fw = front.img.naturalWidth || front.img.width, fh = front.img.naturalHeight || front.img.height;
      const warn = HC.landmarkWarnings(ref, fw, fh);
      const h = solveHomography(mov, ref);
      if (!h){ UI.toast("Landmarks are degenerate (collinear / too close) — alignment aborted"); Tools.alignPts = null; Tools.alignLayer = null; return; }
      const H = [[h[0],h[1],h[2]],[h[3],h[4],h[5]],[h[6],h[7],h[8] ?? 1]];
      Tools.alignPts = null; Tools.alignLayer = null;
      UI.toast("Aligning “" + layer.name + "” with perspective correction…");
      HC.bakeHomography(layer, front, H).then(() => {
        if (Tools.alignReturnId != null && getLayer(Tools.alignReturnId)){ UI.activeLayerId = Tools.alignReturnId; }
        Tools.alignReturnId = null;
        if (typeof TOOL_HINTS !== "undefined") UI.setHint(TOOL_HINTS.align);
        UI.toast("Landmark-aligned “" + layer.name + "” (perspective-corrected)" + (warn.length ? ". Check: " + warn.join("; ") : "") + ". Ctrl+Z undoes.");
      }).catch(e => { UI.toast("Perspective align failed (" + (e.message||e) + ") — using standard 4-point align"); Tools.alignPts = pts; HC._origPointAlign(layer); });
    };
  },

  /* transparency cycle (virtual X-ray) */
  toggleCycle(btn){
    if (HC._cycle){ cancelAnimationFrame(HC._cycle.raf); const l = HC._cycle.layer; l.opacity = HC._cycle.op0; HC._cycle = null; btn.classList.remove("active"); UI.refreshLayerList(); requestRender(); return; }
    const { back } = HC.pickLayers();
    if (!back){ UI.toast("No back photo layer to cycle"); return; }
    back.visible = true;
    HC._cycle = { layer: back, op0: back.opacity, t0: performance.now(), raf: 0 };
    btn.classList.add("active");
    const step = (t) => {
      if (!HC._cycle) return;
      const ph = ((t - HC._cycle.t0) / 2500) * 2 * Math.PI;   // 2.5 s per cycle
      back.opacity = 0.5 - 0.5 * Math.cos(ph);
      requestRender();
      HC._cycle.raf = requestAnimationFrame(step);
    };
    HC._cycle.raf = requestAnimationFrame(step);
  },

  init(){
    const deskew = document.getElementById("btn-deskew");
    if (deskew && !document.getElementById("btn-autoalign")){
      const b = document.createElement("button");
      b.id = "btn-autoalign";
      b.textContent = "Auto";
      b.title = "Auto-align: line the Back photo up with the Front photo automatically (board outline + holes, computed on the WorkBenchy server). Undo with Ctrl+Z.";
      b.addEventListener("click", () => HC.autoAlign());
      deskew.parentNode.insertBefore(b, deskew.nextSibling);
      const cy = document.createElement("button");
      cy.id = "btn-xcycle";
      cy.textContent = "Cycle";
      cy.title = "Virtual X-ray: smoothly fade the Back photo in and out over the Front to check via alignment. Click again to stop.";
      cy.addEventListener("click", () => HC.toggleCycle(cy));
      b.parentNode.insertBefore(cy, b.nextSibling);
    }
    HC.health().then(h => {
      HC.serverOK = !!h;
      HC.hookLandmarkAlign();
      const btn = document.getElementById("btn-autoalign");
      if (!h){ if (btn){ btn.disabled = true; btn.title = "Auto-align needs the WorkBenchy server (not available when opened as a file)"; } return; }
      // AI defaults → local relay (only if the user hasn't configured AI yet)
      try {
        if (!localStorage.getItem(AI.LS.provider)){
          localStorage.setItem(AI.LS.provider, "local");
          localStorage.setItem(AI.LS.baseurl, location.origin + "/ai/v1");
          localStorage.setItem(AI.LS.model("local"), "hermes-agent");
        }
      } catch(e){}
    });
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HC.init());
else HC.init();
