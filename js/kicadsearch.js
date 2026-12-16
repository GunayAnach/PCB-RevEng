/* ===== kicadsearch.js — autocomplete for KiCad footprint fields, backed by
   footprints_kicad.txt (one footprint name per line) ===== */
"use strict";

const KicadFootprints = [];
let _kfLoading = false;

function _kfIngest(text){
  for (const line of text.split(/\r?\n/)){
    const s = line.trim();
    if (s) KicadFootprints.push(s);
  }
}

function loadKicadFootprints(){
  if (_kfLoading || KicadFootprints.length) return;
  // preferred: the bundled footprints_kicad.js (a <script>, so it works on file://
  // where fetch() is blocked by CORS). Fall back to fetching the .txt over http.
  if (typeof window.KICAD_FOOTPRINTS_TEXT === "string"){ _kfIngest(window.KICAD_FOOTPRINTS_TEXT); return; }
  _kfLoading = true;
  const done = () => { _kfLoading = false; };
  const viaScript = () => {
    // file:// fallback — pull in the JS data file via a script tag
    const s = document.createElement("script");
    s.src = "footprints_kicad.js?v=25";
    s.onload = () => { if (typeof window.KICAD_FOOTPRINTS_TEXT === "string") _kfIngest(window.KICAD_FOOTPRINTS_TEXT); done(); };
    s.onerror = done;
    document.head.appendChild(s);
  };
  // on file:// fetch is CORS-blocked and only spams the console — go straight to the script
  if (location.protocol === "file:"){ viaScript(); return; }
  fetch("footprints_kicad.txt?v=25")
    .then(r => r.ok ? r.text() : Promise.reject(new Error("fetch " + r.status)))
    .then(text => { _kfIngest(text); done(); })
    .catch(viaScript);
}

/* the inputs that get autocomplete: the footprint dialog field, the inspector
   field, and the Footprint column cells in the BOM editor */
function _kfIsTarget(t){
  return !!t && (t.id === "fp-kicad" || t.id === "i-kicad" ||
    (t.dataset && t.dataset.f === "footprint" && t.classList && t.classList.contains("bom-cell")));
}

let _kfBox = null, _kfInput = null, _kfDlg = null;

/* word search: "0402 cap", "sot 23", "c 0402 metric" — every word must match (in any
   order); spaces, "_" and "-" are interchangeable; common part words map to KiCad's
   name prefixes (capacitor → C_…, resistor → R_…, led → LED_…). Best matches first. */
const KF_ALIAS = { capacitor:"c_", cap:"c_", resistor:"r_", res:"r_", inductor:"l_", ind:"l_",
  diode:"d_", led:"led_", crystal:"crystal", xtal:"crystal", connector:"conn", header:"pinheader",
  transistor:"sot", mosfet:"sot", switch:"sw_", button:"sw_", fuse:"fuse", battery:"battery" };
function _kfNorm(s){ return s.toLowerCase().replace(/[\s_\-]+/g, " ").trim(); }
function kfSearch(query, limit){
  const toks = _kfNorm(query || "").split(" ").filter(Boolean);
  if (!toks.length) return [];
  const scored = [];
  for (const f of KicadFootprints){
    const lf = f.toLowerCase(), n = _kfNorm(f), words = n.split(" ");
    let score = 0, ok = true;
    for (const t of toks){
      const al = KF_ALIAS[t];
      if (al && lf.startsWith(al)){ score += 6; continue; }
      if (words.includes(t)) score += 4;
      else if (words.some(w => w.startsWith(t))) score += 3;
      else if (n.includes(t) || lf.includes(t)) score += 1;
      else { ok = false; break; }
    }
    if (ok) scored.push([score * 1000 - f.length, f]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit || 25).map(s => s[1]);
}

function _kfStyle(){
  if (document.getElementById("kf-style")) return;
  const st = document.createElement("style");
  st.id = "kf-style";
  st.textContent =
    "#kf-dropdown{z-index:99999;overflow:auto;max-height:340px;background:#1c222b;" +
    "border:1px solid #3c4856;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.6);font-size:12px}" +
    "#kf-dropdown .kf-item{padding:4px 9px;color:#cdd5df;cursor:pointer;white-space:nowrap}" +
    "#kf-dropdown .kf-item:hover,#kf-dropdown .kf-item.sel{background:#2a3340;color:#fff}" +
    "#kf-preview{z-index:99999;width:470px;background:#1c222b;border:1px solid #3c4856;border-radius:8px;padding:8px;" +
    "box-shadow:0 8px 24px rgba(0,0,0,.6);pointer-events:none;font-size:11px;color:#aab4c2}" +
    "#kf-preview .kfp-name{color:#fff;font-size:12px;margin-bottom:6px;word-break:break-all}" +
    "#kf-preview .kfp-row{display:flex;gap:8px}#kf-preview figure{margin:0;flex:1;text-align:center}" +
    "#kf-preview img{width:223px;height:170px;object-fit:contain;border-radius:5px;display:block}" +
    "#kf-preview .kfp-2d{background:#fff}#kf-preview .kfp-3d{background:#2a3340}" +
    "#kf-preview img.loading{background-image:linear-gradient(90deg,#2a3340,#34404f,#2a3340);background-size:200% 100%;animation:kfpl 1s linear infinite}" +
    "@keyframes kfpl{to{background-position:-200% 0}}";
  document.head.appendChild(st);
}

function _kfHide(){
  // restore the host dialog's clipping we temporarily disabled
  if (_kfDlg){ _kfDlg.style.overflow = ""; _kfDlg = null; }
  if (_kfBox){ _kfBox.remove(); _kfBox = null; }
  _kfPreviewHide();
  _kfInput = null;
  document.removeEventListener("pointerdown", _kfOutside, true);
}
function _kfOutside(e){
  if (_kfBox && !_kfBox.contains(e.target) && e.target !== _kfInput) _kfHide();
}

function _kfShow(input){
  if (!KicadFootprints.length){ loadKicadFootprints(); return; }
  // the bundled list stores BARE footprint names (no "Library:" prefix), but the
  // user may type/paste a fully-qualified "Library:Footprint" name (which the
  // validity check accepts by stripping the prefix). Match on the part after the
  // last colon so qualified names are still found, and re-attach the typed library
  // prefix when a suggestion is picked.
  const raw = input.value.trim();
  const colon = raw.lastIndexOf(":");
  const lib = colon >= 0 ? raw.slice(0, colon + 1) : "";
  const q = colon >= 0 ? raw.slice(colon + 1) : raw;
  // empty field → recently used footprints; otherwise recent matches first, then the rest
  const rec = _kfRecent();
  const hits = q ? kfSearch(q, 40) : rec.slice();
  const matches = [...hits.filter(m => rec.includes(m)), ...hits.filter(m => !rec.includes(m))].slice(0, 25);
  const jlcQ = raw.length >= 3 ? raw : "";          // also ask JLCPCB / LCSC (vast part catalogue)
  if (!matches.length && !jlcQ){ _kfHide(); return; }
  _kfStyle();
  if (!_kfBox){
    _kfBox = document.createElement("div");
    _kfBox.id = "kf-dropdown";
    document.addEventListener("pointerdown", _kfOutside, true);
  }
  // A modal <dialog> makes everything outside it inert (un-clickable) and renders
  // in the top layer, so the dropdown must be a DESCENDANT of the dialog to be both
  // interactive and painted above it. But a <dialog>'s UA style is overflow:auto +
  // max-height, which CLIPS the dropdown — so while it's open we switch the host
  // dialog to overflow:visible (its compact content fits fine) and restore on hide.
  const dlg = input.closest("dialog[open]");
  const host = dlg || document.body;
  if (_kfBox.parentNode !== host) host.appendChild(_kfBox);
  if (_kfDlg && _kfDlg !== dlg){ _kfDlg.style.overflow = ""; _kfDlg = null; }
  if (dlg){ _kfDlg = dlg; dlg.style.overflow = "visible"; }
  _kfInput = input;

  // fill items first so we can measure the box height for flip-up placement
  _kfBox.style.width = Math.max(input.getBoundingClientRect().width, 240) + "px";
  _kfBox.innerHTML = "";
  _kfSel = -1;
  for (const m of matches){
    const d = document.createElement("div");
    d.className = "kf-item";
    d.textContent = m;
    if (_kfRecent().includes(m)){ d.title = "Recently used"; d.style.fontWeight = "600"; }
    d.addEventListener("mousedown", e => { e.preventDefault(); _kfPick(input, lib + m); });
    d.addEventListener("mouseenter", () => _kfPreview(d));
    _kfBox.appendChild(d);
  }
  if (jlcQ) _kfJlc(input, jlcQ);

  // place below the field, or flip above when there isn't room in the viewport
  const ir = input.getBoundingClientRect();
  const bh = _kfBox.offsetHeight;
  const flipUp = (ir.bottom + bh + 6 > window.innerHeight) && (ir.top - bh - 6 > 0);
  const topVp = flipUp ? (ir.top - bh - 2) : (ir.bottom + 2);
  if (dlg){
    const hr = dlg.getBoundingClientRect();
    _kfBox.style.position = "absolute";
    _kfBox.style.left = (ir.left - hr.left) + "px";
    _kfBox.style.top  = (topVp - hr.top) + "px";
  } else {
    _kfBox.style.position = "fixed";
    _kfBox.style.left = ir.left + "px";
    _kfBox.style.top  = topVp + "px";
  }
}

/* keyboard: ↓/↑ move through the list, Enter (or Tab) picks the highlighted footprint,
   Esc closes. Picked names are remembered (most recent first) and offered again. */
let _kfSel = -1;
const KF_RECENT_KEY = "pcbreveng.kicadRecent";
function _kfRecent(){ try { return JSON.parse(localStorage.getItem(KF_RECENT_KEY) || "[]"); } catch(e){ return []; } }
function _kfRemember(name){
  const bare = name.slice(name.lastIndexOf(":") + 1);
  const r = [bare, ..._kfRecent().filter(x => x !== bare)].slice(0, 12);
  try { localStorage.setItem(KF_RECENT_KEY, JSON.stringify(r)); } catch(e){}
}
function _kfPick(input, value){
  _kfHide();
  input.value = value;
  _kfRemember(value);
  _kfPicking = true;
  try {
    input.dispatchEvent(new Event("input", { bubbles:true }));
    input.dispatchEvent(new Event("change", { bubbles:true }));
  } finally { _kfPicking = false; }
  _kfHide();
}
let _kfPicking = false;
function _kfMove(d){
  if (!_kfBox) return;
  const items = _kfBox.querySelectorAll(".kf-item");
  if (!items.length) return;
  _kfSel = (_kfSel + d + items.length) % items.length;
  items.forEach((el, i) => el.classList.toggle("sel", i === _kfSel));
  items[_kfSel].scrollIntoView({ block: "nearest" });
  _kfPreview(items[_kfSel]);
}

/* preview card beside the list: KiCad's own 2D footprint drawing + a 3D render of the part,
   rendered on the Studio (tools/fp-preview-server.py) and cached */
let _kfCard = null, _kfPrevT = 0, _kfPrevName = "";
function _kfPreviewHide(){ clearTimeout(_kfPrevT); _kfPrevName = ""; if (_kfCard){ _kfCard.remove(); _kfCard = null; } }
function _kfPreview(item){
  if (!item || !_kfBox) return;
  const lcsc = item.dataset && item.dataset.lcsc;
  const name = lcsc ? "JLC " + lcsc : item.textContent;
  if (name === _kfPrevName && _kfCard) return;
  _kfPrevName = name;
  clearTimeout(_kfPrevT);
  _kfPrevT = setTimeout(() => {
    if (!_kfBox || _kfPrevName !== name) return;
    if (!_kfCard){
      _kfCard = document.createElement("div");
      _kfCard.id = "kf-preview";
      _kfCard.innerHTML = '<div class="kfp-name"></div><div class="kfp-row"><figure class="kfp-phfig"><img class="kfp-ph" alt=""><figcaption>Photo (JLCPCB)</figcaption></figure>' +
        '<figure><img class="kfp-2d" alt=""><figcaption>Footprint</figcaption></figure>' +
        '<figure><img class="kfp-3d" alt=""><figcaption class="kfp-3dcap">3D</figcaption></figure></div>';
    }
    _kfCard.style.width = lcsc ? "700px" : "";
    _kfCard.querySelector(".kfp-phfig").style.display = lcsc ? "" : "none";
    if (_kfCard.parentNode !== _kfBox.parentNode) _kfBox.parentNode.appendChild(_kfCard);
    _kfCard.querySelector(".kfp-name").textContent = lcsc ? item.textContent.replace(/^[⬇✓⏳✗]\s*/, "") + "  — converted from EasyEDA (first look takes a few seconds)" : name;
    const cap = _kfCard.querySelector(".kfp-3dcap");
    for (const [cls, kind] of lcsc ? [["kfp-ph", "photo"], ["kfp-2d", "svg"], ["kfp-3d", "3d"]] : [["kfp-2d", "svg"], ["kfp-3d", "3d"]]){
      const img = _kfCard.querySelector("." + cls);
      img.removeAttribute("src"); img.classList.add("loading");
      const url = lcsc ? "/api/parts/preview/" + kind + "?lcsc=" + encodeURIComponent(lcsc)
                       : "/api/fp-preview/" + kind + "?name=" + encodeURIComponent(name);
      fetch(url).then(r => {
        if (!r.ok) throw new Error(r.status === 503 ? "preview service off" : "no preview");
        if (kind === "3d"){
          const m = r.headers.get("X-Model");
          cap.textContent = m === "ok" ? "3D" : lcsc ? "3D (EasyEDA has no 3D model for it)" : m === "missing" ? "3D (no body model in KiCad library)" : "3D (footprint has no model)";
        }
        return r.blob();
      }).then(b => {
        if (_kfPrevName !== name || !_kfCard) return;
        img.src = URL.createObjectURL(b); img.classList.remove("loading");
      }).catch(e => { if (_kfPrevName === name){ img.classList.remove("loading"); img.alt = e.message; if (kind === "3d") cap.textContent = e.message; } });
    }
    // place to the right of the list (left if no room), aligned with its top
    const br = _kfBox.getBoundingClientRect(), cw = lcsc ? 700 : 470;
    const left = br.right + cw + 8 < window.innerWidth ? br.right + 6 : Math.max(4, br.left - cw - 6);
    const top = Math.max(4, Math.min(br.top, window.innerHeight - 290));
    const host = _kfCard.parentNode, hr = host.tagName === "DIALOG" ? host.getBoundingClientRect() : { left: 0, top: 0 };
    _kfCard.style.position = host.tagName === "DIALOG" ? "absolute" : "fixed";
    _kfCard.style.left = (left - hr.left) + "px"; _kfCard.style.top = (top - hr.top) + "px";
  }, 140);
}

/* ---------- JLCPCB / LCSC parts: search the JLC catalogue, import a part (symbol, footprint,
   3D model via easyeda2kicad) into the GLOBAL library on the Studio; it is then a normal KiCad
   footprint "easyeda:<name>" for previews, 3D and the KiCad project export ---------- */
let _kfJlcT = 0, _kfJlcQ = "";
const _kfJlcCache = new Map();
function _kfJlcRows(input, q, res){
  if (!_kfBox || _kfInput !== input || _kfJlcQ !== q) return;
  _kfBox.querySelectorAll(".kf-jlc,.kf-jlch").forEach(e => e.remove());
  const h = document.createElement("div");
  h.className = "kf-jlch"; h.style.cssText = "padding:4px 9px;color:#8fb3d9;border-top:1px solid #3c4856;font-size:11px";
  h.textContent = res === null ? "JLCPCB / LCSC: searching “" + q + "”…" : res.error ? "JLCPCB / LCSC: " + res.error
    : "JLCPCB / LCSC parts (" + res.total + ") — pick one to download its footprint + 3D model into the library";
  if (res && res.error){ h.style.cursor = "pointer"; h.addEventListener("mousedown", e => { e.preventDefault(); _kfJlcCache.delete(q); _kfJlc(input, q); }); }
  _kfBox.appendChild(h);
  for (const x of (res && res.parts) || []){
    const d = document.createElement("div");
    d.className = "kf-item kf-jlc"; d.dataset.lcsc = x.lcsc;
    d.style.whiteSpace = "normal";
    d.innerHTML = (x.imported ? "✓ " : "⬇ ") + "<b>" + escHtml(x.lcsc) + "</b> " + escHtml(x.mpn) +
      ' <span style="color:#8a96a6">· ' + escHtml(x.brand) + " · " + escHtml(x.package) + " · stock " + x.stock +
      (x.type === "base" ? " · basic" : "") + "</span>";
    d.title = x.desc + (x.datasheet ? "\n" + x.datasheet : "");
    d.addEventListener("mousedown", e => { e.preventDefault(); _kfJlcPick(input, x.lcsc, d); });
    d.addEventListener("mouseenter", () => _kfPreview(d));
    _kfBox.appendChild(d);
  }
}
function _kfJlc(input, q){
  _kfJlcQ = q; clearTimeout(_kfJlcT);
  if (_kfJlcCache.has(q)) return _kfJlcRows(input, q, _kfJlcCache.get(q));
  _kfJlcRows(input, q, null);
  // a dropped connection (Studio service restarting, Wi-Fi blip) is retried twice before
  // it is reported; clicking the header row searches again
  const get = (n) => fetch("/api/parts/search?q=" + encodeURIComponent(q), { cache: "no-store" })
    .then(r => r.json().catch(() => ({ error: "HTTP " + r.status })).then(j => r.ok ? j : { error: j.error || j.detail || ("HTTP " + r.status) }))
    .catch(e => n > 0 ? new Promise(ok => setTimeout(ok, 1200)).then(() => get(n - 1))
                      : { error: "could not reach the parts service (" + e.message + ") — click here to retry" });
  _kfJlcT = setTimeout(() => get(2).then(res => {
    if (!res.error){
      // closest match first, then most stock (popular, cheap, actually available parts
      // instead of old zero-stock placeholders)
      const nz = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
      const nq = nz(q), toks = q.toLowerCase().split(/[\s,;/]+/).map(nz).filter(Boolean);
      const tier = x => {
        const m = nz(x.mpn), all = nz(x.mpn + " " + x.package + " " + x.desc + " " + x.brand);
        if (m === nq || nz(x.lcsc) === nq) return 0;
        if (m.startsWith(nq)) return 1;
        if (m.includes(nq)) return 2;
        const hit = toks.filter(t => all.includes(t)).length;
        return hit === toks.length ? 3 : 4 + (toks.length - hit);   // words found anywhere in the part's text
      };
      // out-of-stock parts (often old "JLCPCB Assembly" placeholders) rank two match levels lower
      res.parts = res.parts.map(x => [x, tier(x) + (x.stock > 0 ? 0 : 2)]).sort((a, b) => a[1] - b[1] || (b[0].stock || 0) - (a[0].stock || 0)).map(a => a[0]);
      _kfJlcCache.set(q, res);
    }
    _kfJlcRows(input, q, res);
  }), 450);
}
async function _kfJlcPick(input, lcsc, row){
  if (row) row.textContent = "⏳ downloading " + lcsc + " from JLCPCB / EasyEDA…";
  try {
    let r = null;
    for (let n = 0; n < 3 && !r; n++){
      try { r = await fetch("/api/parts/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lcsc }) }); }
      catch(e){ if (n === 2) throw new Error("could not reach the parts service (" + e.message + ")"); await new Promise(ok => setTimeout(ok, 1500)); }
    }
    const j = await r.json().catch(() => ({ error: "HTTP " + r.status }));
    if (!r.ok) throw new Error(j.error || j.detail || ("HTTP " + r.status));
    const bare = j.footprint.slice(j.footprint.indexOf(":") + 1);
    if (!KicadFootprints.includes(bare)) KicadFootprints.push(bare);
    _kfJlcCache.clear();
    // the part number travels with the component (BOM, JLC assembly)
    const c = input.id === "i-kicad" && UI.sel && UI.sel.comp;
    if (c){ c.lcsc = lcsc; if (!c.part && j.mpn) c.part = j.mpn; }
    _kfPick(input, j.footprint);
    UI.toast && UI.toast("Imported " + lcsc + " " + (j.mpn || "") + " → " + j.footprint + (j.model ? " (with 3D model)" : " (no 3D model in EasyEDA)"));
  } catch(e){
    if (row) row.textContent = "✗ " + lcsc + ": " + e.message;
    (UI.warn || UI.toast)("JLCPCB import failed: " + e.message);
  }
}
function escHtml(s){ return String(s == null ? "" : s).replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]); }
/* parts already in the global library join the footprint list (bare names resolve on the Studio) */
function _kfLoadLibrary(){
  if (location.protocol === "file:") return;
  fetch("/api/parts/library").then(r => r.ok ? r.json() : null).then(j => {
    for (const x of (j && j.parts) || []){ const bare = String(x.footprint || "").split(":").pop(); if (bare && !KicadFootprints.includes(bare)) KicadFootprints.push(bare); }
  }).catch(() => {});
}

/* called once at startup (replaces the old no-op UI.wireFpSearch) */
UI.wireFpSearch = () => {
  loadKicadFootprints();
  setTimeout(_kfLoadLibrary, 1500);
  document.addEventListener("input", e => { if (!_kfPicking && _kfIsTarget(e.target)) _kfShow(e.target); }, true);
  document.addEventListener("focusin", e => { if (_kfIsTarget(e.target)) _kfShow(e.target); });
  // window + capture: runs before the app's own hotkeys (arrow nudge, tour, Enter commit)
  window.addEventListener("keydown", e => {
    if (!_kfIsTarget(e.target)) { if (e.key === "Escape" && _kfBox) _kfHide(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp"){
      if (!_kfBox) _kfShow(e.target);
      if (_kfBox){ e.preventDefault(); e.stopImmediatePropagation(); _kfMove(e.key === "ArrowDown" ? 1 : -1); }
    } else if ((e.key === "Enter" || e.key === "Tab") && _kfBox && _kfSel >= 0){
      e.preventDefault(); e.stopImmediatePropagation();
      const item = _kfBox.querySelectorAll(".kf-item")[_kfSel];
      if (item.dataset.lcsc){ _kfJlcPick(e.target, item.dataset.lcsc, item); return; }
      const raw = e.target.value.trim(), colon = raw.lastIndexOf(":");
      _kfPick(e.target, (colon >= 0 ? raw.slice(0, colon + 1) : "") + item.textContent);
    } else if (e.key === "Enter" && e.target.value.trim()){
      _kfRemember(e.target.value.trim()); _kfHide();
    } else if (e.key === "Escape" && _kfBox){
      e.preventDefault(); e.stopPropagation(); _kfHide();
    }
  }, true);
};
