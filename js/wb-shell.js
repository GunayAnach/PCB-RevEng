/* ===== wb-shell.js — WorkBenchy shell: brand, section tabs with sliding indicator,
   smooth section transitions and the Hermes connector (status chip + sign-in dialog). ===== */
"use strict";
const WBShell = {
  PANES: { visual: "main", schematic: "schematic-pane", bom: "bom-pane", nets: "nets-pane",
           projects: "projects-pane", "3d": "pcb3d-pane", donor: "donor-pane" },

  brand(){
    const a = document.querySelector("#project-actions .brand"); if (!a) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "brand"; b.title = "WorkBenchy · Donor Search home";
    b.innerHTML = '<img src="images/workbenchy-64.png" alt=""><b style="font-weight:inherit">Work<span>Benchy</span></b>';
    b.addEventListener("click", () => EditorTabs.show("donor"));
    a.replaceWith(b);
  },

  tabs(){
    const tabs = [...document.querySelectorAll("#editor-tabs > .ed-tab")]; if (!tabs.length) return;
    const wrap = document.createElement("div"); wrap.className = "wb-tabs"; wrap.setAttribute("role", "tablist");
    tabs[0].before(wrap);
    const ink = document.createElement("span"); ink.className = "wb-tab-ink"; wrap.append(ink);
    for (const t of tabs){ t.setAttribute("role", "tab"); wrap.append(t); }
    this.ink = ink; this.wrap = wrap;
    new ResizeObserver(() => this.moveInk(true)).observe(wrap);
    this.moveInk(true);
  },
  moveInk(instant){
    const a = this.wrap && this.wrap.querySelector(".ed-tab.active");
    if (!a || !a.offsetParent){ if (this.ink) this.ink.style.opacity = 0; return; }
    const ink = this.ink;
    if (instant) ink.style.transition = "none";
    ink.style.opacity = 1; ink.style.left = a.offsetLeft + "px"; ink.style.width = a.offsetWidth + "px";
    if (instant) requestAnimationFrame(() => { ink.style.transition = ""; });
  },

  transitions(){
    const show = EditorTabs.show;
    EditorTabs.show = (name, ...rest) => {
      const before = EditorTabs.current;
      const r = show.call(EditorTabs, name, ...rest);
      const now = EditorTabs.current;
      document.querySelectorAll("#editor-tabs .ed-tab").forEach(t => t.setAttribute("aria-selected", t.classList.contains("active")));
      this.moveInk(false);
      if (now !== before){
        const pane = document.getElementById(this.PANES[now]);
        if (pane){ pane.classList.remove("wb-enter"); void pane.offsetWidth; pane.classList.add("wb-enter");
          pane.addEventListener("animationend", () => pane.classList.remove("wb-enter"), { once: true }); }
      }
      return r;
    };
  },

  /* ---------- Hermes connector ---------- */
  async hermesStatus(check){
    try { const r = await fetch("api/hermes" + (check ? "?check=1" : "")); this.h = await r.json(); }
    catch(e){ this.h = { connected: false, detail: "WorkBenchy server unreachable" }; }
    const chip = document.getElementById("wb-hermes");
    if (chip){
      chip.classList.toggle("on", !!this.h.connected); chip.classList.toggle("off", this.h.connected === false);
      chip.querySelector(".lbl").textContent = this.h.connected ? (this.h.name || "Hermes") : "Hermes offline";
      chip.title = (this.h.connected ? "Connected to " : "Not connected: ") + (this.h.detail || "") + (this.h.base ? "\n" + this.h.base : "") + "\nClick to change the Hermes connection";
    }
    return this.h;
  },
  hermesUI(){
    const bar = document.getElementById("editor-tabs"); if (!bar) return;
    bar.insertAdjacentHTML("beforeend", '<button type="button" id="wb-hermes" title="Hermes agent connection"><span class="dot"></span><span class="lbl">Hermes</span></button>');
    document.body.insertAdjacentHTML("beforeend",
      '<dialog id="wb-hermes-dlg"><form method="dialog">' +
      '<div class="wbh-head"><img src="images/workbenchy-64.png" alt="" width="26" height="26" style="border-radius:6px;background:#fff">Connect to Hermes</div>' +
      '<div class="wbh-body">' +
      '<div class="wbh-note">WorkBenchy sends AI requests (room @hermes, AI tools) to a Hermes agent. The key is kept on the WorkBenchy server and never comes back to a browser.</div>' +
      '<div id="wbh-status" class="wbh-status">Checking…</div>' +
      '<label title="Display name for this connection">Name<input id="wbh-name" placeholder="Hermes (Studio)"></label>' +
      '<label title="Hermes API server address, OpenAI compatible. /v1 is added if missing.">Hermes address<input id="wbh-base" placeholder="http://192.168.2.170:8642/v1" autocomplete="off"></label>' +
      '<label title="Hermes API_SERVER_KEY. Leave empty to keep the stored key.">API key<input id="wbh-key" type="password" placeholder="•••••• (stored: keep)" autocomplete="new-password"></label>' +
      '<label title="Model name the Hermes API server answers to">Model<input id="wbh-model" list="wbh-models" placeholder="hermes-agent"><datalist id="wbh-models"></datalist></label>' +
      '</div><div class="wbh-foot">' +
      '<button type="button" id="wbh-reset" title="Forget the saved connection and use the container defaults">Use defaults</button>' +
      '<button type="button" id="wbh-test" title="Check the connection without saving">Test</button>' +
      '<button value="cancel" title="Close without saving">Close</button>' +
      '<button type="button" id="wbh-save" class="primary" title="Save and connect">Save &amp; connect</button>' +
      '</div></form></dialog>');
    const dlg = document.getElementById("wb-hermes-dlg"), $ = id => document.getElementById(id);
    const paint = h => {
      const st = $("wbh-status");
      st.className = "wbh-status " + (h.connected ? "ok" : "bad");
      st.textContent = (h.connected ? "✓ Connected" : "✗ " + (h.detail || "Not connected")) + (h.base ? " · " + h.base : "") +
        (h.source === "environment" ? " (container default)" : h.source === "saved" ? " (saved here)" : "") + (h.keySet ? " · key stored" : " · no key");
      $("wbh-models").innerHTML = (h.models || []).map(m => '<option value="' + String(m).replace(/"/g, "&quot;") + '">').join("");
    };
    $("wb-hermes").addEventListener("click", async () => {
      dlg.showModal(); $("wbh-status").textContent = "Checking…"; $("wbh-status").className = "wbh-status";
      const h = await this.hermesStatus(true);
      $("wbh-name").value = h.name || ""; $("wbh-base").value = h.base || ""; $("wbh-model").value = h.model || ""; $("wbh-key").value = "";
      paint(h);
    });
    const put = async body => {
      $("wbh-status").textContent = "Connecting…"; $("wbh-status").className = "wbh-status";
      try {
        const r = await fetch("api/hermes", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const h = await r.json(); if (!r.ok) throw new Error(h.detail || r.status);
        this.h = h; paint(h); this.hermesStatus(false); $("wbh-key").value = "";
        if (h.connected) UI.toast("Hermes connected: " + (h.name || h.base));
      } catch(e){ $("wbh-status").className = "wbh-status bad"; $("wbh-status").textContent = "✗ " + e.message; }
    };
    $("wbh-save").addEventListener("click", () => put({ name: $("wbh-name").value, base: $("wbh-base").value, model: $("wbh-model").value, key: $("wbh-key").value }));
    $("wbh-test").addEventListener("click", async () => paint(await this.hermesStatus(true)));
    $("wbh-reset").addEventListener("click", () => { if (confirm("Forget the saved Hermes connection and use the container defaults?")) put({ reset: true }); });
    this.hermesStatus(true);
    setInterval(() => { if (document.visibilityState === "visible") this.hermesStatus(true); }, 60000);
  },

  install(){
    try { this.brand(); this.tabs(); this.transitions(); this.hermesUI(); }
    catch(e){ console.error("wb-shell", e); }
    // ?view=donor (back links, bookmarks) must win over the session restore, which lands on Visual
    try {
      const v = new URLSearchParams(location.search).get("view");
      if (v && this.PANES[v]) {
        // slower hosts finish restoring the last session later: keep re-asserting for ~10 s
        // unless the user picks a tab themselves
        let userPicked = false, n = 0;
        document.getElementById("editor-tabs").addEventListener("click", e => { if (e.isTrusted && e.target.closest(".ed-tab")) userPicked = true; }, true);
        const again = () => { if (userPicked) return; if (EditorTabs.current !== v) EditorTabs.show(v); if (++n < 20) setTimeout(again, 500); };
        again();
      }
    }
    catch(e){ console.error("wb-shell", e); }
  },
};
window.addEventListener("load", () => setTimeout(() => WBShell.install(), 30));
