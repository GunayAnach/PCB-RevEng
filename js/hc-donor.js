/* ===== hc-donor.js — WorkBenchy Donor Search =====
   Board folders under Schematics/<Laptops|Macbooks>/<folder>/ are the record:
   photos/top.* + photos/bottom.*, <folder>.pcbrev.json (saved automatically), parts.json.
   · Donor tab: board list (filter, chips), New board, photos (file / phone QR), search.
   · Box tool (B): drag a box over a part on the photo → card: Ref, Marking, MPN, Package,
     Note → Enter saves, ready for the next box. Click an existing box to edit it.
   A box is a component with fpId "free" (no pads), fpParams {w,h,box:true},
   value = marking, part = note, bom = {mpn, package, source}. It can be turned into a
   real footprint later. */
"use strict";

const HCDonor = {
  cur: null,                 // editable donor project, distinct from inspection
  inspected: null, inspectSelection: null, inspectRevision: 0, inspectResumed: false,
  dirty: false, saving: false, pendingSave: null, opening: false, lastSave: 0, saveErr: null,
  boards: [], filter: "", cat: "all", state: "all",
  LAYER_MAX: 8192,

  esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c])); },
  api(path, opts){ return fetch(path, opts).then(async r => {
    if (!r.ok){ let m = r.status + ""; try { const j = await r.json(); m = j.detail || j.error || m; } catch(e){} const error=new Error(m); error.status=r.status; throw error; }
    return r; }); },
  fileUrl(board, path, max){ return "api/donor/file?board=" + encodeURIComponent(board) + "&path=" + encodeURIComponent(path) + (max ? "&max=" + max : ""); },

  /* ---------- board list ---------- */
  async loadBoards(){
    const st = document.getElementById("dn-list-status");
    try {
      const j = await (await this.api("api/donor/boards")).json();
      this.boards = j.boards; if (st) st.textContent = j.boards.length + " boards in " + j.root;
    } catch(e){ this.boards = []; if (st) st.textContent = "Could not read the Schematics folder: " + e.message; }
    this.renderList();
  },
  renderList(){
    const el = document.getElementById("dn-boards"); if (!el) return;
    const f = this.filter.toLowerCase();
    const rows = this.boards.filter(b =>
      (this.cat === "all" || b.category === this.cat) &&
      (!f || b.name.toLowerCase().includes(f)) &&
      (this.state === "all" || (this.state === "nophotos" && !(b.photos.top && b.photos.bottom)) ||
       (this.state === "noparts" && !b.parts) || (this.state === "donor" && b.donor) || (this.state === "bv" && b.boardviews.length)));
    const chip = (on, label, tip) => '<span class="dn-chip' + (on ? " on" : "") + '" title="' + this.esc(tip) + '">' + label + "</span>";
    el.innerHTML = rows.map(b => '<div class="dn-board' + ((this.inspected || this.cur)?.board === b.board ? " cur" : "") + '" data-board="' + this.esc(b.board) + '">' +
      '<div class="dn-bname">' + this.esc(b.name) + '</div><div class="dn-chips">' +
      '<span class="dn-cat">' + (b.category === "Macbooks" ? "Mac" : "Laptop") + "</span>" +
      chip(b.boardviews.length, "BV", b.boardviews.length ? "Boardview: " + b.boardviews.join(", ") : "No boardview file") +
      chip(b.pdfs, "SCH", b.pdfs ? b.pdfs + " PDF(s)" : "No PDF") +
      chip(b.photos.top && b.photos.bottom, "📷", b.photos.top && b.photos.bottom ? "Top and bottom photos" : "Photos missing: " + ["top", "bottom"].filter(s => !b.photos[s]).join(", ")) +
      chip(b.parts, b.parts + " parts", b.parts ? b.parts + " parts entered" : "No parts entered yet") +
      (b.donor ? '<span class="dn-chip donor" title="Folder name says DONOR">DONOR</span>' : "") +
      "</div></div>").join("") || '<div class="dn-empty">No boards match.</div>';
    const cnt = document.getElementById("dn-count"); if (cnt) cnt.textContent = rows.length + " / " + this.boards.length;
  },

  /* ---------- open / new ---------- */
  setInspected(board,info,ref){
    if(this.inspected?.board!==board)this.inspectSelection=null;
    this.inspected={board,info};
    try { sessionStorage.setItem('workbenchy.donor.last',board); } catch(_){}
    const currentUrl=new URL(location.href);
    if(currentUrl.searchParams.get('view')==='donor'&&currentUrl.searchParams.get('board')!==board){
      currentUrl.searchParams.set('board',board); history.replaceState(history.state,'',currentUrl.href);
    }
    const frame=document.getElementById('dn-inspector');
    if (frame && frame.dataset.board===board && ref) frame.contentWindow?.postMessage({kind:'wb-find',q:String(ref)},location.origin);
    if (frame && frame.dataset.board!==board){
      const url=new URL('board-inspect.html',location.href);
      url.searchParams.set('board',board); url.searchParams.set('embed','1'); if(ref)url.searchParams.set('ref',String(ref));
      frame.dataset.board=board; frame.src=url.href; frame.hidden=false;
      document.getElementById('dn-inspector-empty').hidden=true;
    }
    this.renderCurrent(); this.renderList();
  },
  /* ---------- open the board folder on this PC (Windows Explorer / macOS Finder) ----------
     Browsers cannot open local folders themselves, so the button calls the workbenchy-open:
     URL scheme, which a tiny per-PC handler (tools/folder-opener) turns into Explorer/Finder.
     The base path differs per PC, so it is kept in a cookie (and localStorage) of this browser. */
  FOLDER_DEF: { win: "D:\\OneDrive\\Schematics", mac: "/Volumes/AI-Models/OneDrive/Schematics" },
  folderBase(os){
    const k = "wb_folder_" + os;
    const m = document.cookie.match(new RegExp("(?:^|; )" + k + "=([^;]*)"));
    if (m) { try { return decodeURIComponent(m[1]); } catch(_){} }
    try { const v = localStorage.getItem("workbenchy." + k); if (v) return v; } catch(_){}
    return this.FOLDER_DEF[os];
  },
  setFolderBase(os, v){
    const k = "wb_folder_" + os; v = String(v || "").trim() || this.FOLDER_DEF[os];
    document.cookie = k + "=" + encodeURIComponent(v) + "; max-age=" + 3600 * 24 * 365 * 5 + "; path=/; SameSite=Lax";
    try { localStorage.setItem("workbenchy." + k, v); } catch(_){}
  },
  folderPath(board, os){
    const base = this.folderBase(os).replace(/[\\/]+$/, ""), sep = os === "win" ? "\\" : "/";
    return base + sep + board.split("/").join(sep);
  },
  thisOS(){ const u = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent; return /mac|iphone|ipad/i.test(u) ? "mac" : /win/i.test(u) ? "win" : ""; },
  folderRow(board){
    const win = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="#00a4ef" d="M2 4.5l8.2-1.1v7.9H2zM11.2 3.2L22 1.7v9.6H11.2zM2 12.3h8.2v7.9L2 19.1zM11.2 12.3H22v9.6l-10.8-1.5z"/></svg>';
    const mac = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9-1.7 0-3.3 1-4.2 2.6-1.8 3.1-.5 7.7 1.3 10.2.9 1.2 1.9 2.6 3.2 2.6 1.3-.1 1.8-.8 3.3-.8 1.6 0 2 .8 3.4.8 1.4 0 2.3-1.3 3.1-2.5 1-1.4 1.4-2.8 1.4-2.9 0 0-2.7-1-2.7-4.1zM13.9 5c.7-.9 1.2-2 1-3.2-1 .1-2.3.7-3 1.6-.7.8-1.2 2-1.1 3.1 1.2.1 2.3-.6 3.1-1.5z"/></svg>';
    const os = this.thisOS() || "win";
    const tip = "Open this board folder (Explorer on Windows, Finder on Mac):\nWindows: " + this.folderPath(board, "win") + "\nMac: " + this.folderPath(board, "mac") + "\nThe path is also copied to the clipboard.";
    return '<div class="dn-row dn-folders"><button class="tb-btn dn-folder" data-os="' + os + '" title="' + this.esc(tip) + '">' + win + mac + " Open folder</button>" +
      '<button class="tb-btn" data-folder-set title="Set where the Schematics folder is on this PC (saved in this browser only, so each PC can differ)">⚙</button></div>' +
      '<div class="dn-folder-set" hidden><label title="Schematics folder on Windows PCs using this browser">Windows <input data-base="win" value="' + this.esc(this.folderBase("win")) + '"></label>' +
      '<label title="Schematics folder on Macs using this browser">Mac <input data-base="mac" value="' + this.esc(this.folderBase("mac")) + '"></label>' +
      '<div class="dn-dim">Saved in this browser (cookie). First use on a PC needs the folder opener installed once: tools/folder-opener.</div></div>';
  },
  wireFolderRow(el, board){
    el.querySelectorAll(".dn-folder").forEach(btn => btn.addEventListener("click", () => this.openFolder(board, btn.dataset.os)));
    const set = el.querySelector(".dn-folder-set"), gear = el.querySelector("[data-folder-set]");
    if (gear) gear.addEventListener("click", () => { set.hidden = !set.hidden; });
    el.querySelectorAll("[data-base]").forEach(inp => inp.addEventListener("change", () => {
      this.setFolderBase(inp.dataset.base, inp.value);
      el.querySelectorAll(".dn-folder").forEach(btn => { btn.title = "Open this board folder (Explorer on Windows, Finder on Mac):\nWindows: " + this.folderPath(board, "win") + "\nMac: " + this.folderPath(board, "mac") + "\nThe path is also copied to the clipboard."; });
      UI.toast((inp.dataset.base === "win" ? "Windows" : "Mac") + " folder saved for this browser");
    }));
  },
  copyText(t){
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).catch(() => this.copyFallback(t));
    this.copyFallback(t); return Promise.resolve();
  },
  copyFallback(t){ const ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;left:-9999px"; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch(_){} ta.remove(); },
  openFolder(board, os){
    const path = this.folderPath(board, os);
    this.copyText(path);
    const a = document.createElement("a"); a.href = "workbenchy-open:" + encodeURIComponent(path); a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    UI.toast("Opening " + path + " · also copied to the clipboard. Nothing opened? Install the folder opener on this PC once (tools/folder-opener).");
  },
  backBtn(){
    const b = document.getElementById('dn-back'); if (!b) return;
    const brd = (this.cur || this.inspected)?.board;
    b.hidden = EditorTabs.current === 'donor' || !brd;
    if (brd) b.textContent = '◂ Donor: ' + brd.split('/')[1].slice(0, 32);
  },
  async inspect(board,ref){
    if (!/^(Laptops|Macbooks)\/[^/]+$/.test(board||'')) return;
    const revision=++this.inspectRevision;
    if (EditorTabs.current!=='donor') EditorTabs.show('donor');
    if (this.inspected?.board===board){ this.setInspected(board,this.inspected.info,ref); return; }
    try {
      const info=await(await this.api('api/donor/board?board='+encodeURIComponent(board))).json();
      if (revision===this.inspectRevision) this.setInspected(board,info,ref);
    } catch(e){ if (revision===this.inspectRevision) UI.toast('Cannot inspect board: '+e.message); }
  },
  async open(board, focusRef){
    if(this.opening)return false;
    this.opening=true;
    try {return await this.openChecked(board,focusRef);} finally {this.opening=false;}
  },
  validateProject(doc){
    const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
    if(!record(doc)||doc.app!=='pcb-reveng'||(doc.boards!=null&&!Array.isArray(doc.boards)))throw new Error('Unexpected project file format');
    const pages=doc.boards??[doc];
    for(const page of pages){
      if(!record(page))throw new Error('Invalid board record in project');
      for(const field of ['components','layers','vias','traces','notes','schWires','schLabels','hcOutline','hcPours']){
        if(page[field]!=null&&!Array.isArray(page[field]))throw new Error('Invalid '+field+' in project');
      }
      for(const field of ['components','layers'])if(page[field]?.some(x=>!record(x)))throw new Error('Invalid '+field+' entry in project');
    }
  },
  async openChecked(board,focusRef){
    if (this.cur && this.cur.board === board){
      await this.syncPhotoLayers({missingOnly:true});
      EditorTabs.show("visual");if(focusRef)this.focus(focusRef);return;
    }
    if (!await this.flush()){ UI.toast('The current donor project could not be saved. It is still open; retry before switching.');return false; }
    if (!this.cur && State.components.length + State.layers.length > 0 &&
        !confirm("Open " + board + "? The board now on screen is not a Donor board folder; save it first if you need it (Project ▸ Save).")) return;
    let info; try { info = await (await this.api("api/donor/board?board=" + encodeURIComponent(board))).json(); }
    catch(e){ UI.toast("Cannot open " + board + ": " + e.message); return; }
    let proj = null;
    try {
      proj = await (await this.api("api/donor/project?board=" + encodeURIComponent(board))).text();
      this.validateProject(JSON.parse(proj));
    } catch(e){
      if(e.status!==404||e.message!=='no project yet'){UI.toast('Cannot read donor project: '+e.message+'; the current editor was not replaced.');return false;}
    }
    if (typeof Autosave !== "undefined" && Autosave.pendingWrite) await Autosave.pendingWrite;
    if(!await this.flush()||this.dirty){ UI.toast('The current donor project has unsaved changes. Retry before switching.');return false; }
    const previous=this.cur;
    let snapshot=null;
    if(proj){
      try {snapshot={project:serializeProject(),undo:Undo.stack.slice(),redo:Undo.redo.slice()};}
      catch(e){UI.toast('Could not preserve the open editor; board switch cancelled.');return false;}
    }
    this.cur = null;                       // no folder saves while we swap the board
    this.dirty=false;
    if (proj){
      try { await new Promise((res, rej) => { try { loadProject(proj, res); } catch(e){ rej(e); } }); }
      catch(e){
        try {
          await new Promise((res,rej)=>{try {loadProject(snapshot.project,res);} catch(err){rej(err);}});
          Undo.stack.push(...snapshot.undo);Undo.redo.push(...snapshot.redo);this.cur=previous;
          UI.toast('Project could not be loaded. The previous editor was restored; no donor files were overwritten.');
        } catch(_){UI.toast('Project could not be loaded. No donor files were overwritten; reopen your previous board to recover it.');}
        this.status();return false;
      }
    } else {
      resetProject(); UI.select(null); UI.activeLayerId = null;
      if (typeof projSetActive === "function") projSetActive(null);
      UI.rebuildSideSelect && UI.rebuildSideSelect(); typeof syncSettings === "function" && syncSettings();
      UI.refreshLayerList(); UI.refreshNets(); requestRender();
    }
    this.cur = { board, info };
    this.dirty = !proj && !Object.values(info.photos || {}).some(Boolean); this.saveErr = null;
    ++this.inspectRevision; this.setInspected(board,info);
    // A photo may have failed to download when an older project was saved.
    // Retry missing folder-backed layers on open, but do not replace an
    // already-aligned layer whose source intentionally differs.
    await this.syncPhotoLayers({missingOnly: Boolean(proj)});
    this.renderCurrent(); this.renderList(); this.status();
    EditorTabs.show("visual");
    if (focusRef) setTimeout(() => this.focus(focusRef), 400);
    else UI.toast(board.split("/")[1] + (proj ? " opened from its folder" : " opened: new project in its folder") + " · Box tool: B");
  },
  async createBoard(){
    const g = id => document.getElementById(id);
    const body = { category: g("dn-new-cat").value, model: g("dn-new-model").value.trim(), boardId: g("dn-new-id").value.trim(), donor: g("dn-new-donor").checked };
    const msg = g("dn-new-msg");
    if (!body.model || !body.boardId){ msg.textContent = "Model and board id are both needed."; return; }
    try {
      const info = await (await this.api("api/donor/boards", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
      msg.textContent = "Created " + info.board;
      g("dn-new-model").value = ""; g("dn-new-id").value = ""; g("dn-new-donor").checked = false;
      await this.loadBoards();
      await this.open(info.board);
      EditorTabs.show("donor");          // stay here: next step is the photos
    } catch(e){ msg.textContent = e.message; }
  },

  /* photos/top & photos/bottom → URL layers (front / back), fixed working size */
  async syncPhotoLayers({missingOnly=false}={}){
    if (!this.cur) return;
    const current=this.cur, info = current.info, made = [];
    for (const [side, key] of [["front", "top"], ["back", "bottom"]]){
      if(this.cur!==current)return made;
      const rel = info.photos[key]; if (!rel) continue;
      const url = this.fileUrl(current.board, rel, this.LAYER_MAX);
      const old = State.layers.find(l => l.donorSide === key || l.url === url);
      if (old && old.url === url){
        old.donorSide=key;
        if((old.img?.naturalWidth??old.img?.width)>0)continue;
      } else if(old && missingOnly)continue;
      const img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
      if(this.cur!==current)return made;
      if (!img){ UI.toast("Could not load the " + key + " photo"); continue; }
      if (old){ old.img = img; old.url = url; old.pxW = img.width; old.pxH = img.height; old.tiles = null; made.push(key);continue; }
      const l = addLayerFromImage(img, key, "", url);
      l.side = side; l.donorSide = key; l.mirror = side === "back"; l.opacity = side === "front" ? 1 : 0.6;
      if (side === "back"){ const f = State.layers.find(x => x.donorSide === "top"); if (f){ l.tx = f.tx; l.ty = f.ty; l.scale = f.scale; } l.visible = !f; }
      made.push(key);
    }
    if (made.length){ UI.refreshLayerList(); zoomToFit(); requestRender(); this.dirty = true; }
    return made;
  },
  async uploadPhoto(side, file){
    if (!this.cur){ UI.toast("Open or create a board first"); return; }
    const fd = new FormData(); fd.append("board", this.cur.board); fd.append("side", side); fd.append("file", file);
    const msg = document.getElementById("dn-photo-msg"); if (msg) msg.textContent = "Uploading " + side + "…";
    try {
      await this.api("api/donor/photo", { method: "POST", body: fd });
      this.cur.info = await (await this.api("api/donor/board?board=" + encodeURIComponent(this.cur.board))).json();
      const old = State.layers.find(l => l.donorSide === side);
      if (old){ State.layers = State.layers.filter(l => l !== old); }
      await this.syncPhotoLayers();
      if (msg) msg.textContent = side + " photo saved to photos/ and loaded.";
      this.renderCurrent(); this.loadBoards();
    } catch(e){ if (msg) msg.textContent = "Upload failed: " + e.message; }
  },
  async pollPhotos(){          // phone uploads arrive while the board is open
    if (!this.cur || this.opening || EditorTabs.current !== "donor") return;
    try {
      const info = await (await this.api("api/donor/board?board=" + encodeURIComponent(this.cur.board))).json();
      const changed = ["top", "bottom"].some(k => info.photos[k] !== this.cur.info.photos[k]);
      this.cur.info = info;
      if (changed){ for (const k of ["top", "bottom"]){ const l = State.layers.find(x => x.donorSide === k); if (l && !info.photos[k]) State.layers = State.layers.filter(x => x !== l); }
        await this.syncPhotoLayers(); this.renderCurrent(); }
    } catch(e){}
  },

  /* ---------- save to the folder ---------- */
  async flush(){
    if(this.pendingSave)return this.pendingSave;
    if (!this.cur || !this.dirty) return true;
    this.saving = true; this.dirty = false;
    const board = this.cur.board;
    this.pendingSave=Promise.resolve().then(async()=>{
      try {
        const r = await (await this.api("api/donor/project?board=" + encodeURIComponent(board), { method: "PUT", headers: { "Content-Type": "application/json" }, body: serializeProject() })).json();
        this.lastSave = Date.now(); this.saveErr = null;
        const b = this.boards.find(x => x.board === board); if (b) b.parts = r.parts;
        return true;
      } catch(e){ this.saveErr = e.message; this.dirty = true; return false; }
      finally {this.saving = false; this.pendingSave=null; this.status();}
    });
    return this.pendingSave;
  },
  status(){
    const el = document.getElementById("dn-save"); if (!el) return;
    if (!this.cur){ el.hidden = true; return; }
    el.hidden = false;
    const name = this.cur.board.split("/")[1];
    el.className = "dn-save" + (this.saveErr ? " err" : "");
    el.textContent = "📁 " + name + " · " + (this.saveErr ? "NOT saved: " + this.saveErr : this.saving ? "saving…" : this.dirty ? "unsaved" : this.lastSave ? "saved to folder " + new Date(this.lastSave).toLocaleTimeString() : "folder");
    el.title = "This board saves itself into Schematics/" + this.cur.board + " (project + parts.json). Click for the Donor tab.";
  },

  /* ---------- current board panel ---------- */
  renderInspectionSelection(){
    const host=document.getElementById('dn-selection'); if(!host)return;
    const current=this.inspectSelection, heading=document.createElement('div'), info=document.createElement('p');
    heading.className='dn-sub';heading.textContent='Boardview selection'; info.className='dn-dim';
    if(!current?.ref){info.textContent='Click a component or pad in the boardview.';host.replaceChildren(heading,info);return;}
    info.textContent=[current.ref+(current.pin?'.'+current.pin:''),current.net,current.count?`${current.count} pad(s)`:null].filter(Boolean).join(' · ');
    const edit=document.createElement('button');edit.className='tb-btn';edit.textContent='Edit part in donor project ▸';
    edit.title='Update an existing donor part, or open the Box tool to locate a new part on the board photo';
    edit.onclick=async()=>{
      await this.open(current.board);
      if(this.cur?.board!==current.board)return;
      const box=this.boxes().find(c=>String(c.ref).toUpperCase()===current.ref.toUpperCase());
      EditorTabs.show('visual');setTool('box');
      if(box){ this.focus(box.ref); HCBox.openCard(box,null,window.innerWidth*.5,window.innerHeight*.35); }
      else UI.toast('No donor box for '+current.ref+' yet. Draw a box on its photo to add markings or notes.');
    };
    host.replaceChildren(heading,info,edit);
  },
  renderCurrent(){
    const el = document.getElementById("dn-current"); if (!el) return;
    if (this.inspected && this.inspected.board!==this.cur?.board){
      const {board,info}=this.inspected;
      el.innerHTML='<div class="dn-h">'+this.esc(info.name)+' <span class="dn-dim">'+this.esc(info.category)+'</span></div>'+
        this.folderRow(board)+'<div class="dn-row"><button class="tb-btn" id="dn-edit-inspected" title="Open this board’s donor project to edit photos and add or update parts">Edit donor board ▸</button></div>'+
        '<div class="dn-sub">Files and parts</div><div class="dn-dim">'+info.boardviews.length+' boardview file(s) · '+info.pdfs+' schematic PDF(s) · '+info.parts+' catalogued part(s)</div>'+
        '<div class="dn-sub">Board photos</div><div class="dn-photos">'+['top','bottom'].map(key=>info.photos[key]?'<div class="dn-ph"><img src="'+this.fileUrl(board,info.photos[key],400)+'" alt="'+key+'"></div>':'<div class="dn-noph">No '+key+' photo</div>').join('')+'</div>'+
        '<p class="dn-dim">Inspection does not overwrite your open editor project.</p><div id="dn-selection"></div>';
      el.querySelector('#dn-edit-inspected').addEventListener('click',()=>this.open(board));
      this.wireFolderRow(el,board);
      this.renderInspectionSelection();
      return;
    }
    if (!this.cur){ el.innerHTML = '<div class="dn-empty">No board open. Pick one on the left, or create a new one.</div>'; return; }
    const i = this.cur.info, ph = i.photos;
    const upUrl = location.origin + location.pathname.replace(/[^/]*$/, "") + "donor-upload.html?board=" + encodeURIComponent(this.cur.board);
    el.innerHTML =
      '<div class="dn-h">' + this.esc(i.name) + ' <span class="dn-dim">' + this.esc(i.category) + "</span></div>" +
      this.folderRow(this.cur.board) +
      '<div class="dn-row"><button class="tb-btn" id="dn-go-edit" title="Back to the photos to draw boxes (Box tool: B)">Draw parts ▸</button> ' +
      '<button class="tb-btn" id="dn-find-docs" title="Ask Hermes (room chat) to look for a schematic / boardview for this board and list what it finds before downloading">Find schematic / boardview</button>' +
      '<button class="tb-btn" id="dn-inspect" title="Open the boardview and schematic side by side without changing the board">Inspect board ▸</button></div>' +
      '<div class="dn-sub">Photos <span class="dn-dim">(board on white paper, straight down; or a 600 dpi scan)</span></div>' +
      '<div class="dn-photos">' + ["top", "bottom"].map(k =>
        '<div class="dn-ph">' + (ph[k] ? '<img src="' + this.fileUrl(this.cur.board, ph[k], 400) + '" alt="' + k + '">' : '<div class="dn-noph">no ' + k + " photo</div>") +
        '<label class="tb-btn" title="Pick or take the ' + k + ' photo (an older one is kept as ' + k + '-date.jpg)">' + (ph[k] ? "Replace " : "Add ") + k +
        '<input type="file" accept="image/*" capture="environment" hidden data-side="' + k + '"></label></div>').join("") +
      '<div class="dn-qr"><img src="api/donor/qr.svg?url=' + encodeURIComponent(upUrl) + '" alt="QR" title="Scan with the phone camera: opens an upload page for this board"><div class="dn-dim">Phone: scan to upload.<br>Photos appear here by themselves.</div></div></div>' +
      '<div id="dn-photo-msg" class="dn-dim"></div>' +
      (i.boardviews.length ? '<div class="dn-sub">Boardview</div><div class="dn-dim">' + i.boardviews.map(x => this.esc(x)).join("<br>") + "</div>" : "") +
      '<div id="dn-selection"></div><div class="dn-sub">Parts on this board</div><div id="dn-parts"></div>';
    el.querySelectorAll("input[type=file]").forEach(inp => inp.addEventListener("change", () => { if (inp.files[0]) this.uploadPhoto(inp.dataset.side, inp.files[0]); }));
    el.querySelector("#dn-go-edit").addEventListener("click", () => { EditorTabs.show("visual"); setTool("box"); });
    el.querySelector("#dn-find-docs").addEventListener("click", () => this.askDocs());
    this.wireFolderRow(el, this.cur.board);
    el.querySelector("#dn-inspect").addEventListener("click", () => {
      this.setInspected(this.cur.board,this.cur.info); document.getElementById('dn-inspector').focus();
    });
    this.renderInspectionSelection();
    this.renderParts();
  },
  boxes(){ return State.components.filter(c => c.fpParams && c.fpParams.box); },
  renderParts(){
    const el = document.getElementById("dn-parts"); if (!el) return;
    const list = State.components.slice().sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    el.innerHTML = list.length ? '<table class="dn-tbl"><tr><th>Ref</th><th>Marking</th><th>MPN</th><th>Pkg</th><th>Side</th><th>Note</th></tr>' +
      list.map(c => '<tr data-ref="' + this.esc(c.ref) + '"><td>' + this.esc(c.ref) + "</td><td>" + this.esc(c.value) + "</td><td>" + this.esc((c.bom || {}).mpn) + "</td><td>" +
        this.esc((c.bom || {}).package) + "</td><td>" + (c.side === "back" ? "bottom" : "top") + "</td><td>" + this.esc(c.part) + "</td></tr>").join("") + "</table>"
      : '<div class="dn-empty">None yet. Draw parts ▸ then drag a box over a part.</div>';
    el.querySelectorAll("tr[data-ref]").forEach(tr => tr.addEventListener("click", () => { EditorTabs.show("visual"); this.focus(tr.dataset.ref); }));
  },
  askDocs(){
    if (!this.cur) return;
    const q = "@hermes find a schematic and/or boardview for the laptop board \"" + this.cur.info.name + "\" (" + this.cur.info.category +
      "). Search the web, list candidates with source and size, and wait for my pick before downloading into Schematics/" + this.cur.board + ".";
    const inp = document.querySelector("#mp-chat-input, #chat-input, .mp-chat input");
    if (inp){ inp.value = q; inp.focus(); UI.toast("Request written into the room chat: press Enter to send"); }
    else { navigator.clipboard && navigator.clipboard.writeText(q); UI.toast("Join a Live room to ask Hermes; the request was copied to the clipboard"); }
  },

  /* ---------- search ---------- */
  async search(q){
    const el = document.getElementById("dn-results"); if (!el) return;
    q = (q || "").trim();
    if (!q){ el.innerHTML = ""; return; }
    el.innerHTML = '<div class="dn-dim">Searching…</div>';
    try {
      await this.flush();
      const j = await (await this.api("api/donor/search?q=" + encodeURIComponent(q))).json();
      if (!j.results.length){ el.innerHTML = '<div class="dn-empty">No part matches “' + this.esc(q) + "”. Markings match look-alikes (0/O, 1/I/7, 5/S, 8/B), ? as any character, and a 1–2 character lot code on the end.</div>"; return; }
      el.innerHTML = '<div class="dn-dim">' + j.total + " match(es)" + (j.total > j.results.length ? ", first " + j.results.length : "") + "</div>" +
        '<table class="dn-tbl"><tr><th></th><th>Board</th><th>Ref</th><th>Marking</th><th>MPN</th><th>Pkg</th><th>Side</th><th>Note</th></tr>' +
        j.results.map(r => '<tr data-board="' + this.esc(r.board) + '" data-ref="' + this.esc(r.ref) + '"><td class="dn-score" title="match score">' + (r.score >= 100 ? "●" : r.score >= 80 ? "◐" : "○") + "</td><td>" + this.esc(r.boardName) + (r.donor ? ' <span class="dn-chip donor">DONOR</span>' : "") + "</td><td>" +
          this.esc(r.ref) + "</td><td>" + this.esc(r.marking) + "</td><td>" + this.esc(r.mpn) + "</td><td>" + this.esc(r.package) + "</td><td>" + (r.side === "back" ? "bottom" : "top") + "</td><td>" + this.esc(r.note) + "</td></tr>").join("") + "</table>";
      el.querySelectorAll("tr[data-board]").forEach(tr => tr.addEventListener("click", () => String(getSelection()) || this.inspect(tr.dataset.board, tr.dataset.ref)));
    } catch(e){ el.innerHTML = '<div class="dn-empty">Search failed: ' + this.esc(e.message) + "</div>"; }
  },
  focus(ref){
    const c = State.components.find(x => x.ref === ref);
    if (!c){ UI.toast(ref + " is not on this board"); return; }
    // show its side, centre it, zoom so the part is ~1/6 of the view
    const ds = document.getElementById("draw-side");
    if (ds && ds.value !== c.side){ ds.value = c.side; ds.dispatchEvent(new Event("change")); }
    const w = Math.max(20, ((c.fpParams && c.fpParams.w) || 3) * State.pxPerMm);
    View.zoom = Math.max(0.05, Math.min(View.width, View.height) / (w * 6));
    const fx = View.flip ? -1 : 1;
    View.panX = View.width / 2 - c.x * View.zoom * fx; View.panY = View.height / 2 - c.y * View.zoom;
    UI.select({ type: "comp", comp: c }); HCBox.flash = { c, until: performance.now() + 2500 };
    requestRender(); setTimeout(requestRender, 2600);
  },

  /* ---------- tab + wiring ---------- */
  install(){
    const css = document.createElement("style");
    css.textContent = `
#donor-pane{flex:1 1 auto;min-height:0;display:flex;gap:10px;padding:10px;overflow:hidden;background:var(--bg,#14181e);color:var(--fg,#dfe6ee);font-size:13px}
#donor-pane .dn-col{display:flex;flex-direction:column;min-height:0}
#donor-pane .dn-left{width:clamp(160px,19vw,290px);flex:0 0 clamp(160px,19vw,290px)}
#donor-pane .dn-mid{flex:1 1 auto;min-width:0}
#donor-pane .dn-right{width:clamp(175px,20vw,325px);flex:0 0 clamp(175px,20vw,325px);overflow:auto}
#dn-inspector{width:100%;min-height:0;flex:1 1 auto;border:0;margin-top:6px}
#donor-pane #dn-results{flex:0 1 auto;max-height:25%;overflow:auto}
#donor-pane #dn-results:empty{display:none}
#dn-inspector-empty{padding:1rem;border:1px dashed #526373;margin-top:8px}
@media(max-width:760px){#donor-pane{flex-wrap:wrap;overflow:auto}#donor-pane .dn-left,#donor-pane .dn-right{flex:1 1 40%;max-height:200px;overflow:auto}#donor-pane .dn-mid{order:3;flex:1 1 100%;height:760px}}
#donor-pane input[type=text],#donor-pane input[type=search],#donor-pane select{background:#0e1116;color:inherit;border:1px solid #3a4453;border-radius:4px;padding:5px 7px}
#dn-boards{overflow:auto;flex:1;border:1px solid #2a323d;border-radius:6px}
.dn-board{padding:6px 8px;border-bottom:1px solid #242b35;cursor:pointer}.dn-board:hover{background:#1d2530}.dn-board.cur{background:#2a3546;box-shadow:inset 3px 0 #ffb648}
.dn-bname{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dn-chips{display:flex;gap:4px;margin-top:3px;flex-wrap:wrap}
.dn-chip,.dn-cat{font-size:11px;padding:0 5px;border-radius:8px;background:#262e39;color:#7d8794}.dn-chip.on{background:#1f4a33;color:#9ff0c1}.dn-chip.donor{background:#4a3a14;color:#ffd27a}.dn-cat{background:#20324a;color:#9cc7ff}
.dn-h{font-size:16px;font-weight:700;margin:2px 0 8px}.dn-sub{font-weight:700;margin:12px 0 5px}.dn-dim{color:#8a95a3;font-size:12px}.dn-empty{color:#8a95a3;padding:10px}
.dn-row{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
.dn-photos{display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap}.dn-ph{display:flex;flex-direction:column;gap:4px;width:130px}.dn-ph img{width:130px;height:96px;object-fit:contain;background:#0b0d10;border-radius:4px}
.dn-noph{width:130px;height:96px;display:flex;align-items:center;justify-content:center;border:1px dashed #3a4453;border-radius:4px;color:#7d8794}
.dn-qr{display:flex;gap:6px;align-items:center}.dn-qr img{width:96px;height:96px;background:#fff;border-radius:4px}
.dn-tbl{width:100%;border-collapse:collapse}.dn-tbl th{text-align:left;color:#8a95a3;font-weight:600;border-bottom:1px solid #2a323d;padding:3px 5px;position:sticky;top:0;background:var(--bg,#14181e)}
.dn-tbl td{padding:3px 5px;border-bottom:1px solid #202731}.dn-tbl tr[data-ref]{cursor:pointer}.dn-tbl tr[data-ref]:hover td{background:#1d2530}
#dn-results{overflow:auto;flex:1}.dn-score{color:#ffb648}
#dn-search{font-size:16px;padding:8px 10px!important;width:100%;box-sizing:border-box}
.dn-folders .tb-btn{display:inline-flex;align-items:center;gap:5px}
.dn-folder-set[hidden]{display:none!important}.dn-folder-set{display:flex;flex-direction:column;gap:4px;margin:4px 0 8px}.dn-folder-set label{display:flex;gap:6px;align-items:center}.dn-folder-set input{flex:1;min-width:0}
.dn-back{background:#4a3a14!important;color:#ffd27a!important;border-color:#8a6a20!important;font-weight:600;white-space:nowrap;max-width:300px;overflow:hidden;text-overflow:ellipsis}
.dn-save{font-size:12px;padding:2px 8px;border-radius:10px;background:#1f3326;color:#9ff0c1;cursor:pointer;white-space:nowrap;max-width:360px;overflow:hidden;text-overflow:ellipsis}.dn-save.err{background:#4a1d1d;color:#ffb3b3}
#hc-box-card{position:fixed;z-index:9000;background:#1b2129;border:1px solid #ffb648;border-radius:8px;padding:8px;box-shadow:0 6px 24px #0009;width:250px;font-size:12px;color:#dfe6ee}
#hc-box-card label{display:flex;align-items:center;gap:6px;margin:3px 0}#hc-box-card label span{width:58px;color:#8a95a3}
#hc-box-card input{flex:1;min-width:0;background:#0e1116;color:inherit;border:1px solid #3a4453;border-radius:4px;padding:4px 6px;font-size:13px}
#hc-box-card .bx-ref,#hc-box-card .bx-mark{font-size:15px;font-weight:600}
#hc-box-card .bx-foot{display:flex;justify-content:space-between;align-items:center;margin-top:5px;color:#8a95a3}#hc-box-card .bx-err{color:#ff8a8a}`;
    document.head.appendChild(css);
    // tab
    const t3 = document.getElementById("tab-3d");
    t3.insertAdjacentHTML("afterend", '<button type="button" id="tab-donor" class="ed-tab" title="Donor Search: every board folder under Schematics, its photos and the parts you boxed on them; search markings across all boards">Donor</button>');
    const pane = document.createElement("div"); pane.id = "donor-pane"; pane.style.display = "none";
    pane.innerHTML =
      '<div class="dn-col dn-left"><div class="dn-row"><input type="search" id="dn-filter" placeholder="Filter boards…" style="flex:1" title="Filter the board list by folder name">' +
      '<select id="dn-cat" title="Category"><option value="all">All</option><option value="Laptops">Laptops</option><option value="Macbooks">Macbooks</option></select></div>' +
      '<div class="dn-row"><select id="dn-state" title="Show only boards in this state" style="flex:1"><option value="all">All boards</option><option value="nophotos">Needs photos</option><option value="noparts">No parts yet</option><option value="donor">DONOR boards</option><option value="bv">Has boardview</option></select><span id="dn-count" class="dn-dim"></span></div>' +
      '<div id="dn-boards"></div><div id="dn-list-status" class="dn-dim" style="margin-top:4px"></div>' +
      '<details id="dn-new" style="margin-top:8px" open><summary style="cursor:pointer;font-weight:700" title="Make a folder for a board from the shelf">New board</summary>' +
      '<div class="dn-row"><select id="dn-new-cat"><option>Laptops</option><option>Macbooks</option></select><label class="dn-dim" title="Adds \' - DONOR\' to the folder name"><input type="checkbox" id="dn-new-donor"> donor</label></div>' +
      '<div class="dn-row"><input type="text" id="dn-new-model" placeholder="Model, e.g. MSI Pulse 15 B13V" style="flex:1" title="Laptop model as on the label"></div>' +
      '<div class="dn-row"><input type="text" id="dn-new-id" placeholder="Board id, e.g. MS-15851" style="flex:1" title="Board number printed on the PCB (e.g. LA-K662P, 820-00597)"><button class="tb-btn" id="dn-new-go">Create</button></div>' +
      '<div id="dn-new-msg" class="dn-dim"></div></details></div>' +
      '<div class="dn-col dn-mid"><input type="search" id="dn-search" placeholder="Search parts on all boards: marking (5AG1x, 5AG1?), MPN, ref, package…" title="Markings tolerate look-alikes (0/O, 1/I/7, 5/S, 8/B), ? or a lowercase x for unreadable characters, and a lot code on the end. An MPN also finds the markings it is known under. Click a result to open that board on the part.">' +
      '<div id="dn-results" style="margin-top:8px"></div><div id="dn-inspector-empty" class="dn-dim">Select a board to see its boardview and schematic here.</div><iframe id="dn-inspector" hidden title="Boardview and schematic for the selected donor board"></iframe></div>' +
      '<div class="dn-col dn-right" id="dn-current"></div>';
    const pp = document.getElementById("projects-pane"); pp.parentNode.insertBefore(pane, pp.nextSibling);
    // EditorTabs knows its own panes; add ours around it
    const show = EditorTabs.show.bind(EditorTabs);
    EditorTabs.show = (name) => {
      pane.style.display = name === "donor" ? "" : "none";
      document.getElementById("tab-donor").classList.toggle("active", name === "donor");
      if (name === "donor"){
        show("donor");                     // hides every built-in pane and toolbar
        EditorTabs.current = "donor"; this.loadBoards(); this.renderCurrent();
        if (!this.inspectResumed){
          this.inspectResumed=true;
          let remembered=null; try { remembered=sessionStorage.getItem('workbenchy.donor.last'); } catch(_){}
          const requested=new URLSearchParams(location.search).get('board');
          if (!this.inspected && (requested||remembered)) void this.inspect(requested||remembered);
        }
        if (!this.inspected) setTimeout(() => document.getElementById("dn-search").focus(), 50);
        this.backBtn();
        return;
      }
      const r = show(name); this.backBtn(); return r;
    };
    // keys typed on the Donor page drive the embedded board/schematic (pages, box tool, fit, side)
    window.addEventListener('keydown', e => {
      if (EditorTabs.current !== 'donor' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (e.target.closest && e.target.closest('input,select,textarea,[contenteditable]')) return;
      if (!['ArrowLeft','ArrowRight','PageUp','PageDown','b','B','f','F',' ','Escape','/'].includes(e.key)) return;
      const fr = document.getElementById('dn-inspector'); if (!fr || fr.hidden || !fr.contentWindow) return;
      e.preventDefault(); e.stopPropagation();
      fr.contentWindow.postMessage({ kind: 'wb-key', key: e.key }, location.origin);
      if (e.key === '/') fr.focus();
    }, true);
    document.getElementById("tab-donor").addEventListener("click", () => EditorTabs.show("donor"));
    const g = id => document.getElementById(id);
    g("dn-filter").addEventListener("input", e => { this.filter = e.target.value; this.renderList(); });
    g("dn-cat").addEventListener("change", e => { this.cat = e.target.value; this.renderList(); });
    g("dn-state").addEventListener("change", e => { this.state = e.target.value; this.renderList(); });
    g("dn-boards").addEventListener("click", e => { if (String(getSelection())) return;   // drag-selecting text is not a click
      const b = e.target.closest(".dn-board"); if (b) void this.inspect(b.dataset.board); });
    window.addEventListener('message',e=>{
      const d=e.data;
      if(e.origin!==location.origin||e.source!==g('dn-inspector').contentWindow||!d||d.kind!=='wb-inspect-selection'||d.board!==this.inspected?.board)return;
      if(![d.ref,d.pin,d.net].every(x=>typeof x==='string'&&x.length<=256)||!Number.isSafeInteger(d.count)||d.count<0||d.count>120000)return;
      this.inspectSelection=d;this.renderInspectionSelection();
    });
    g("dn-new-go").addEventListener("click", () => this.createBoard());
    g("dn-new-id").addEventListener("keydown", e => { if (e.key === "Enter") this.createBoard(); });
    let st = 0; g("dn-search").addEventListener("input", e => { clearTimeout(st); st = setTimeout(() => this.search(e.target.value), 250); });
    // save badge in the top bar
    const ss = document.getElementById("save-status");
    if (ss) ss.insertAdjacentHTML("afterend", '<span id="dn-save" class="dn-save" hidden></span>');
    const sv = document.getElementById("dn-save"); if (sv) sv.addEventListener("click", () => EditorTabs.show("donor"));
    if (ss) ss.insertAdjacentHTML("afterend", '<button type="button" id="dn-back" class="tb-btn dn-back" hidden title="Back to Donor Search with this board selected (boardview + schematic)">◂ Donor</button>');
    const bb = document.getElementById("dn-back");
    if (bb) bb.addEventListener("click", () => { const b = (this.cur || this.inspected)?.board; EditorTabs.show("donor"); if (b) void this.inspect(b); });
    // every edit marks the folder copy dirty; saved ~1.5 s later
    const md = window.markDirty;
    window.markDirty = function(){ const r = md.apply(this, arguments); if (HCDonor.cur){ HCDonor.dirty = true; HCDonor.status(); } return r; };
    setInterval(() => { if (this.cur && this.dirty && !this.saving && !this.opening) this.flush(); }, 1500);
    setInterval(() => this.pollPhotos(), 4000);
    window.addEventListener("beforeunload", () => { if (this.cur && this.dirty){ try { fetch("api/donor/project?board=" + encodeURIComponent(this.cur.board), { method: "PUT", body: serializeProject(), keepalive: true, headers: { "Content-Type": "application/json" } }); } catch(e){} } });
    // opening another project from Project ▸ Open / New detaches the folder
    for (const id of ["btn-new", "btn-open"]){ const b = document.getElementById(id); if (b) b.addEventListener("click", () => { if (this.cur){ this.flush(); this.cur = null; this.status(); } }, true); }
    if (new URLSearchParams(location.search).get('view')==='donor') setTimeout(()=>EditorTabs.show('donor'),0);
  },
};

/* ===== Box tool: hand-drawn part boxes over the photos ===== */
const HCBox = {
  drag: null, card: null, flash: null, lastPrefix: "U",
  active(){ return Tools.name === "box"; },
  world(e){ const pt = canvasPoint(e); updatePane(pt); return screenToWorld(pt.x, pt.y); },
  peekRef(prefix){ let n = (State.refCounters[prefix] || 0) + 1; while (refExists(prefix + n)) n++; return prefix + n; },
  side(){ const s = UI.copperSide ? UI.copperSide() : "front"; return s === "back" ? "back" : "front"; },
  hit(w){
    const xr = typeof effXray === "function" && effXray();
    const list = HCDonor.boxes().filter(c => c.side === this.side() || xr);
    for (let i = list.length - 1; i >= 0; i--){
      const c = list[i], k = State.pxPerMm, hw = (c.fpParams.w || 1) * k / 2, hh = (c.fpParams.h || 1) * k / 2;
      if (Math.abs(w.x - c.x) <= hw && Math.abs(w.y - c.y) <= hh) return c;
    }
    return null;
  },
  down(e){
    if (!this.active() || e.button !== 0 || Keys.space) return;
    if (e.target.closest && e.target.closest("#hc-box-card")) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (this.card){ this.closeCard(); }
    const w = this.world(e), c = this.hit(w);
    this.drag = { a: w, b: w, edit: c, x: e.clientX, y: e.clientY };
    try { View.canvas.setPointerCapture(e.pointerId); } catch(_){}
  },
  move(e){ if (!this.drag) return; this.drag.b = this.world(e); requestRender(); },
  up(e){
    const d = this.drag; if (!d) return; this.drag = null; requestRender();
    const dx = Math.abs(d.b.x - d.a.x) * View.zoom, dy = Math.abs(d.b.y - d.a.y) * View.zoom;
    if (dx < 6 && dy < 6){ if (d.edit) this.openCard(d.edit, null, e.clientX, e.clientY); return; }
    const k = State.pxPerMm;
    const r = { x: (d.a.x + d.b.x) / 2, y: (d.a.y + d.b.y) / 2, w: Math.abs(d.b.x - d.a.x) / k, h: Math.abs(d.b.y - d.a.y) / k };
    this.openCard(null, r, e.clientX, e.clientY);
  },
  openCard(comp, rect, cx, cy){
    this.closeCard();
    const el = document.createElement("div"); el.id = "hc-box-card";
    const sug = comp ? comp.ref : this.peekRef(this.lastPrefix);
    const bom = (comp && comp.bom) || {};
    el.innerHTML =
      '<label><span>Ref</span><input class="bx-ref" placeholder="' + HCDonor.esc(sug) + '" value="' + HCDonor.esc(comp ? comp.ref : "") + '" title="Board designator, e.g. U11. Empty = ' + HCDonor.esc(sug) + '. Letters only (e.g. C) = next free C number"></label>' +
      '<label><span>Marking</span><input class="bx-mark" value="' + HCDonor.esc(comp ? comp.value : "") + '" title="Exactly as printed; ? for a character you cannot read"></label>' +
      '<label><span>MPN</span><input class="bx-mpn" value="' + HCDonor.esc(bom.mpn || "") + '" title="Part number if known (e.g. G517G1T11U)"></label>' +
      '<label><span>Package</span><input class="bx-pkg" value="' + HCDonor.esc(bom.package || "") + '" list="bx-pkgs" title="e.g. SOT-23-5, 0402, QFN32"></label>' +
      '<label><span>Note</span><input class="bx-note" value="' + HCDonor.esc(comp ? comp.part : "") + '" title="Anything: function, condition, removed…"></label>' +
      '<datalist id="bx-pkgs">' + ["0201","0402","0603","0805","1206","SOT-23","SOT-23-5","SOT-23-6","SOT-363","SC-70","SOD-123","SOD-323","SOIC-8","TSSOP","MSOP-8","DFN","QFN","WDFN-8","PowerPAK","BGA","tantalum A","tantalum B","inductor"].map(x => '<option value="' + x + '">').join("") + "</datalist>" +
      '<div class="bx-foot"><span class="bx-err"></span><span>Enter save · Esc ' + (comp ? 'close · <a href="#" class="bx-del">delete</a>' : "cancel") + "</span></div>";
    document.body.appendChild(el);
    const W = 260, H = 190;
    el.style.left = Math.min(window.innerWidth - W - 8, cx + 14) + "px"; el.style.top = Math.min(window.innerHeight - H - 8, cy + 10) + "px";
    this.card = { el, comp, rect };
    const first = el.querySelector(comp ? ".bx-mark" : ".bx-ref"); first.focus(); first.select();
    el.addEventListener("keydown", ev => {
      ev.stopPropagation();
      if (ev.key === "Enter"){ ev.preventDefault(); this.saveCard(); }
      else if (ev.key === "Escape"){ ev.preventDefault(); this.closeCard(); }
    });
    const del = el.querySelector(".bx-del");
    if (del) del.addEventListener("click", ev => { ev.preventDefault(); pushUndo("delete box " + comp.ref);
      State.components = State.components.filter(c => c !== comp); if (typeof schForgetComp === "function") schForgetComp(comp.id);
      this.closeCard(); this.after("Deleted " + comp.ref); });
    requestRender();
  },
  closeCard(){ if (this.card){ this.card.el.remove(); this.card = null; requestRender(); } },
  saveCard(){
    const { el, comp, rect } = this.card, v = s => el.querySelector(s).value.trim(), err = el.querySelector(".bx-err");
    let ref = v(".bx-ref").toUpperCase();
    if (!ref) ref = el.querySelector(".bx-ref").placeholder;
    if (/^[A-Z]+$/.test(ref)) ref = this.peekRef(ref);
    if (!/^[A-Z]+[0-9]+[A-Z0-9_-]*$/.test(ref)){ err.textContent = "Ref like U11"; return; }
    if ((!comp || comp.ref !== ref) && refExists(ref)){ err.textContent = ref + " is already on this board"; return; }
    const mark = v(".bx-mark"), mpn = v(".bx-mpn"), pkg = v(".bx-pkg"), note = v(".bx-note");
    if (comp){
      pushUndo("edit box " + ref);
      comp.ref = ref; registerRef(ref); comp.value = mark; comp.part = note;
      comp.bom = Object.assign(comp.bom || {}, { mpn, package: pkg, source: (comp.bom || {}).source || "hand" });
    } else {
      pushUndo("box " + ref);
      const fp = generateFootprint("free", { w: +Math.max(0.3, rect.w).toFixed(2), h: +Math.max(0.3, rect.h).toFixed(2), pinList: [], box: true });
      registerRef(ref);
      State.components.push({ id: nextId(), ref, value: mark, part: note, fpId: "free", fpParams: { ...fp.params, box: true }, kicad: "",
        x: rect.x, y: rect.y, rot: 0, side: this.side(), scale: 1, symOverride: null, pins: [],
        bom: { mpn, package: pkg, source: "hand" } });
    }
    // marking + MPN together teach the alias table (shared file in Schematics/_workbenchy)
    if (mark && mpn) fetch("api/donor/aliases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ marking: mark.replace(/\s+/g, ""), mpn }) }).catch(() => {});
    this.lastPrefix = (/^[A-Z]+/.exec(ref) || ["U"])[0];
    this.closeCard();
    this.after(ref + (mark ? " " + mark : "") + " saved · next box");
  },
  after(msg){
    markDirty(); UI.refreshNets && UI.refreshNets(); requestRender();
    HCDonor.renderParts(); UI.setHint("Box: " + msg + " · drag over the next part · click a box to edit · Esc leaves the tool");
  },
  /* drawn on top of the world: drag rectangle, box outlines + labels for every box */
  overlay(ctx){
    const k = State.pxPerMm, z = View.zoom;
    const now = performance.now();
    for (const c of HCDonor.boxes()){
      if (View.sideOff && View.sideOff[c.side]) continue;
      if (c.side !== this.side() && !(typeof effXray === "function" && effXray())) continue;
      const hw = (c.fpParams.w || 1) * k / 2, hh = (c.fpParams.h || 1) * k / 2;
      const fl = this.flash && this.flash.c === c && now < this.flash.until;
      ctx.save();
      ctx.strokeStyle = fl ? (Math.floor(now / 250) % 2 ? "#ffffff" : "#ff3df2") : "#ffb648"; ctx.lineWidth = (fl ? 3 : 1.5) / z;
      ctx.fillStyle = "rgba(255,182,72,0.10)"; ctx.fillRect(c.x - hw, c.y - hh, 2 * hw, 2 * hh); ctx.strokeRect(c.x - hw, c.y - hh, 2 * hw, 2 * hh);
      const fs = Math.max(9 / z, Math.min(2 * hh * 0.45, 14 / z));
      ctx.font = "600 " + fs + "px sans-serif"; ctx.textBaseline = "bottom"; ctx.fillStyle = "#ffd27a";
      if (View.flip){ ctx.translate(c.x - hw, c.y - hh); ctx.scale(-1, 1); ctx.textAlign = "right"; ctx.fillText(c.ref + (c.value ? " " + c.value : ""), 0, -1 / z); }
      else ctx.fillText(c.ref + (c.value ? " " + c.value : ""), c.x - hw, c.y - hh - 1 / z);
      ctx.restore();
    }
    const d = this.drag;
    if (d && !(Math.abs(d.b.x - d.a.x) * z < 6 && Math.abs(d.b.y - d.a.y) * z < 6)){
      ctx.save(); ctx.setLineDash([4 / z, 3 / z]); ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5 / z;
      ctx.strokeRect(Math.min(d.a.x, d.b.x), Math.min(d.a.y, d.b.y), Math.abs(d.b.x - d.a.x), Math.abs(d.b.y - d.a.y)); ctx.restore();
    }
  },
  install(){
    const pen = document.querySelector("#toolbar .tool[data-tool='pen']");
    pen.insertAdjacentHTML("afterend", '<button class="tool" data-tool="box" title="Box (B): drag a box over a part on the photo, then type Ref, Marking (and MPN / package / note if known) and press Enter. Click a box to edit it. For Donor Search: no footprint or pads needed.">&#9634;<span>Box</span></button>');
    document.querySelector("#toolbar .tool[data-tool='box']").addEventListener("click", () => setTool("box"));
    const host = document.getElementById("canvas-wrap") || document.getElementById("canvas").parentNode;
    host.addEventListener("pointerdown", e => this.down(e), true);
    window.addEventListener("pointermove", e => this.move(e), true);
    window.addEventListener("pointerup", e => this.up(e), true);
    window.addEventListener("keydown", e => {
      if (e.key === "Escape" && this.active() && !this.card && !(e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName))) setTool("select");
    }, true);
    const dw = window.drawWorld;
    window.drawWorld = function(ctx){ const r = dw.apply(this, arguments); try { HCBox.overlay(ctx); } catch(e){ console.warn(e); } return r; };
    TOOL_HINTS.box = "Box: drag over a part on the photo → Ref, Marking (MPN / package / note optional) → Enter · click a box to edit · the side is the one you are drawing on";
    const st = window.setTool;
    window.setTool = function(name){ if (name !== "box") HCBox.closeCard(); const r = st.apply(this, arguments);
      if (name === "box"){ View.canvas.style.cursor = "crosshair"; if (!HCDonor.cur) UI.toast("Box tool: open a board in the Donor tab so the boxes are saved into its folder"); }
      return r; };
  },
};

window.addEventListener("load", () => { try { HCDonor.install(); HCBox.install(); } catch(e){ console.error("donor install", e); } });
