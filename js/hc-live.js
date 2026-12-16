/* ===== hc-live.js — HouseControl fork: Studio live rooms + AI editor =====
   1. Live rooms: plugs a WebSocket to the PCB RevEng container (/mp/ws) into upstream's
      multiplayer as ONE peer. Everything upstream syncs (board, cursors, selections,
      chat, image sharing, host rights) works unchanged — but there are no invite/reply
      codes: every device on the LAN (Windows bench PC, MacBook, Studio) joins a named
      room. The first page in a room is the host; if it leaves, the next one takes over.
   2. AI editor: Hermes (or any script) POSTs /api/live/<room>/cmd {ops:[…], note}. The
      server hands the ops to the HOST page, which executes them with the app's own
      functions (footprint generator, net merge, undo), shows a magenta "Hermes AI"
      cursor + edit dots + a chat line, and replies with per-op results. Every AI command
      is one undo step ("AI: <note>"). The change then syncs to all other devices.
   Ops: summary · footprints · add_component · set · delete · connect · rename_net ·
        add_trace · add_via · note · chat · point
   Coordinates are world px (the same space as summary's x/y); pin refs are "R1.2"
   (ref.pinNumber) or "U1.VCC" (ref.pinName). */
"use strict";
const HCLive = {
  ws: null, room: "", peer: null, wantOpen: false, _retry: 0,
  LS: "hc.liveRoom",

  url(room){
    return (location.protocol === "https:" ? "wss://" : "ws://") + location.host +
           "/mp/ws?room=" + encodeURIComponent(room) + "&name=" + encodeURIComponent(MP.name || "");
  },
  status(msg){ const el = document.getElementById("hclive-status"); if (el) el.textContent = msg; },

  join(room){
    room = (room || "bench").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "bench";
    if (HCLive.ws) HCLive.leave(true);
    if (MP.peers.length){ UI.toast("Leave the current P2P session first"); return; }
    HCLive.room = room; HCLive.wantOpen = true;
    localStorage.setItem(HCLive.LS, room);
    HCLive.status("Connecting to room “" + room + "”…");
    const ws = new WebSocket(HCLive.url(room));
    HCLive.ws = ws;
    ws.onmessage = (e) => HCLive.onRaw(e.data);
    ws.onclose = () => {
      if (HCLive.ws !== ws) return;
      HCLive.ws = null;
      if (HCLive.peer && HCLive.peer.dc && HCLive.peer.dc.onclose) HCLive.peer.dc.onclose();
      HCLive.peer = null;
      HCLive.refreshBtn();
      if (HCLive.wantOpen){
        const d = Math.min(15000, 1000 * Math.pow(2, HCLive._retry++));
        HCLive.status("Disconnected — retrying in " + Math.round(d/1000) + " s");
        setTimeout(() => { if (HCLive.wantOpen && !HCLive.ws) HCLive.join(HCLive.room); }, d);
      }
    };
    ws.onopen = () => { HCLive._retry = 0; };
  },
  leave(keepPref){
    HCLive.wantOpen = false;
    if (!keepPref) localStorage.removeItem(HCLive.LS);
    const ws = HCLive.ws; HCLive.ws = null;
    if (HCLive.peer){ const p = HCLive.peer; HCLive.peer = null; try { mpDropPeer(p); } catch(e){} }
    MP.isHost = false; MP._lastCore = null;
    try { ws && ws.close(); } catch(e){}
    HCLive.status("Not in a room.");
    HCLive.refreshBtn();
  },

  /* fake RTCPeerConnection + RTCDataChannel backed by the socket */
  attach(){
    const ws = HCLive.ws;
    const pc = { connectionState: "connected", close(){}, onconnectionstatechange: null };
    const peer = mpAddPeer(pc);
    const dc = {
      get bufferedAmount(){ return ws.bufferedAmount; },
      bufferedAmountLowThreshold: 0, onbufferedamountlow: null,
      send(s){ if (ws.readyState === 1) ws.send(s); },
      close(){},
    };
    mpBindDC(peer, dc);
    HCLive.peer = peer;
    dc.onopen();
  },

  onRaw(raw){
    if (/^\{"t": ?"_/.test(raw)){
      let m; try { m = JSON.parse(raw); } catch(e){ return; }
      if (m.t === "_role"){
        const first = !HCLive.peer;
        MP.isHost = !!m.host;
        if (first){
          if (!MP.isHost) MP._lastCore = mpCoreString();   // guest: adopt the host's board
          HCLive.attach();
        } else if (m.promoted){
          MP._lastCore = null;                               // new host: push our board out
          UI.toast("Live: you are now the host of room “" + HCLive.room + "”");
        }
        HCLive.status((MP.isHost ? "Host" : "Guest") + " in room “" + m.room + "”" +
                      (m.members ? " — " + m.members.length + " connected" : ""));
        HCLive.refreshBtn(); mpRefreshUI();
      } else if (m.t === "_members"){
        HCLive.members = (m.names || []).map(mpCleanName);
        HCLive.chatHint();
      } else if (m.t === "_aistatus"){
        UI.toast(mpCleanText(m.text));
      } else if (m.t === "_history"){
        const log = document.getElementById("mp-chat-log");
        if (log) log.textContent = "";
        for (const it of (m.items || [])) mpChatLine(mpCleanName(it.name), mpCleanColor(it.color), mpCleanText(it.text));
      } else if (m.t === "_joined"){
        MP._lastCore = null; MP._imgSig.clear();             // newcomer gets the full board
        UI.toast("Live: " + mpCleanName(m.name) + " joined");
      } else if (m.t === "_left"){
        const c = MP.cursors.get(m.from); if (c && c.el) c.el.remove();
        MP.cursors.delete(m.from); MP.tabs.delete(m.from); mpClearRemoteSel(m.from); mpRenderTabDots();
      } else if (m.t === "_aiops"){
        HCLive.runAI(m);
      }
      return;
    }
    if (raw.startsWith('{"t":"chat"')){
      try {
        const cm = JSON.parse(raw);
        // 1:1 room (me + one other person): every message from them notifies, like a direct chat
        const direct = HCLive.members.length === 2 && cm.from !== HCLive.who.id;
        if (cm.from !== MP.id && (direct || HCLive.mentionsMe(cm.text))) HCLive.notify(cm, direct);
      } catch(e){}
    }
    if (HCLive.peer && HCLive.peer.dc.onmessage) HCLive.peer.dc.onmessage({ data: raw });
  },

  /* ---------- @mentions: "@Name", "@all"; "@hermes" is answered by the server ---------- */
  mentionsMe(text){
    const t = String(text || "").toLowerCase(), me = String(MP.name || "").toLowerCase();
    if (/(^|\s)@(all|everyone|here)\b/.test(t)) return true;
    return !!me && (t.includes("@" + me) || t.includes("@" + me.replace(/\s+/g, "")));
  },
  members: [],
  chatHint(){
    const ci = document.getElementById("mp-chat-in"); if (!ci) return;
    const n = HCLive.members.length;
    ci.placeholder = n === 1 ? "Only you here — messages go straight to Hermes AI (↑ recalls)"
      : n === 2 ? "Direct chat with " + (HCLive.members.find(x => x !== MP.name) || "the other person") + " — @hermes asks the AI (↑ recalls)"
      : "Message — @name notifies, @hermes asks the AI, ↑ recalls";
  },
  _unread: 0, _title: document.title,
  notify(cm, direct){
    const who = mpCleanName(cm.name) || "Someone", text = mpCleanText(cm.text);
    // sticky popup (stays until clicked), shown on every tab
    let stack = document.getElementById("hc-mention-pops");
    if (!stack){ stack = document.createElement("div"); stack.id = "hc-mention-pops"; document.body.appendChild(stack); }
    const pop = document.createElement("div"); pop.className = "hc-mention-pop";
    const w = document.createElement("b"); w.textContent = direct ? "Message from " + who : who + " mentioned you"; w.style.color = mpCleanColor(cm.color);
    const x = document.createElement("div"); x.textContent = text;
    pop.append(w, x); pop.title = "Click to dismiss";
    pop.onclick = () => pop.remove();
    stack.appendChild(pop);
    while (stack.childNodes.length > 5) stack.removeChild(stack.firstChild);
    // sound
    try {
      const ac = HCLive._ac || (HCLive._ac = new (window.AudioContext || window.webkitAudioContext)());
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = 880; g.gain.setValueAtTime(0.12, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.35);
      o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.36);
    } catch(e){}
    // tab title + OS notification while the tab is in the background
    if (document.hidden){
      HCLive._unread++; document.title = "(" + HCLive._unread + ") @ " + HCLive._title;
      if ("Notification" in window && Notification.permission === "granted"){
        try { new Notification(direct ? "Message from " + who : who + " mentioned you", { body: text, tag: "pcbreveng-mention" }); } catch(e){}
      }
    }
  },
  askNotifyPermission(){
    if ("Notification" in window && Notification.permission === "default"){
      try { Notification.requestPermission(); } catch(e){}
    }
  },

  /* ---------- chat input: ↑ / ↓ step through messages I sent (edit, then Enter to resend) ---------- */
  SENT_KEY: "hc.chatSent",
  sent(){ try { return JSON.parse(localStorage.getItem(HCLive.SENT_KEY) || "[]"); } catch(e){ return []; } },
  wireChatRecall(inp){
    if (!inp || inp._hcRecall) return;
    inp._hcRecall = true;
    // record every chat line this page sends (Enter or the Send button both go through mpBroadcast)
    const ob = window.mpBroadcast;
    window.mpBroadcast = function(obj){
      if (obj && obj.t === "chat" && obj.from === MP.id && obj.text){
        const s = HCLive.sent().filter(x => x !== obj.text); s.push(obj.text);
        try { localStorage.setItem(HCLive.SENT_KEY, JSON.stringify(s.slice(-50))); } catch(e){}
        HCLive._recall = -1;
      }
      return ob.apply(this, arguments);
    };
    HCLive._recall = -1; HCLive._draft = "";
    inp.addEventListener("keydown", e => {
      const s = HCLive.sent();
      if (e.key === "ArrowUp" && s.length && (HCLive._recall >= 0 || !inp.value || inp.selectionStart === 0)){
        e.preventDefault();
        if (HCLive._recall < 0){ HCLive._draft = inp.value; HCLive._recall = s.length; }
        HCLive._recall = Math.max(0, HCLive._recall - 1);
        inp.value = s[HCLive._recall];
      } else if (e.key === "ArrowDown" && HCLive._recall >= 0){
        e.preventDefault();
        HCLive._recall++;
        if (HCLive._recall >= s.length){ HCLive._recall = -1; inp.value = HCLive._draft; }
        else inp.value = s[HCLive._recall];
      } else if (e.key === "Escape" && HCLive._recall >= 0){
        e.preventDefault(); HCLive._recall = -1; inp.value = HCLive._draft;
      } else return;
      const n = inp.value.length; inp.setSelectionRange(n, n);
    });
    inp.addEventListener("input", () => { if (HCLive._recall >= 0) HCLive._recall = -1; });
  },

  refreshBtn(){
    const b = document.getElementById("btn-mp");
    if (b) b.classList.toggle("hclive-on", !!HCLive.peer);
  },

  /* ================= AI editor ================= */
  who: { id: "hermes-ai", name: "Hermes AI", color: "#ff3df2" },
  _touched: null,

  pin(spec){
    const m = /^([A-Za-z]+\d+[A-Za-z]*)\.(.+)$/.exec(String(spec || ""));
    if (!m) throw new Error("bad pin ref '" + spec + "' (use REF.PIN, e.g. R1.2)");
    const comp = allOf("components").find(c => c.ref === m[1]);
    if (!comp) throw new Error("no component " + m[1]);
    let i = comp.pins.findIndex(p => String(p.num) === m[2]);
    if (i < 0) i = comp.pins.findIndex(p => (p.name || "").toUpperCase() === m[2].toUpperCase());
    if (i < 0) throw new Error(m[1] + " has no pin " + m[2]);
    const fpin = compFootprint(comp).pins[i];
    return { comp, i, pin: comp.pins[i], pos: pinWorldPos(comp, fpin) };
  },
  comp(ref){
    const c = allOf("components").find(c => c.ref === ref);
    if (!c) throw new Error("no component " + ref);
    return c;
  },
  netId(name){
    if (name == null || name === "") return null;
    const n = findNetByName(name) || findNetByName(String(name).toUpperCase()) || createNet(String(name));
    return n.id;
  },
  /* join a list of net ids (+ optional name) into one; returns the surviving id */
  joinNets(ids, name){
    ids = [...new Set(ids.filter(x => x != null))];
    let keep = name ? HCLive.netId(name) : (ids[0] ?? createNet().id);
    for (const id of ids){ if (id !== keep){ const k = mergeNets(keep, id); if (k == null) throw new Error("refusing to short two protected nets (e.g. GND/VCC)"); keep = k; } }
    return keep;
  },

  /* "space":"front"|"back" → x/y, points[], near.dx/dy given in that photo's PIXELS */
  layerBySide(side){ return (State.layers || []).find(l => l.img && l.side === side); },
  imgToWorld(l, x, y){
    const L = layerLinear(l), u = x - l.img.width/2, v = y - l.img.height/2;
    return { x: l.tx + L.a*u + L.c*v, y: l.ty + L.b*u + L.d*v };
  },
  toWorld(o){
    if (!o || !o.space || o.space === "world") return;
    const l = HCLive.layerBySide(o.space);
    if (!l) throw new Error("no " + o.space + " photo layer");
    if (isFinite(o.x) && isFinite(o.y)){ const w = HCLive.imgToWorld(l, +o.x, +o.y); o.x = w.x; o.y = w.y; }
    for (const k of ["points", "via"]) if (Array.isArray(o[k])) o[k] = o[k].map(p => HCLive.imgToWorld(l, +(p.x ?? p[0]), +(p.y ?? p[1])));
    o.space = "world";
  },
  sleep(ms){ return new Promise(r => setTimeout(r, ms)); },
  /* schematic symbol: "auto" | "box" | "conn" | a kind from SYM_LABELS (resistor, led, npn…) */
  setSym(c, v){
    if (v !== "auto" && v !== "box" && v !== "conn" && !(typeof SYM_LABELS !== "undefined" && SYM_LABELS[v])) throw new Error("unknown symbol '" + v + "'");
    c.symOverride = v === "auto" ? null : v;
    if (v !== "box" && v !== "conn" && v !== "auto" && typeof applySymPinNames === "function") applySymPinNames(c, v);
  },
  touch(key, x, y){ HCLive._touched.push({ key, x, y }); },
  netName(id){ const n = getNet(id); return n ? n.name : null; },
  editToken(c){ return JSON.stringify([c.id, c.ref, c.value, c.part, c.fpId, c.fpParams, c.x, c.y,
    c.rot, c.side, !!c.dnp, c.pins.map(p => [p.num, p.netId, !!p.nc])]); },

  OPS: {
    summary(){
      const b = activeBoard();
      return {
        board: b && b.name, boardId: b && b.id, pxPerMm: State.pxPerMm, unitsNote: "x/y are world px; mm = px / pxPerMm",
        layers: (State.layers || []).map(l => ({ name: l.name, side: l.side, w: l.img && l.img.width, h: l.img && l.img.height })),
        components: State.components.map(c => ({
          ref: c.ref, editToken: HCLive.editToken(c), value: c.value, part: c.part, fpId: c.fpId, fpParams: c.fpParams, side: c.side,
          x: Math.round(c.x), y: Math.round(c.y), rot: c.rot, mod: !!c.mod, populated: !c.dnp,
          pins: c.pins.map((p, i) => { let pos = null; try { pos = pinWorldPos(c, compFootprint(c).pins[i]); } catch(e){}
            return { num: p.num, name: p.name || undefined, net: HCLive.netName(p.netId), x: pos && Math.round(pos.x), y: pos && Math.round(pos.y) }; }),
        })),
        nets: State.nets.map(n => n.name),
        netColors: State.nets.map(n => ({name:n.name, color:n.color, protected:!!n.protected})),
        traces: State.traces.map(t => ({ id: t.id, side: t.side, net: HCLive.netName(t.netId), n: t.points.length, mod: !!t.mod })),
        vias: State.vias.map(v => ({ id: v.id, x: Math.round(v.x), y: Math.round(v.y), net: HCLive.netName(v.netId), kind: v.kind })),
        notes: (State.notes || []).map(n => ({ id: n.id, text: n.text })),
        outline: (State.hcOutline && State.hcOutline[0]) ? State.hcOutline[0].pts.length + " anchors" : null,
        pours: (State.hcPours || []).map(p => ({ id: p.id, side: p.side, net: HCLive.netName(p.netId), anchors: p.pts.length })),
        selection: UI.sel ? (UI.sel.comp ? { comp: UI.sel.comp.ref, pin: UI.sel.pinIdx != null ? UI.sel.comp.pins[UI.sel.pinIdx]?.num : undefined } : { type: UI.sel.type }) : null,
      };
    },
    shuffle_net_colors(o){
      if (activeBoard()?.id !== o.boardId) throw new Error("board changed");
      return { recolored: shuffleNetColors() };
    },
    footprints(o){
      const q = String(o.q || "").toLowerCase();
      return Footprints.catalog.filter(d => !q || (d.id + " " + d.name).toLowerCase().includes(q)).slice(0, 60)
        .map(d => ({ fpId: d.id, name: d.name, prefix: d.prefix, params: (d.params || []).map(p => ({ key: p.key, def: p.def, options: p.options, min: p.min, max: p.max })) }));
    },
    add_component(o){
      const fp = generateFootprint(o.fpId, o.fpParams || {});
      if (!fp) throw new Error("unknown fpId '" + o.fpId + "' (use op footprints)");
      let x = o.x, y = o.y;
      if (o.near){ const c = HCLive.comp(o.near.ref); x = c.x + (o.near.dx_mm || 0) * State.pxPerMm; y = c.y + (o.near.dy_mm || 0) * State.pxPerMm; }
      if (!isFinite(x) || !isFinite(y)) throw new Error("x/y (world px) or near:{ref,dx_mm,dy_mm} required");
      let ref = o.ref;
      if (ref && refExists(ref)) throw new Error(ref + " already exists");
      if (!ref) ref = nextRef(o.prefix || refPrefixFor(o.fpId, o.value));
      registerRef(ref);
      const comp = { id: nextId(), ref, value: o.value || "", part: o.part || "", fpId: o.fpId, fpParams: { ...fp.params },
        kicad: o.kicad || fp.kicad || "", x, y, rot: o.rot || 0, side: o.side || "front", scale: 1, symOverride: null,
        pins: fp.pins.map(f => ({ num: f.num, name: f.name || "", netId: null })) };
      if (o.pinNames) for (const p of comp.pins) if (o.pinNames[p.num]) p.name = String(o.pinNames[p.num]);
      if (o.mod || (typeof HCMod !== "undefined" && HCMod.on)) comp.mod = true;
      State.components.push(comp);
      if (o.sym !== undefined) HCLive.setSym(comp, o.sym);
      if (o.autoConnect !== false && typeof autoConnectPins === "function") autoConnectPins(comp);
      HCLive.touch("c" + comp.id, x, y);
      return { ref, pins: comp.pins.map(p => p.num) };
    },
    replace_footprint_mapped(o){
      // Explicit operator command only, never generated by room chat.
      if (activeBoard()?.id !== o.boardId) throw new Error("board changed");
      const c = HCLive.comp(o.ref);
      if (HCLive.editToken(c) !== o.token || compEditLocked(c)) throw new Error("part changed or is locked");
      const fp = generateFootprint(o.fpId, {});
      if (!fp?.pins.length) throw new Error("invalid footprint");
      const mapping = o.pins || {}, mapped = new Set(Object.keys(mapping));
      for (const p of c.pins){
        if (p.netId != null && !mapped.has(String(p.num))) throw new Error("missing connected pin mapping");
      }
      const old = compFootprint(c);
      const nets = new Map();
      for (const [from,to] of Object.entries(mapping)){
        const i = c.pins.findIndex(p => String(p.num) === from);
        const dest = fp.pins.filter(p => p.num === String(to));
        if (i < 0 || dest.length !== 1 || nets.has(String(to))) throw new Error("mapping must be one-to-one");
        const prior = old.pins[i], pin = c.pins[i];
        const {x,y} = pinWorldPos(c,prior);
        if (pinEdgeDist(c,dest[0],x,y) > 0)
          throw new Error("old pin center would not touch the replacement land");
        if (pin.netId != null && (State.traces.some(t => t.netId === pin.netId && padTouchesTrace(c,prior,t) && !padTouchesTrace(c,dest[0],t)) ||
            State.vias.some(v => v.netId === pin.netId && padTouchesVia(c,prior,v) && !padTouchesVia(c,dest[0],v))))
          throw new Error(`replacement would detach copper from pin ${from}; review its routing first`);
        nets.set(String(to),pin);
      }
      for (const pad of fp.pins){
        const net = nets.get(pad.num)?.netId ?? null;
        if (State.traces.some(t => t.netId !== net && padTouchesTrace(c,pad,t)) ||
            State.vias.some(v => v.netId !== net && padTouchesVia(c,pad,v)))
          throw new Error(`replacement pad ${pad.num} overlaps other copper; review its placement first`);
      }
      const ref = o.newRef || c.ref;
      if (ref !== c.ref && refExists(ref)) throw new Error(ref + " already exists");
      if (ref !== c.ref){ c.ref = ref; registerRef(ref); }
      c.fpId=o.fpId; c.fpParams=fp.params; c.kicad=fp.kicad;
      c.pins=fp.pins.map(p=>({num:p.num,name:p.name,netId:nets.get(p.num)?.netId ?? null}));
      if (o.value !== undefined) c.value = o.value;
      delete c._fp;
      if (!nets.size && typeof schForgetComp === "function") schForgetComp(c.id);
      HCLive.touch("c"+c.id,c.x,c.y);
      return {ref, footprint:c.kicad, pads:c.pins.map(p=>[p.num,HCLive.netName(p.netId)])};
    },
    chat_edit_component(o){
      if (o.guest && (!MP.rights.ai || !MP.rights.editObjects || ("populated" in o && !MP.rights.editSchBom)))
        throw new Error("the host has disabled the required guest permissions");
      if (activeBoard()?.id !== o.boardId) throw new Error("the host switched boards; ask again");
      const c = HCLive.comp(o.ref);
      if (HCLive.editToken(c) !== o.token) throw new Error("the part changed; ask again");
      if (compEditLocked(c)) throw new Error(c.ref + " is edit-locked");
      const changed = [];
      if (o.fpId !== undefined){
        if (c.pins.some(p => p.netId != null)) throw new Error("the part has connected pins; verify pin mapping before replacing it");
        const prior = compFootprint(c);
        const points = prior.pins.map(p => pinWorldPos(c, p));
        const radius = Math.max(3, State.pxPerMm * 0.5);
        if (State.traces.some(t => t.points.some(q => points.some(p => Math.hypot(q.x-p.x,q.y-p.y) < radius))))
          throw new Error("tracks touch the existing pad area; replace the footprint manually");
        const fp = generateFootprint(o.fpId, o.fpParams || {});
        if (!fp?.pins?.length) throw new Error("invalid footprint");
        c.fpId = o.fpId; c.fpParams = fp.params; c.kicad = fp.kicad || "";
        c.pins = fp.pins.map(p => ({num:p.num, name:p.name || "", netId:null}));
        delete c._fp;
        if (typeof schForgetComp === "function") schForgetComp(c.id);
        changed.push(`footprint (${c.pins.length} pads)`);
      }
      if (o.value !== undefined && c.value !== o.value){ c.value = o.value; changed.push("value"); }
      if (o.part !== undefined && c.part !== o.part){ c.part = o.part; changed.push("part notes"); }
      if (o.populated !== undefined && !!c.dnp === o.populated){
        if (o.populated) delete c.dnp; else c.dnp = true;
        changed.push("population status");
      }
      if (!changed.length) throw new Error("the part already has those settings");
      HCLive.touch("c" + c.id, c.x, c.y);
      return {ref:c.ref, changed};
    },
    set(o){
      const c = HCLive.comp(o.ref);
      if (o.newRef){ if (refExists(o.newRef)) throw new Error(o.newRef + " already exists"); c.ref = o.newRef; registerRef(o.newRef); }
      for (const k of ["value", "part", "rot", "side", "x", "y"]) if (o[k] !== undefined) c[k] = o[k];
      if (o.mod !== undefined){ if (o.mod) c.mod = true; else delete c.mod; }
      if (o.pinNames) for (const p of c.pins) if (o.pinNames[p.num] !== undefined) p.name = String(o.pinNames[p.num]);
      if (o.bom) c.bom = Object.assign(c.bom || {}, o.bom);
      if (o.sym !== undefined) HCLive.setSym(c, o.sym);
      if (o.populated !== undefined){ if (o.populated) delete c.dnp; else c.dnp = true; }
      if (o.fpParams && typeof o.fpParams === "object"){
        if (compEditLocked(c)) throw new Error(c.ref + " is edit-locked");
        const p = { ...c.fpParams, ...o.fpParams };
        for (const k of Object.keys(p)) if (p[k] === null) delete p[k];
        const fp = generateFootprint(c.fpId, p);
        if (!fp || fp.pins.length !== c.pins.length) throw new Error("footprint change would alter the pin count");
        c.fpParams = fp.params || p; c.kicad = o.kicad ?? fp.kicad ?? c.kicad; delete c._fp;
      }
      HCLive.touch("c" + c.id, c.x, c.y);
      return { ref: c.ref };
    },
    delete(o){
      if (o.ref){ const c = HCLive.comp(o.ref); State.components = State.components.filter(x => x !== c); if (typeof schForgetComp === "function") schForgetComp(c.id); }
      else if (o.trace != null) State.traces = State.traces.filter(t => t.id !== o.trace);
      else if (o.via != null) State.vias = State.vias.filter(v => v.id !== o.via);
      else if (o.note != null) State.notes = State.notes.filter(n => n.id !== o.note);
      else throw new Error("delete needs ref, trace, via or note");
      pruneNets();
      return { deleted: o.ref || o.trace || o.via || o.note };
    },
    connect(o){
      const ps = (o.pins || []).map(HCLive.pin);
      if (!ps.length) throw new Error("connect needs pins");
      const id = HCLive.joinNets(ps.map(p => p.pin.netId), o.net);
      for (const p of ps){ p.pin.netId = id; HCLive.touch("c" + p.comp.id, p.pos.x, p.pos.y); }
      return { net: HCLive.netName(id), pins: o.pins };
    },
    rename_net(o){
      const n = findNetByName(o.from);
      if (!n) throw new Error("no net " + o.from);
      if (!renameNet(n.id, o.to)) throw new Error("rename refused");
      return { net: HCLive.netName(n.id) };
    },
    add_trace(o){
      const a = o.from ? HCLive.pin(o.from) : null, b = o.to ? HCLive.pin(o.to) : null;
      const pts = [];
      if (a) pts.push({ x: a.pos.x, y: a.pos.y });
      for (const p of (o.points || o.via || [])) pts.push({ x: +p.x, y: +p.y });
      if (b) pts.push({ x: b.pos.x, y: b.pos.y });
      if (pts.length < 2) throw new Error("trace needs from/to pins and/or ≥2 points");
      const id = HCLive.joinNets([a && a.pin.netId, b && b.pin.netId], o.net);
      if (a) a.pin.netId = id; if (b) b.pin.netId = id;
      const t = { id: nextId(), side: o.side || (a ? a.comp.side : "front"), netId: id, points: pts, width: o.width || State.traceW };
      if (o.mod || (typeof HCMod !== "undefined" && HCMod.on)) t.mod = true;
      State.traces.push(t);
      HCLive.touch("t" + t.id, pts[pts.length >> 1].x, pts[pts.length >> 1].y);
      return { trace: t.id, net: HCLive.netName(id) };
    },
    add_via(o){
      const v = { id: nextId(), x: +o.x, y: +o.y, netId: HCLive.netId(o.net), r: o.r || State.viaR,
                  hole: o.pth ? Math.round(State.viaHole * 1.8) : State.viaHole, kind: o.pth ? "pth" : "via" };
      if (o.mod || (typeof HCMod !== "undefined" && HCMod.on)) v.mod = true;
      State.vias.push(v);
      if (typeof anchorTracesUnderVia === "function") anchorTracesUnderVia(v);
      HCLive.touch("v" + v.id, v.x, v.y);
      return { via: v.id };
    },
    note(o){
      let x = o.x, y = o.y;
      if (o.ref){ const c = HCLive.comp(o.ref); x = c.x + 4 * State.pxPerMm; y = c.y - 4 * State.pxPerMm; }
      const n = { id: nextId(), x, y, text: String(o.text || "").slice(0, 2000), color: o.color || "#ff9df8" };
      State.notes.push(n);
      HCLive.touch("n" + n.id, x, y);
      return { note: n.id };
    },
    async load_photo(o){
      const r = await fetch("/api/photo?path=" + encodeURIComponent(o.path));
      if (!r.ok) throw new Error("photo not found: " + o.path);
      const blob = await r.blob();
      const dataURL = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataURL; });
      const l = addLayerFromImage(img, o.name || o.path.split("/").pop(), dataURL, null);
      if (o.side){ l.side = o.side; l.mirror = o.side === "back"; }
      if (o.opacity != null) l.opacity = o.opacity;
      UI.refreshLayerList(); requestRender();
      return { layer: l.name, side: l.side, w: img.width, h: img.height };
    },
    async autoalign(){
      const { back } = HC.pickLayers(); const id0 = back && back.imgId;
      await HC.autoAlign();
      return { aligned: !!back, baked: !!(back && back.imgId !== id0) };
    },
    async align_landmarks(o){
      const back = HCLive.layerBySide("back"), front = HCLive.layerBySide("front");
      if (!back || !front) throw new Error("need front and back photo layers");
      if ((o.back || []).length !== 4 || (o.front || []).length !== 4) throw new Error("need 4 back + 4 front points (photo px, back photo UNmirrored)");
      Tools.alignPts = [...o.back.map(p => HCLive.imgToWorld(back, p[0], p[1])), ...o.front.map(p => HCLive.imgToWorld(front, p[0], p[1]))];
      Tools.alignLayer = back; Tools.alignReturnId = back.id;
      const id0 = back.imgId;
      applyPointAlign(back);
      for (let i = 0; i < 120 && back.imgId === id0; i++) await HCLive.sleep(250);
      return { baked: back.imgId !== id0 };
    },
    split_net(o){
      const n = State.nets.find(n => n.name === o.net); if (!n) throw new Error("no net " + o.net);
      const before = new Set(State.nets.map(x => x.id));
      const k = splitNetByConnectivity(n.id); pruneNets();
      const made = State.nets.filter(x => !before.has(x.id)).map(x => ({ net: x.name,
        pins: State.components.flatMap(c => c.pins.filter(p => p.netId === x.id).map(p => c.ref + "." + p.num)) }));
      return { islands: k, kept: n.name, made };
    },
    set_trace_points(o){
      const t = State.traces.find(t => t.id === o.trace); if (!t) throw new Error("no trace " + o.trace);
      const cur = t.points.map(q => [Math.round(q.x), Math.round(q.y)]);
      if (o.expect && JSON.stringify(cur) !== JSON.stringify(o.expect)) throw new Error("trace changed: " + JSON.stringify(cur));
      t.points = o.points.map(([x, y]) => ({ x, y }));
      HCLive.touch("t" + t.id, o.points[0][0], o.points[0][1]);
      return { trace: t.id, points: o.points.length };
    },
    // Put back the exact pixels a layer's alignment was made for (keeps tx/ty/scale/warp).
    // Guarded: refuses unless the layer still has the transform the caller expects.
    async restore_layer_pixels(o){
      const l = (State.layers || []).find(x => x.id === o.id);
      if (!l) throw new Error("no layer with id " + o.id);
      if (o.expect && ["tx","ty","scale","rot"].some(k => Math.abs((l[k] || 0) - o.expect[k]) > 1e-6)) throw new Error("layer transform changed — not restoring");
      if (!/^\/repair\/[\w.-]+\.(jpe?g|png)$/.test(o.url || "")) throw new Error("url must be /repair/<file>");
      const blob = await (await fetch(o.url)).blob();
      const dataURL = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataURL; });
      if (o.w && (img.width !== o.w || img.height !== o.h)) throw new Error(`expected ${o.w}×${o.h}, got ${img.width}×${img.height}`);
      pushUndo("restore photo pixels");
      l.img = img; l.dataURL = dataURL; l.url = null; l.tiles = null; l.imgW = l.imgH = null;
      if (typeof buildLayerTiles === "function") buildLayerTiles(l);
      rememberLayerImage(l);
      l.imageRev = o.imageRev || layerContentRev(dataURL); l.pxW = img.width; l.pxH = img.height; l._pxMismatch = null;
      if (typeof MP !== "undefined" && MP._imgSig) MP._imgSig.delete(l.id);
      if (typeof markImagesDirty === "function") markImagesDirty();
      UI.refreshLayerList(); requestRender();
      return { layer: l.name, w: img.width, h: img.height, imageRev: l.imageRev };
    },
    remove_layer(o){
      const l = (State.layers || []).find(l => (o.name && l.name === o.name) || (!o.name && l.side === o.side));
      if (!l) throw new Error("no such layer");
      State.layers = State.layers.filter(x => x !== l);
      if (typeof markImagesDirty === "function") markImagesDirty();
      UI.refreshLayerList(); requestRender();
      return { removed: l.name };
    },
    scale(o){
      if (!(o.pxPerMm > 0)) throw new Error("pxPerMm > 0 required");
      State.pxPerMm = +o.pxPerMm; return { pxPerMm: State.pxPerMm };
    },
    view(o){
      if (o.fit) zoomToFit();
      if (o.opacity != null){ const l = HCLive.layerBySide(o.side || "back"); if (l){ l.opacity = +o.opacity; l.visible = true; UI.refreshLayerList(); } }
      requestRender(); return { ok: true };
    },
    reload(){   // pick up new fork code: flush autosave, then reload (room rejoins itself)
      setTimeout(async () => {
        let saved = false;
        try { if (typeof autosaveTick === "function"){ await autosaveTick(); await (Autosave.pendingWrite || Promise.resolve()); saved = !Autosave.dirty && !Autosave.error; } } catch(e){}
        window.__hcSafeReload = saved;     // only skip the "leave page?" prompt when the board is safely saved
        location.reload();
      }, 800);
      return { reloading: true };
    },
    chat(o){ HCLive.say(o.text); return { ok: true }; },
    point(o){
      let x = o.x, y = o.y;
      if (o.pin){ const p = HCLive.pin(o.pin); x = p.pos.x; y = p.pos.y; }
      else if (o.ref){ const c = HCLive.comp(o.ref); x = c.x; y = c.y; }
      HCLive.cursor(x, y);
      return { x, y };
    },
  },
  READONLY: new Set(["summary", "footprints", "chat", "point", "view"]),

  say(text){
    text = mpCleanText(text); if (!text) return;
    const m = { t: "chat", from: HCLive.who.id, name: HCLive.who.name, color: HCLive.who.color, text };
    mpChatLine(m.name, m.color, text); mpChatPopup(m.name, m.color, text);
    mpBroadcast(m);
  },
  cursor(x, y){
    if (!isFinite(x) || !isFinite(y)) return;
    const b = activeBoard();
    const m = { t: "cur", from: HCLive.who.id, name: HCLive.who.name, color: HCLive.who.color, x, y,
                side: (typeof mpMySide === "function") ? mpMySide() : undefined, bid: b && b.id };
    mpCursorMsg(m); mpBroadcast(m);
  },

  async runAI(m){
    const results = [];
    const ops = Array.isArray(m.ops) ? m.ops.slice(0, 200) : [];
    const mutates = ops.some(o => o && !HCLive.READONLY.has(o.op));
    const chatEdit = ops.length === 1 && ops[0]?.op === "chat_edit_component";
    HCLive._touched = [];
    if (mutates) pushUndo("AI: " + (m.note || "edit").slice(0, 60));
    for (const o of ops){
      const fn = o && HCLive.OPS[o.op];
      if (!fn){ results.push({ op: o && o.op, ok: false, error: "unknown op" }); continue; }
      try { HCLive.toWorld(o); results.push({ op: o.op, ok: true, result: await fn(o) }); }
      catch(e){ results.push({ op: o.op, ok: false, error: String(e.message || e) }); }
    }
    if (chatEdit && !results[0]?.ok) cancelUndo();
    if (mutates && (!chatEdit || results[0]?.ok)){
      for (const t of HCLive._touched) mpMarkEdit(t.key, HCLive.who);
      const last = HCLive._touched[HCLive._touched.length - 1];
      if (last) HCLive.cursor(last.x, last.y);
      if (m.note && !chatEdit) HCLive.say(m.note);
      if (typeof HCMod !== "undefined") HCMod.refreshBadge();
      UI.refreshNets && UI.refreshNets(); UI.refreshInspector(); markDirty(); requestRender();
      if (typeof schMarkDirty === "function") schMarkDirty();
    }
    if (HCLive.ws && HCLive.ws.readyState === 1)
      HCLive.ws.send(JSON.stringify({ t: "_airesult", id: m.id, results }));
  },

  /* ---------- UI: section at the top of the Live (multiplayer) dialog ---------- */
  injectUI(){
    const shuffle = document.getElementById("btn-shuffle-net-colors");
    if (shuffle) shuffle.onclick = () => {
      if (mpDenied("editNets", "shuffle net colors") || !State.nets.some(n=>!n.protected && !PROTECTED_NET_NAMES.includes(n.name.toUpperCase()))) return;
      pushUndo("Shuffle net colors");
      const n=shuffleNetColors();
      UI.refreshNets(); markDirty(); requestRender();
      UI.toast(`Recolored ${n} nets; wiring unchanged.`);
    };
    const css = document.createElement("style");
    css.textContent = `#btn-mp.hclive-on{ box-shadow: inset 0 -3px 0 #ff3df2; }
      .hclive-box{ border:1px solid #ff3df2; border-radius:6px; padding:8px; margin:6px 0 10px; }
      .hclive-box input{ width:120px; } .hclive-box .muted{ opacity:.75; font-size:12px; margin-top:4px; }`;
    document.head.appendChild(css);
    const dlg = document.getElementById("mp-dialog");
    const form = dlg && (dlg.querySelector("form") || dlg);
    if (!form || document.getElementById("hclive-box")) return;
    const box = document.createElement("div");
    box.className = "hclive-box"; box.id = "hclive-box";
    box.innerHTML = '<b>Studio room</b> — every device on the LAN and Hermes AI, no codes.<br>' +
      'Room <input id="hclive-room" maxlength="40" autocomplete="off"> ' +
      '<button type="button" id="hclive-join">Join</button> <button type="button" id="hclive-leave">Leave</button>' +
      '<div id="hclive-status" class="muted">Not in a room.</div>' +
      '<div class="muted">Hermes edits arrive as “Hermes AI” (magenta cursor, chat line, one undo step each).</div>';
    const h = form.querySelector("h3, h2, header");
    if (h && h.nextSibling) h.parentNode.insertBefore(box, h.nextSibling); else form.prepend(box);
    const inp = box.querySelector("#hclive-room");
    inp.value = localStorage.getItem(HCLive.LS) || "bench";
    box.querySelector("#hclive-join").addEventListener("click", () => HCLive.join(inp.value));
    box.querySelector("#hclive-leave").addEventListener("click", () => HCLive.leave(false));
  },
  install(){
    HCLive.injectUI();
    const mcss = document.createElement("style");
    mcss.textContent = `#hc-mention-pops{position:fixed;top:56px;right:14px;z-index:99998;display:flex;flex-direction:column;gap:6px;max-width:340px}
      .hc-mention-pop{background:#2b1630;border:2px solid #ff3df2;border-radius:8px;padding:8px 10px;color:#eee;font-size:12px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.5)}
      .hc-mention-pop b{display:block;margin-bottom:3px}
      .mp-chat-line.hc-mention{background:rgba(255,61,242,.18);border-left:3px solid #ff3df2}`;
    document.head.appendChild(mcss);
    const ocl = window.mpChatLine;   // highlight lines that mention me (live + history)
    window.mpChatLine = function(name, color, text){
      const r = ocl.apply(this, arguments);
      if (name !== MP.name && HCLive.mentionsMe(text)){ const log = document.getElementById("mp-chat-log"); log && log.lastChild && log.lastChild.classList.add("hc-mention"); }
      return r;
    };
    document.addEventListener("visibilitychange", () => { if (!document.hidden){ HCLive._unread = 0; document.title = HCLive._title; } });
    const jb = document.getElementById("hclive-join");
    if (jb) jb.addEventListener("click", () => HCLive.askNotifyPermission());
    const ci = document.getElementById("mp-chat-in");
    if (ci && !ci.placeholder.includes("@")) ci.placeholder = "Message — @name notifies, @hermes asks the AI, ↑ recalls";
    HCLive.wireChatRecall(ci);
    const ol = window.mpLeave;   // upstream "Leave" also leaves the room
    window.mpLeave = function(){ const r = ol.apply(this, arguments); if (HCLive.ws) HCLive.leave(false); return r; };
    const room = localStorage.getItem(HCLive.LS);
    if (room) setTimeout(() => HCLive.join(room), 1500);   // rejoin after reload
  },
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => HCLive.install());
else HCLive.install();
