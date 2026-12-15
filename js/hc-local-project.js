/* Optional per-project autosave mirror into a user-approved local directory. */
"use strict";
const HCLocal = {
  db:null, binding:null, status:"", generation:0, busy:false,
  supported(){ return window.isSecureContext && typeof window.showDirectoryPicker === "function"; },
  room(){ return typeof HCLive !== "undefined" ? (HCLive.room || null) : null; },
  missing(){ return allOf("layers").some(l => !l.url && !l.dataURL); },
  openDB(){
    return HCLocal.db ||= new Promise((resolve,reject) => {
      const r = indexedDB.open("pcbreveng-local-folders", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("projects");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).catch(e => { HCLocal.db = null; throw e; });
  },
  async record(id, value){
    const db = await HCLocal.openDB();
    return new Promise((resolve,reject) => {
      const tx = db.transaction("projects", value === undefined ? "readonly" : "readwrite");
      const s = tx.objectStore("projects");
      const r = value === undefined ? s.get(id) : value === null ? s.delete(id) : s.put(value,id);
      tx.oncomplete = () => resolve(r.result);
      tx.onabort = tx.onerror = () => reject(tx.error || r.error);
    });
  },
  render(){
    const pick = document.getElementById("hc-local-pick");
    if (!pick) return;
    const b = HCLocal.binding;
    pick.disabled = HCLocal.busy || !HCLocal.supported();
    document.getElementById("hc-local-forget").hidden = !b;
    document.getElementById("hc-local-forget").disabled = HCLocal.busy;
    const retry = document.getElementById("hc-local-resume");
    retry.hidden = !b || (HCLocal.status !== "Permission needed" && !HCLocal.status.startsWith("Folder save failed"));
    retry.disabled = HCLocal.busy;
    retry.textContent = HCLocal.status === "Permission needed" ? "Allow folder access" : "Retry folder save";
    const st = document.getElementById("hc-local-status");
    st.textContent = !HCLocal.supported() ? "Folder autosave needs Chrome or Edge over HTTPS." :
      b ? `${b.dir.name}/${b.file} · ${HCLocal.status}` : HCLocal.status;
    st.title = st.textContent;
  },
  async activate(id){
    const n = ++HCLocal.generation;
    HCLocal.binding = null; HCLocal.status = ""; HCLocal.render();
    if (!id || !HCLocal.supported()) return;
    try {
      const b = await HCLocal.record(id);
      const allowed = b && await b.dir.queryPermission({mode:"readwrite"}) === "granted";
      if (n !== HCLocal.generation) return;
      HCLocal.binding = b || null;
      if (b) HCLocal.status = allowed ? "Ready to autosave" : "Permission needed";
    } catch(e){ if (n === HCLocal.generation) HCLocal.status = "Could not restore folder link"; }
    HCLocal.render();
  },
  async pick(){
    if (!HCLocal.supported() || HCLocal.busy) return;
    if (typeof mpAutosaveBlocked === "function" && mpAutosaveBlocked()) return UI.toast("The host has disabled saving for guests");
    if (HCLocal.missing()) return UI.toast("Wait for the photos before linking a folder");
    let id = Projects.activeId;
    HCLocal.busy = true; HCLocal.render();
    try {
      // The picker must be called directly from a user gesture, before other awaits.
      const dir = await window.showDirectoryPicker({mode:"readwrite", id:"pcbreveng-projects"});
      if (id !== Projects.activeId) throw new Error("The active project changed. Try again.");
      if (!id){
        await Projects.saveAsNew();
        id = Projects.activeId;
        if (!id) return;
      }
      const meta = await projReadMeta(id);
      if (!meta || id !== Projects.activeId) throw new Error("Could not identify the current project");
      const name = meta.name.replace(/[^a-zA-Z0-9._ -]/g,"_").replace(/^[. ]+|[. ]+$/g, "").slice(0,75) || "Board";
      // A fresh suffix prevents overwriting an existing local project at link time.
      const b = {id, dir, room:HCLocal.room(), file:`${name}-${projNewId("local-")}.pcbrev.json`};
      await HCLocal.record(id, b);
      if (Projects.activeId !== id) return;
      ++HCLocal.generation;
      HCLocal.binding = b;
      HCLocal.status = "Ready to autosave";
      markDirty();
      await HCLocal.write(id, serializeProject());
    } catch(e){ if (e.name !== "AbortError") UI.toast("Local folder: " + e.message); }
    finally { HCLocal.busy = false; HCLocal.render(); }
  },
  async resume(){
    const b = HCLocal.binding;
    if (!b || HCLocal.busy) return;
    HCLocal.busy = true; HCLocal.render();
    try {
      if (await b.dir.requestPermission({mode:"readwrite"}) === "granted" && HCLocal.binding === b){
        HCLocal.status = "Ready to autosave";
        if (!allOf("layers").some(l => l._awaitingPixels)) await HCLocal.write(b.id, serializeProject());
      }
    } catch(e){ UI.toast("Could not restore folder access: " + e.message); }
    finally { HCLocal.busy = false; HCLocal.render(); }
  },
  async forget(){
    const b = HCLocal.binding;
    if (!b || HCLocal.busy) return;
    HCLocal.busy = true; HCLocal.render();
    try { await HCLocal.record(b.id, null); if (HCLocal.binding === b) await HCLocal.activate(null); }
    catch(e){ UI.toast("Could not unlink folder: " + e.message); }
    finally { HCLocal.busy = false; HCLocal.render(); }
  },
  async write(id, json){
    const b = HCLocal.binding;
    if (!b || id !== b.id || Projects.activeId !== id || (typeof mpAutosaveBlocked === "function" && mpAutosaveBlocked())) return;
    if (HCLocal.missing() || (HCLocal.room() && HCLocal.room() !== b.room)){
      HCLocal.status = HCLocal.missing() ? "Waiting for photos · previous file kept" : "Different live room · previous file kept";
      HCLocal.render(); return;
    }
    // Serialize writes per browser and fail safely if another tab is writing.
    // Never send this folder handle or its path to the server or other room members.
    const prior = HCLocal.inflight || Promise.resolve();
    const run = prior.catch(() => {}).then(async () => {
      if (b !== HCLocal.binding || Projects.activeId !== id) return;
      let w;
      try {
        if (await b.dir.queryPermission({mode:"readwrite"}) !== "granted"){
          HCLocal.status = "Permission needed"; return;
        }
        const f = await b.dir.getFileHandle(b.file, {create:true});
        w = await f.createWritable({mode:"exclusive"});
        if (b !== HCLocal.binding || Projects.activeId !== id){ await w.abort(); return; }
        await w.write(json);
        await w.close();
        HCLocal.status = "Saved to folder";
      } catch(e){
        if (w) try { await w.abort(); } catch(_){}
        HCLocal.status = e.name === "NotAllowedError" ? "Permission needed" : "Folder save failed · browser autosave kept";
      } finally { if (b === HCLocal.binding) HCLocal.render(); }
    });
    HCLocal.inflight = run;
    try { await run; } finally { if (HCLocal.inflight === run) HCLocal.inflight = null; }
  },
  install(){
    document.getElementById("hc-local-pick")?.addEventListener("click", HCLocal.pick);
    document.getElementById("hc-local-resume")?.addEventListener("click", HCLocal.resume);
    document.getElementById("hc-local-forget")?.addEventListener("click", HCLocal.forget);
    HCLocal.activate(Projects.activeId);
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", HCLocal.install);
else HCLocal.install();
