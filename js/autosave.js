/* ===== autosave.js — OPFS autosave (survives reloads), sample-project loader =====
   The session is saved as real files in the Origin Private File System
   (autosave/*.json — same storage the Projects tab uses), which is sturdier than
   IndexedDB against "clear cookies and site data" style cleanups. Browsers without
   OPFS fall back to the old IndexedDB key/value store, and an existing IndexedDB
   autosave is migrated into OPFS once on startup. */
"use strict";

const Autosave = { db:null, ready:false, dirty:false, restoring:false, interval:2500, _timer:null };

/* autosave interval (ms) between a change and the save; 0 = off. Persisted. */
function readAutosaveInterval(){
  try { const v = localStorage.getItem("pcbreveng.autosaveInterval");
        if (v != null) return Math.max(0, parseInt(v,10) || 0); } catch(e){}
  return 2500;
}
function scheduleAutosave(){
  clearTimeout(Autosave._timer);
  if (Autosave.interval > 0) Autosave._timer = setTimeout(autosaveTick, Autosave.interval);
}
function setAutosaveInterval(ms){
  Autosave.interval = Math.max(0, ms | 0);
  try { localStorage.setItem("pcbreveng.autosaveInterval", String(Autosave.interval)); } catch(e){}
  scheduleAutosave();
  updateSaveStatus();
}

/* one autosave check. Re-arms itself, then saves only when there is a pending change
   and nothing is being dragged (don't save mid-move of a part/anchor/via/note — wait
   for the drop, so the timeline/undo isn't peppered with in-progress states). */
function autosaveTick(){
  scheduleAutosave(); // arm the next tick regardless of what happens below
  if (!Autosave.dirty || Autosave.restoring || !Autosave.ready || Autosave.saving) return;
  // a multiplayer guest without save/export rights doesn't persist the session board
  if (typeof mpAutosaveBlocked === "function" && mpAutosaveBlocked()) return;
  if (typeof Tools !== "undefined" && Tools.drag) return; // interaction in progress
  if (allOf("layers").some(l => l._awaitingPixels)){ updateSaveStatus(); return; }
  Autosave.dirty = false;
  Autosave.saving = true;
  updateSaveStatus(true);
  // rIC with a timeout: a throttled/background tab may never go "idle", which would
  // leave saving=true forever and block every later autosave
  const idle = window.requestIdleCallback
    ? ((fn)=>window.requestIdleCallback(fn, { timeout: 2000 }))
    : ((fn)=>setTimeout(()=>fn({timeRemaining:()=>5}),0));
  Autosave.pendingWrite = new Promise(resolve => idle(async () => {
    // A remote crop can arrive between queueing this write and entering idle.
    if (allOf("layers").some(l => l._awaitingPixels)){
      Autosave.dirty = true; Autosave.saving = false; updateSaveStatus(); resolve(false); return;
    }
    try {
      const full = serializeProject();
      const projectId = typeof Projects !== "undefined" ? Projects.activeId : null;
      const savedAt = Date.now();
      // Publish one checkpoint: interrupted saves must not pair a new crop's
      // transform with the previous bitmap. OPFS publishes on close; IDB is transactional.
      const undo = JSON.stringify({ stack: Undo.stack, redo: Undo.redo });
      await storePut("autosave_bundle", `{"project":${full},"undo":${undo},"savedAt":${savedAt},"projectId":${JSON.stringify(projectId)},"activeLayerId":${JSON.stringify(UI.activeLayerId ?? null)}}`);
      Autosave.lastSaved = savedAt;
      Autosave.error = false;
      // mirror the board into its OPFS project: the ACTIVE project when one is open (so
      // it stays current without a manual 💾 Save), else the special Autosave slot
      if (typeof projAutosaveMirror === "function"){
        try { if (Projects.activeId === projectId) await projAutosaveMirror(full); } catch(e){}
      }
      if (typeof HCLocal !== "undefined") await HCLocal.write(projectId, full);
    } catch (e){
      // quota / write error — the change is NOT saved, so keep it pending for the next tick
      // (we optimistically cleared dirty above; put it back so we don't report a false save)
      Autosave.dirty = true;
      Autosave.error = true;
    }
    Autosave.saving = false;
    updateSaveStatus();
    resolve(!Autosave.error);
  }));
  return Autosave.pendingWrite;
}

/* ---------- storage backend: OPFS files, IndexedDB fallback ---------- */
/* mutable: feature detection alone lies — Chrome on file:// pages EXPOSES
   navigator.storage.getDirectory but every call throws ("files unsafe for
   access"). autosaveInit probes it once and flips this off when it's dead. */
let AS_OPFS = !!(navigator.storage && navigator.storage.getDirectory);
const AS_KEYS = ["autosave", "autosave_undo", "autosave_imgs", "autosave_meta", "autosave_bundle"];

async function asDir(){
  if (Autosave._dir) return Autosave._dir;
  const root = await navigator.storage.getDirectory();
  Autosave._dir = await root.getDirectoryHandle("autosave", { create:true });
  return Autosave._dir;
}
async function storePut(key, val){
  if (!AS_OPFS) return idbPut(key, val);
  const dir = await asDir();
  const fh = await dir.getFileHandle(key + ".json", { create:true });
  const w = await fh.createWritable();
  await w.write(val);
  await w.close();
}
async function storeGet(key){
  if (!AS_OPFS) return idbGet(key);
  try {
    const dir = await asDir();
    const fh = await dir.getFileHandle(key + ".json");
    return await (await fh.getFile()).text();
  } catch(e){ return undefined; }
}
async function storeDel(key){
  if (!AS_OPFS) return idbDel(key);
  try { const dir = await asDir(); await dir.removeEntry(key + ".json"); } catch(e){}
}

/* one-time move of a pre-OPFS IndexedDB autosave into OPFS files. Runs only when
   OPFS has no session yet; the IndexedDB copy is deleted after a successful move
   (image blobs are megabytes — no point storing the session twice). */
async function migrateIdbAutosave(){
  try {
    const existing = await storeGet("autosave");
    if (existing != null) return;                     // OPFS session already present
    Autosave.db = await idbOpen();                    // temporary handle for the move
    const light = await idbGet("autosave");
    if (light != null){
      for (const k of AS_KEYS){
        const v = await idbGet(k);
        if (v != null) await storePut(k, v);
      }
      for (const k of AS_KEYS) await idbDel(k);
    }
  } catch(e){                                         // no old data / idb blocked — fine
  } finally {
    try { if (Autosave.db) Autosave.db.close(); } catch(e){}
    Autosave.db = null;
  }
}

function idbOpen(){
  return new Promise((res, rej) => {
    const rq = indexedDB.open("pcbreveng", 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
function idbPut(key, val){
  return new Promise((res, rej) => {
    const tx = Autosave.db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(val, key);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
function idbGet(key){
  return new Promise((res, rej) => {
    const tx = Autosave.db.transaction("kv", "readonly");
    const rq = tx.objectStore("kv").get(key);
    rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error);
  });
}
function idbDel(key){
  return new Promise((res) => {
    const tx = Autosave.db.transaction("kv", "readwrite");
    tx.objectStore("kv").delete(key);
    tx.oncomplete = res; tx.onerror = res;
  });
}

function markDirty(){ Autosave.dirty = true; }

/* obtain the sample project JSON. Works both over http (fetch) and as a local
   file:// page (where fetch is CORS-blocked) by pulling in sampleproject.js,
   a plain <script> that assigns window.SAMPLE_PROJECT_JSON. */
function ensureSampleData(){
  return new Promise((resolve) => {
    if (typeof window.SAMPLE_PROJECT_JSON === "string"){ resolve(window.SAMPLE_PROJECT_JSON); return; }
    const viaScript = () => {
      const s = document.createElement("script");
      s.src = "sampleproject.js?v=25";
      s.onload = () => resolve(typeof window.SAMPLE_PROJECT_JSON === "string" ? window.SAMPLE_PROJECT_JSON : null);
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    };
    // on file:// fetch is CORS-blocked and only spams the console — go straight to the script
    if (location.protocol === "file:"){ viaScript(); return; }
    fetch("sampleproject.pcbrev.json?v=25")
      .then(r => r.ok ? r.text() : Promise.reject(new Error("fetch " + r.status)))
      .then(resolve)
      .catch(viaScript);
  });
}

/* load the bundled sample project (used by the welcome dialog) */
function loadDefaultProject(overlay, ltext){
  overlay = overlay || document.getElementById("loading-overlay");
  ltext = ltext || document.getElementById("loading-text");
  return new Promise((resolve) => {
    if (overlay) overlay.classList.add("show");
    if (ltext) ltext.textContent = "Loading sample project…";
    ensureSampleData().then((text) => {
      if (!text){ if (overlay) overlay.classList.remove("show"); UI.toast("Could not load the sample project file"); resolve(); return; }
      Autosave.restoring = true; // hold off autosave until the project is fully built
      loadProject(text, () => {
        Autosave.restoring = false;
        if (typeof projSetActive === "function") projSetActive(null);   // the example is not a saved project
        UI.activeLayerId = State.layers[0]?.id ?? null;
        UI.rebuildSideSelect(); syncSettings();
        UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
        if (State.layers.length || State.components.length) zoomToFit();
        if (overlay) overlay.classList.remove("show");
        // adopt the sample (including its images) into the autosave slot, so a
        // page refresh restores the board with its photos intact
        markImagesDirty();
        UI.toast("Loaded sample project — use “New” to start your own");
        resolve();
      });
    });
  });
}
/* A pixel edit and its transform belong to the same checkpoint. */
function markImagesDirty(){ markDirty(); }

function relTime(ts){
  if (!ts) return "never";
  const s = Math.round((Date.now()-ts)/1000);
  if (s < 5) return "just now";
  if (s < 60) return s + "s ago";
  const m = Math.round(s/60);
  if (m < 60) return m + "m ago";
  const h = Math.round(m/60);
  if (h < 24) return h + "h ago";
  return new Date(ts).toLocaleString();
}
function updateSaveStatus(saving){
  const el = document.getElementById("save-status");
  if (!el) return;
  el.classList.toggle("saving", !!saving);
  if (saving){ el.textContent = "saving…"; return; }
  if (allOf("layers").some(l => l._awaitingPixels)){
    el.textContent = "waiting for photos · previous autosave kept"; return;
  }
  if (Autosave.error){ el.textContent = "autosave failed · retrying"; return; }
  if (Autosave.interval === 0){
    el.textContent = Autosave.lastSaved ? ("autosave off · saved " + relTime(Autosave.lastSaved)) : "autosave off";
    return;
  }
  el.textContent = Autosave.lastSaved ? ("saved " + relTime(Autosave.lastSaved)) : "not saved yet";
}

/* first launch with an empty cache: ask the user to start fresh or load the sample */
function showWelcome(overlay, ltext){
  if (new URLSearchParams(location.search).get('view')==='donor') return;
  const dlg = document.getElementById("welcome-dialog");
  if (!dlg){ return; }
  const newBtn = document.getElementById("welcome-new");
  const sampleBtn = document.getElementById("welcome-sample");
  if (newBtn) newBtn.onclick = () => { dlg.close(); /* keep the empty project */ };
  if (sampleBtn) sampleBtn.onclick = () => { dlg.close(); loadDefaultProject(overlay, ltext); };
  dlg.showModal();
}

async function autosaveInit(){
  const overlay = document.getElementById("loading-overlay");
  const ltext = document.getElementById("loading-text");
  if (AS_OPFS){
    // probe OPFS for real: Chrome on file:// advertises it but every call throws
    try { await asDir(); }
    catch(e){ AS_OPFS = false; Autosave._dir = null; }
    if (typeof Projects !== "undefined") Projects.supported = AS_OPFS;
  }
  if (AS_OPFS){
    await migrateIdbAutosave();   // adopt a pre-OPFS IndexedDB session once
    Autosave.ready = true;
  } else {
    try { Autosave.db = await idbOpen(); Autosave.ready = true; }
    catch (e){ updateSaveStatus(); return; }
  }
  // restore a previous session (merge light project + stored images + undo timeline)
  try {
    const light = (await storeGet("autosave_bundle")) || await storeGet("autosave");
    if (light){
      if (overlay) overlay.classList.add("show");
      const saved = JSON.parse(light);
      const bundled = saved.project?.app === "pcb-reveng";
      const oldJSON = async (key) => { try { return JSON.parse(await storeGet(key)); } catch(e){ return null; } };
      const meta = bundled ? saved : await oldJSON("autosave_meta");
      if (meta) Autosave.lastSaved = meta.savedAt;
      if (ltext && Autosave.lastSaved) ltext.textContent = "Wait, loading saved session… (saved " + relTime(Autosave.lastSaved) + ")";
      const imgs = bundled ? null : await oldJSON("autosave_imgs");
      const undoData = bundled ? saved.undo : await oldJSON("autosave_undo");
      const proj = bundled ? saved.project : saved;
      if (bundled) proj.activeLayerId = saved.activeLayerId;
      if (Array.isArray(imgs)){
        const map = new Map(imgs.map(i => [i.id, i.dataURL]));
        for (const l of (proj.layers || [])) l.dataURL = map.get(l.id) || l.dataURL || "";
        for (const b of (proj.boards || []))
          for (const l of (b.layers || [])) l.dataURL = map.get(l.id) || l.dataURL || "";
      }
      Autosave.restoring = true;
      loadProject(JSON.stringify(proj), () => {
        if (bundled && "projectId" in saved && typeof projSetActive === "function") projSetActive(saved.projectId);
        // restore the undo/redo timeline (loadProject clears it)
        if (undoData){
          try {
            const u = undoData;
            if (Array.isArray(u.stack)) Undo.stack = u.stack;
            if (Array.isArray(u.redo)) Undo.redo = u.redo;
            // the restored snapshots reference last session's image-vault ids; keep this
            // session's allocator above them so an undo can't swap in another layer's
            // bitmap (see reserveImgIds in state.js)
            if (typeof reserveImgIds === "function") reserveImgIds(Undo.stack.concat(Undo.redo));
          } catch(e){}
        }
        Autosave.restoring = false;
        UI.resolveActiveLayer(proj.activeLayerId);   // restore the last-active layer, not always layer 1
        UI.rebuildSideSelect(); syncSettings();
        UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
        if (State.layers.length || State.components.length) zoomToFit();
        if (overlay) overlay.classList.remove("show");
        updateSaveStatus();
        if (State.components.length || State.layers.length || State.traces.length)
          UI.toast("Session restored (saved " + relTime(Autosave.lastSaved) + ") — use “New” to start fresh");
      });
    } else {
      // no saved session → let the user choose: empty project or the bundled sample
      updateSaveStatus();
      showWelcome(overlay, ltext);
    }
  } catch (e){ if (overlay) overlay.classList.remove("show"); updateSaveStatus(); }
  // periodic save while dirty (self-rescheduling so the interval is user-configurable;
  // pauses during drags and honours the "off" setting — see autosaveTick / Options)
  Autosave.interval = readAutosaveInterval();
  scheduleAutosave();
  // refresh the "saved Xm ago" label periodically
  setInterval(() => { if (!Autosave.saving) updateSaveStatus(); }, 15000);
  // catch mutations centrally: every undo snapshot marks the project dirty
  const origPush = window.pushUndo;
  window.pushUndo = function(...a){ origPush(...a); markDirty(); };
}
