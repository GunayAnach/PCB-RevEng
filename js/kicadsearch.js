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
    "#kf-dropdown .kf-item:hover,#kf-dropdown .kf-item.sel{background:#2a3340;color:#fff}";
  document.head.appendChild(st);
}

function _kfHide(){
  // restore the host dialog's clipping we temporarily disabled
  if (_kfDlg){ _kfDlg.style.overflow = ""; _kfDlg = null; }
  if (_kfBox){ _kfBox.remove(); _kfBox = null; }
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
  if (!matches.length){ _kfHide(); return; }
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
    _kfBox.appendChild(d);
  }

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
}

/* called once at startup (replaces the old no-op UI.wireFpSearch) */
UI.wireFpSearch = () => {
  loadKicadFootprints();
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
      const raw = e.target.value.trim(), colon = raw.lastIndexOf(":");
      _kfPick(e.target, (colon >= 0 ? raw.slice(0, colon + 1) : "") + item.textContent);
    } else if (e.key === "Enter" && e.target.value.trim()){
      _kfRemember(e.target.value.trim()); _kfHide();
    } else if (e.key === "Escape" && _kfBox){
      e.preventDefault(); e.stopPropagation(); _kfHide();
    }
  }, true);
};
