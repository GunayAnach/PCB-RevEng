/* WorkBenchy board inspector: FlexBV-style boardview (butterfly), schematic cross-probe,
   folder photo overlay (4-point skew), and boxes / part notes saved to the board folder.
   Net lines are logical (ratsnest), never copper: boardview files carry no routing. */
(() => {
  const tokens = text => String(text).toUpperCase().match(/[+-]?[A-Z0-9_$.][A-Z0-9_$.+\-]*/g) || [];
  const matches = (text, query) => tokens(text).includes(String(query).trim().toUpperCase());
  const knownAtText = (text, names) => {
    const found = [...new Set(tokens(text).filter(t => names.has(t)))];
    return found.length === 1 ? found[0] : null;
  };
  const same = (a, b) => a != null && b != null && String(a) === String(b);
  const netKey = p => p.netId != null ? `id:${p.netId}` : p.net || null;
  const netLabel = p => p.net || `Unnamed net #${p.netId}`;
  const namedNetGroups = (pads, query) => {
    const groups = new Map(), q = String(query).trim().toUpperCase();
    for (const p of pads) if (p.net && String(p.net).toUpperCase() === q && !groups.has(netKey(p))) groups.set(netKey(p), p);
    return [...groups.values()];
  };
  const links = (pads, selected, net) => {
    if (net == null || net === '') return [];
    const group = pads.filter(p => same(netKey(p), net));
    const anchor = group.includes(selected) ? selected : group[0];
    return group.filter(p => p !== anchor).map(p => [anchor, p]);
  };
  // minimum spanning tree over a net's pads (Prim, O(n²)): FlexBV-like ratsnest
  const mst = list => {
    const n = list.length, edges = [];
    if (n < 2) return edges;
    const inT = new Uint8Array(n), best = new Float64Array(n).fill(Infinity), from = new Int32Array(n).fill(-1);
    best[0] = 0;
    for (let k = 0; k < n; k++) {
      let u = -1, bv = Infinity;
      for (let i = 0; i < n; i++) if (!inT[i] && best[i] < bv) { bv = best[i]; u = i; }
      if (u < 0) break;
      inT[u] = 1; if (from[u] >= 0) edges.push([list[from[u]], list[u]]);
      const a = list[u];
      for (let i = 0; i < n; i++) if (!inT[i]) {
        const d = (list[i].x - a.x) ** 2 + (list[i].y - a.y) ** 2;
        if (d < best[i]) { best[i] = d; from[i] = u; }
      }
    }
    return edges;
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { tokens, matches, links, knownAtText, namedNetGroups, mst };
    return;
  }

  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search), board = params.get('board');
  const embedded = params.get('embed') === '1';
  if (embedded) document.body.classList.add('embedded');
  const donorUrl = new URL('./', location.href); donorUrl.searchParams.set('view', 'donor');
  if (board) donorUrl.searchParams.set('board', board);
  $('back-to-donor').href = donorUrl.href;
  const api = (kind, file) => {
    const q = new URLSearchParams({ board });
    if (file) q.set('file', file);
    return new URL(`api/donor/inspect/${kind}?${q}`, document.baseURI).href;
  };
  const fileUrl = (path, max) => new URL('api/donor/file?' + new URLSearchParams({ board, path, ...(max ? { max } : {}) }), document.baseURI).href;
  async function json(url, opts) {
    const res = await fetch(url, opts);
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof out.detail === 'string' ? out.detail : `HTTP ${res.status}`);
    return out;
  }
  const cap = s => String(s ?? '').toUpperCase();
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const valid = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const sideOf = p => ({ front: 'top', back: 'bottom', both: 'both', through: 'both', top: 'top', bottom: 'bottom' })[String(p.side || '').toLowerCase()] || 'top';
  const GND = /^(GND|VSS|PGND|AGND|DGND|SGND|CGND|EGND|GND_|GROUND)/i, NC = /^(NC|N\/C|UNCONNECTED|NOCONN|NC_)/i;

  /* ---------------- state ---------------- */
  const canvas = $('board'), ctx = canvas.getContext('2d');
  let model = null, pads = [], comps = [], compByRef = new Map(), padNets = new Map(), names = new Set();
  let outline = [], segments = [], extent = null, photoOnly = false;
  let sel = { pad: null, ref: null, net: null, side: 'top' }, netEdges = null, netEdgesKey = null;
  let camera = { x: 0, y: 0, scale: 1 }, drag = null, hover = null;
  let notes = { version: 1, photos: {}, boxes: [], parts: {} }, notesTimer = 0;
  let boxMode = false, boxDrag = null, card = null;
  const photos = { top: null, bottom: null };
  let align = null, boardRevision = 0;

  const palettes = {
    flex: { bg: '#07090b', board: '#0d1712', edge: '#d9b44a', part: '#8b97a3', partSel: '#ffffff', body: 'rgba(120,135,150,0.10)',
      pad: '#c8a23a', padB: '#b48a2c', gnd: '#5a646c', nc: '#3a3f44', pin1: '#ff3d6e', net: '#00e5ff', netLine: '#00e5ff', partPads: '#ffffff', text: '#d9dee4', textDim: '#7d8892', box: '#ffb648' },
    contrast: { bg: '#000', board: '#101015', edge: '#fff', part: '#c7d0ff', partSel: '#fff', body: 'rgba(200,210,255,0.08)',
      pad: '#ffd84d', padB: '#ffc21a', gnd: '#777', nc: '#444', pin1: '#ff2bd6', net: '#3dff8b', netLine: '#3dff8b', partPads: '#fff', text: '#fff', textDim: '#aaa', box: '#ff9a2e' },
    light: { bg: '#e9edf0', board: '#d4e8d0', edge: '#5a4a10', part: '#3b4a55', partSel: '#000', body: 'rgba(30,50,60,0.06)',
      pad: '#a97c00', padB: '#8f6a00', gnd: '#7b858c', nc: '#b4bbc0', pin1: '#d4004f', net: '#0063d6', netLine: '#0063d6', partPads: '#000', text: '#13212b', textDim: '#5b6a74', box: '#d26a00' },
  };
  const pal = () => palettes[$('palette').value] || palettes.flex;
  const view = () => $('side').value;

  /* ---------------- geometry ---------------- */
  function panes() {
    const w = canvas.clientWidth;
    if (view() === 'both') return [{ side: 'top', left: 0, width: w / 2, mirror: 1 }, { side: 'bottom', left: w / 2, width: w / 2, mirror: -1 }];
    const b = view() === 'bottom'; return [{ side: b ? 'bottom' : 'top', left: 0, width: w, mirror: b ? -1 : 1 }];
  }
  const paneAt = x => panes().find(p => x < p.left + p.width) || panes().at(-1);
  const point = (x, y, v) => [v.left + v.width / 2 + (x - camera.x) * camera.scale * v.mirror, canvas.clientHeight / 2 + (y - camera.y) * camera.scale];
  const worldAt = (sx, sy, v) => [camera.x + (sx - v.left - v.width / 2) / (camera.scale * v.mirror), camera.y + (sy - canvas.clientHeight / 2) / camera.scale];
  const onSide = (p, s) => p.side === s || p.side === 'both';
  function fit(b = extent) {
    if (!b || !canvas.clientWidth) return draw();
    const [x1, y1, x2, y2] = b, pw = panes()[0].width;
    camera = { x: (x1 + x2) / 2, y: (y1 + y2) / 2, scale: Math.max(1e-5, Math.min((pw - 24) / Math.max(1, x2 - x1), (canvas.clientHeight - 24) / Math.max(1, y2 - y1))) };
    draw();
  }
  function fitPads(list) {
    if (!list.length) return;
    if (view() !== 'both' && list.some(p => !onSide(p, view()))) $('side').value = 'both';
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of list) { b[0] = Math.min(b[0], p.x - p.r); b[1] = Math.min(b[1], p.y - p.r); b[2] = Math.max(b[2], p.x + p.r); b[3] = Math.max(b[3], p.y + p.r); }
    const m = Math.max(40, (b[2] - b[0] + b[3] - b[1]) * 0.15);
    fit([b[0] - m, b[1] - m, b[2] + m, b[3] + m]);
  }
  function centerOn(c) {
    if (view() !== 'both' && !onSide(c, view())) $('side').value = c.side === 'bottom' ? 'bottom' : 'top';
    const [x1, y1, x2, y2] = c.b, pw = panes()[0].width;
    camera.x = (x1 + x2) / 2; camera.y = (y1 + y2) / 2;
    const want = Math.min(pw / Math.max(1, (x2 - x1) * 8), canvas.clientHeight / Math.max(1, (y2 - y1) * 8));
    const full = extent ? Math.min(pw / Math.max(1, extent[2] - extent[0]), canvas.clientHeight / Math.max(1, extent[3] - extent[1])) : want;
    camera.scale = Math.max(full * 2.5, Math.min(want, full * 40));
  }

  /* ---------------- model ---------------- */
  function normalize(data) {
    const fy = data.yUp || data.format === 'brd2' ? -1 : 1;   // boardview files are CAD y-up (OpenBoardView draws -y)
    pads = (data.pads || []).filter(valid).map(p => ({ ...p, y: p.y * fy, side: sideOf(p), r: Number(p.r) > 0 ? Number(p.r) : 0 }));
    outline = (data.outline || []).map(q => Array.isArray(q) ? [q[0], q[1] * fy] : [q.x, q.y * fy]).filter(q => q.every(Number.isFinite));
    segments = (data.segments || []).filter(s => s.length === 4 && s.every(Number.isFinite)).map(s => [s[0], s[1] * fy, s[2], s[3] * fy]);
    const byRef = new Map();
    for (const p of pads) {
      if (!p.ref) continue;
      let c = byRef.get(p.ref);
      if (!c) { c = { ref: p.ref, side: p.side, pads: [], mfg: null }; byRef.set(p.ref, c); }
      c.pads.push(p); p.comp = c;
    }
    for (const c of data.components || []) {
      const k = byRef.get(c.ref); if (!k) continue;
      if (c.side) k.side = sideOf(c); k.mfg = c.mfg || null; k.mount = c.mount || null;
    }
    for (const c of byRef.values()) {
      const P = c.pads;
      if (c.side === 'both') c.side = P.some(p => p.side === 'top') ? 'top' : P.some(p => p.side === 'bottom') ? 'bottom' : 'top';
      let minD = Infinity;
      if (P.length > 1) {
        const S = P.length > 300 ? P.slice().sort((a, b) => a.x - b.x) : P;
        for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length && (P.length <= 300 || j < i + 24); j++) {
          const d = Math.hypot(S[i].x - S[j].x, S[i].y - S[j].y); if (d > 0 && d < minD) minD = d;
        }
      }
      const est = Number.isFinite(minD) ? Math.max(2.5, Math.min(40, minD * 0.36)) : 14;
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const p of P) {
        if (!p.r) p.r = est;
        x1 = Math.min(x1, p.x - p.r); y1 = Math.min(y1, p.y - p.r); x2 = Math.max(x2, p.x + p.r); y2 = Math.max(y2, p.y + p.r);
      }
      const m = Math.max(2, Math.min(x2 - x1, y2 - y1) * 0.12);
      c.b = [x1 - m, y1 - m, x2 + m, y2 + m];
      c.pin1 = P.find(p => p.pin1) || null; c.pin1Real = Boolean(c.pin1);
      if (!c.pin1 && P.length >= 3) c.pin1 = P.find(p => p.ordinalFirst) || P[0];
    }
    comps = [...byRef.values()];
    compByRef = new Map(comps.map(c => [cap(c.ref), c]));
    padNets = new Map(); names = new Set();
    for (const p of pads) {
      const k = netKey(p); p.kind = !p.net ? 'nc' : GND.test(p.net) ? 'gnd' : NC.test(p.net) ? 'nc' : 'sig';
      if (p.ref) names.add(cap(p.ref));
      if (p.net) names.add(cap(p.net));
      if (k != null) { if (!padNets.has(k)) padNets.set(k, []); padNets.get(k).push(p); }
    }
    extent = null;
    const grow = (x, y) => { if (!extent) extent = [x, y, x, y]; else { extent[0] = Math.min(extent[0], x); extent[1] = Math.min(extent[1], y); extent[2] = Math.max(extent[2], x); extent[3] = Math.max(extent[3], y); } };
    for (const q of outline) grow(q[0], q[1]);
    for (const s of segments) { grow(s[0], s[1]); grow(s[2], s[3]); }
    if (!extent) for (const c of comps) { grow(c.b[0], c.b[1]); grow(c.b[2], c.b[3]); }
  }

  /* ---------------- drawing ---------------- */
  let raf = 0;
  const draw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); };
  function paint() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const d = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) { canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); }
    ctx.setTransform(d, 0, 0, d, 0, 0);
    const P = pal(), z = camera.scale, views = panes();
    ctx.fillStyle = P.bg; ctx.fillRect(0, 0, w, h);
    const selNetPads = sel.net != null ? padNets.get(sel.net) || [] : [];
    const selComp = sel.ref ? compByRef.get(sel.ref) : null;
    const showPhoto = $('photo-show').checked;
    for (const v of views) {
      ctx.save(); ctx.beginPath(); ctx.rect(v.left, 0, v.width, h); ctx.clip();
      const vis = (sx, sy, r) => sx + r >= v.left && sx - r <= v.left + v.width && sy + r >= 0 && sy - r <= h;
      // board
      if (outline.length >= 3) {
        ctx.beginPath(); outline.forEach((q, i) => { const [sx, sy] = point(q[0], q[1], v); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); }); ctx.closePath();
        ctx.fillStyle = P.board; ctx.fill(); ctx.lineWidth = 1.6; ctx.strokeStyle = P.edge; ctx.stroke();
      } else if (segments.length && extent) {
        const a = point(extent[0], extent[1], v), b = point(extent[2], extent[3], v);
        ctx.fillStyle = P.board; ctx.fillRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
      }
      if (segments.length) {
        ctx.beginPath(); for (const s of segments) { ctx.moveTo(...point(s[0], s[1], v)); ctx.lineTo(...point(s[2], s[3], v)); }
        ctx.lineWidth = 1.6; ctx.strokeStyle = P.edge; ctx.stroke();
      }
      if (showPhoto) drawPhoto(v);
      // parts
      for (const c of comps) {
        if (c.side !== v.side) continue;
        const a = point(c.b[0], c.b[1], v), b = point(c.b[2], c.b[3], v);
        const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), rw = Math.abs(a[0] - b[0]), rh = Math.abs(a[1] - b[1]);
        if (x + rw < v.left || x > v.left + v.width || y + rh < 0 || y > h || (rw < 1.5 && rh < 1.5)) continue;
        const isSel = c === selComp, noted = notes.parts[cap(c.ref)];
        ctx.fillStyle = isSel ? 'rgba(255,255,255,0.14)' : P.body; ctx.fillRect(x, y, rw, rh);
        ctx.lineWidth = isSel ? 2 : 1; ctx.strokeStyle = isSel ? P.partSel : noted ? P.box : P.part; ctx.strokeRect(x + .5, y + .5, rw, rh);
        if (c.pin1 && c.pads.length >= 3 && rw > 8 && rh > 8) {           // pin-1 corner notch
          const [px, py] = point(c.pin1.x, c.pin1.y, v), cx = px < x + rw / 2 ? x : x + rw, cy = py < y + rh / 2 ? y : y + rh;
          const s = Math.max(4, Math.min(12, Math.min(rw, rh) * 0.22)), dx = cx === x ? 1 : -1, dy = cy === y ? 1 : -1;
          ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + s * dx, cy); ctx.lineTo(cx, cy + s * dy); ctx.closePath();
          ctx.fillStyle = c.pin1Real ? P.pin1 : P.textDim; ctx.fill();
        }
      }
      // pads
      for (const p of pads) {
        if (!onSide(p, v.side)) continue;
        const onNet = sel.net != null && same(netKey(p), sel.net);
        const [sx, sy] = point(p.x, p.y, v), r = p.r * z;
        if (r < 0.6 && !onNet) continue;
        if (!vis(sx, sy, r + 2)) continue;
        const ofPart = selComp && p.comp === selComp;
        const isPin1 = p.comp && p.comp.pin1 === p && p.comp.pads.length >= 3;
        ctx.fillStyle = p === sel.pad ? '#fff' : onNet ? P.net : ofPart ? P.partPads : isPin1 ? P.pin1 : p.kind === 'gnd' ? P.gnd : p.kind === 'nc' ? P.nc : p.side === 'both' ? P.padB : P.pad;
        const rr = Math.max(onNet ? 2.2 : 0.8, r);
        if (isPin1 || rr < 1.6) ctx.fillRect(sx - rr, sy - rr, rr * 2, rr * 2);
        else { ctx.beginPath(); ctx.arc(sx, sy, rr, 0, Math.PI * 2); ctx.fill(); }
        if (p.side === 'both' && rr > 4) { ctx.beginPath(); ctx.arc(sx, sy, rr * 0.38, 0, Math.PI * 2); ctx.fillStyle = P.bg; ctx.fill(); }
        if (rr > 9) {                                                  // pin numbers when zoomed in
          const t = p.name || p.pin; if (t) { ctx.font = `${Math.min(14, rr * 0.8)}px system-ui`; ctx.fillStyle = P.bg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(t, sx, sy); }
        }
      }
      // ratsnest (logical net lines) in both panes; dashed where the other pad is on the other side
      if ($('show-lines').checked && selNetPads.length > 1) {
        const E = edgesFor(sel.net, selNetPads);
        for (const dashed of [false, true]) {
          ctx.beginPath();
          for (const [a, b] of E) {
            const ia = onSide(a, v.side), ib = onSide(b, v.side);
            if (!ia && !ib) continue;
            if ((ia && ib) === dashed) continue;
            ctx.moveTo(...point(a.x, a.y, v)); ctx.lineTo(...point(b.x, b.y, v));
          }
          ctx.setLineDash(dashed ? [4, 4] : []); ctx.lineWidth = dashed ? 1 : 1.6; ctx.strokeStyle = P.netLine; ctx.globalAlpha = dashed ? 0.6 : 0.9; ctx.stroke(); ctx.globalAlpha = 1; ctx.setLineDash([]);
        }
        for (const p of selNetPads) if (!onSide(p, v.side)) {                 // ghosts of other-side pads
          const [sx, sy] = point(p.x, p.y, v); if (!vis(sx, sy, 6)) continue;
          ctx.beginPath(); ctx.arc(sx, sy, Math.max(2.5, p.r * z), 0, Math.PI * 2); ctx.lineWidth = 1; ctx.strokeStyle = P.net; ctx.stroke();
        }
      }
      // part labels (FlexBV style: inside the outline, scaled to fit)
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const c of comps) {
        if (c.side !== v.side) continue;
        const a = point(c.b[0], c.b[1], v), b = point(c.b[2], c.b[3], v);
        const rw = Math.abs(a[0] - b[0]), rh = Math.abs(a[1] - b[1]), cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
        if (cx < v.left - rw || cx > v.left + v.width + rw || cy < -rh || cy > h + rh) continue;
        const tall = rh > rw * 1.3, L = Math.max(rw, rh), S = Math.min(rw, rh), n = c.ref.length;
        let f = Math.min(S * 0.62, L / (n * 0.62), 40);
        const isSel = c === selComp;
        if (f < 6.5 && !isSel) continue;
        f = Math.max(f, isSel ? 11 : f);
        ctx.font = `600 ${f}px system-ui`; ctx.fillStyle = isSel ? P.partSel : P.text;
        const mark = notes.parts[cap(c.ref)]?.marking;
        ctx.save(); ctx.translate(cx, cy); if (tall) ctx.rotate(-Math.PI / 2);
        if (isSel && f <= 11) { ctx.fillStyle = P.bg; const tw = ctx.measureText(c.ref).width; ctx.fillRect(-tw / 2 - 2, -f / 2 - 1, tw + 4, f + 2); ctx.fillStyle = P.partSel; }
        ctx.fillText(c.ref, 0, mark && f > 12 ? -f * 0.35 : 0);
        if (mark && f > 12) { ctx.font = `${f * 0.55}px system-ui`; ctx.fillStyle = P.box; ctx.fillText(mark, 0, f * 0.45); }
        ctx.restore();
      }
      // boxes from the notes file
      for (const bx of notes.boxes) {
        if (bx.side !== v.side) continue;
        const a = point(bx.rect[0], bx.rect[1], v), b = point(bx.rect[2], bx.rect[3], v);
        const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), rw = Math.abs(a[0] - b[0]), rh = Math.abs(a[1] - b[1]);
        ctx.setLineDash([5, 3]); ctx.lineWidth = bx === hover ? 2.4 : 1.6; ctx.strokeStyle = P.box; ctx.strokeRect(x, y, rw, rh); ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(255,182,72,0.10)'; ctx.fillRect(x, y, rw, rh);
        ctx.font = '600 12px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillStyle = P.box;
        ctx.fillText(bx.ref + (bx.marking ? ' ' + bx.marking : ''), x, y - 2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      }
      if (boxDrag && boxDrag.v.side === v.side && boxDrag.b) {
        const a = point(...boxDrag.a, v), b = point(...boxDrag.b, v);
        ctx.setLineDash([4, 3]); ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.strokeRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])); ctx.setLineDash([]);
      }
      if (align && align.side === v.side) align.board.forEach(([x, y], i) => {
        const [sx, sy] = point(x, y, v); ctx.beginPath(); ctx.arc(sx, sy, 8, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
        ctx.fillStyle = '#111'; ctx.font = 'bold 11px system-ui'; ctx.fillText(String(i + 1), sx, sy + 1);
      });
      ctx.restore();
      // pane title
      ctx.font = 'bold 11px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      const title = v.side === 'top' ? 'TOP' : 'BOTTOM · mirrored';
      ctx.fillStyle = P.bg; ctx.globalAlpha = .7; ctx.fillRect(v.left + 4, 4, ctx.measureText(title).width + 10, 16); ctx.globalAlpha = 1;
      ctx.fillStyle = P.textDim; ctx.fillText(title, v.left + 9, 7);
      if (v.left) { ctx.strokeStyle = P.part; ctx.globalAlpha = .5; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(v.left + .5, 0); ctx.lineTo(v.left + .5, h); ctx.stroke(); ctx.globalAlpha = 1; }
    }
    if (hover && hover.ref && hover.at && !boxDrag) {                       // hover tooltip
      const t = hover.pin != null ? `${hover.ref}.${hover.name || hover.pin}  ${hover.net || ''}` : `${hover.ref}${hover.mfg ? '  ' + hover.mfg : ''}`;
      ctx.font = '12px system-ui'; const tw = ctx.measureText(t).width + 10, [mx, my] = hover.at;
      const x = Math.min(w - tw - 4, mx + 14), y = Math.min(h - 22, my + 14);
      ctx.fillStyle = 'rgba(0,0,0,.82)'; ctx.fillRect(x, y, tw, 19); ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(t, x + 5, y + 10);
    }
  }
  function edgesFor(key, list) {
    if (netEdgesKey === key) return netEdges;
    netEdgesKey = key; netEdges = list.length > 3000 ? [] : mst(list);
    return netEdges;
  }
  new ResizeObserver(draw).observe(canvas);

  /* ---------------- photos ---------------- */
  function drawPhoto(v) {
    const p = photos[v.side]; if (!p?.H || !window.HCInspectPhoto) return;
    ctx.save(); ctx.globalAlpha = Number($('photo-opacity').value) / 100;
    try { window.HCInspectPhoto.render(ctx, p.image, p.H, (x, y) => point(x, y, v)); } finally { ctx.restore(); }
  }
  const loadImage = url => new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
  async function loadPhotos() {
    let meta; try { meta = await json(new URL('api/donor/board?board=' + encodeURIComponent(board), document.baseURI).href); } catch (_) { return; }
    let changed = false;
    for (const side of ['top', 'bottom']) {
      const path = meta.photos?.[side];
      if (!path) { if (photos[side]) { photos[side] = null; changed = true; } continue; }
      if (photos[side]?.path === path) continue;
      const image = await loadImage(fileUrl(path, 4096)); if (!image) continue;
      const saved = notes.photos?.[side];
      photos[side] = { image, path, H: saved && saved.path === path ? saved.H : null }; changed = true;
    }
    if (!changed) return;
    if (photoOnly) { photoOnlyModel(); fit(); }
    photoStatus(); draw();
  }
  function photoOnlyModel() {
    const t = photos.top || photos.bottom; if (!t) return;
    const W = t.image.naturalWidth, H = t.image.naturalHeight;
    extent = [0, 0, W, H];
    if (photos.top && !photos.top.H) photos.top.H = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    if (photos.bottom && !photos.bottom.H) {                       // flipped left-right like the board
      const b = photos.bottom.image, sx = W / b.naturalWidth, sy = H / b.naturalHeight;
      photos.bottom.H = [-sx, 0, W, 0, sy, 0, 0, 0, 1];
    }
  }
  function photoStatus(msg) {
    const s = $('photo-side').value, p = photos[s];
    $('photo-align').disabled = $('photo-corners').disabled = !p || Boolean(align);
    $('photo-cancel').disabled = !align; $('photo-reset').disabled = !p?.H;
    $('photo-status').textContent = msg || (!p ? `No ${s} photo in the folder: add one here or with the phone QR in the Donor panel.`
      : p.H ? `${s} photo placed. The opacity slider blends it with the boardview.` : `${s} photo loaded, not aligned yet: Corners (fast) or 4 landmarks (accurate).`);
  }
  function startAlign(mode) {
    const side = $('photo-side').value, p = photos[side]; if (!p || !extent) return;
    if (view() !== 'both' && view() !== side) { $('side').value = side; fit(); }
    align = { side, mode, photo: [], board: [] };
    $('photo-tools').open = true;
    $('photo-image').src = p.image.src; $('photo-reference').hidden = false;
    $('photo-reference').querySelectorAll('.photo-landmark').forEach(x => x.remove());
    photoStatus(mode === 'corners' ? `On the photo, click the board's 4 corners in the order the ${side} pane shows them: top-left, top-right, bottom-right, bottom-left.`
      : `Click 4 well-spread features on the ${side} photo (pads, holes, corners), then the same 4 on the ${side} boardview.`);
  }
  function finishAlign() {
    const a = align, p = photos[a.side];
    try {
      const H = window.HCInspectPhoto.solve(a.photo, a.board);
      if (!H || !window.HCInspectPhoto.canRender(p.image, H)) throw new Error('bad');
      p.H = H; notes.photos[a.side] = { H, path: p.path }; saveNotes();
      endAlign(); photoStatus(`${a.side} photo aligned and saved to the board folder.`);
    } catch (_) { endAlign(); photoStatus('Those points could not be aligned: pick 4 spread-out points in matching order.'); }
  }
  function endAlign() { align = null; $('photo-reference').hidden = true; $('photo-reference').querySelectorAll('.photo-landmark').forEach(x => x.remove()); photoStatus(); draw(); }
  $('photo-image').addEventListener('click', e => {
    if (!align || align.photo.length >= 4) return;
    const img = $('photo-image'), r = img.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    align.photo.push([x * img.naturalWidth, y * img.naturalHeight]);
    const m = document.createElement('span'); m.className = 'photo-landmark'; m.textContent = String(align.photo.length);
    Object.assign(m.style, { left: `${x * 100}%`, top: `${y * 100}%` }); $('photo-reference').append(m);
    if (align.photo.length < 4) return;
    if (align.mode === 'corners') {
      const [x1, y1, x2, y2] = extent, mir = align.side === 'bottom';
      align.board = mir ? [[x2, y1], [x1, y1], [x1, y2], [x2, y2]] : [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
      finishAlign();
    } else { $('photo-reference').hidden = true; photoStatus(`Now click the same 4 points on the ${align.side} boardview, in the same order.`); }
  });
  $('photo-side').addEventListener('change', () => photoStatus());
  $('photo-opacity').addEventListener('input', draw); $('photo-show').addEventListener('change', draw);
  $('photo-align').addEventListener('click', () => startAlign('landmarks'));
  $('photo-corners').addEventListener('click', () => startAlign('corners'));
  $('photo-cancel').addEventListener('click', () => endAlign());
  $('photo-reset').addEventListener('click', () => { const s = $('photo-side').value; if (photos[s]) photos[s].H = null; delete notes.photos[s]; if (photoOnly) photoOnlyModel(); saveNotes(); photoStatus(); draw(); });
  $('photo-file').addEventListener('change', async () => {
    const inp = $('photo-file'), f = inp.files?.[0], side = $('photo-side').value; inp.value = ''; if (!f) return;
    const fd = new FormData(); fd.append('board', board); fd.append('side', side); fd.append('file', f);
    photoStatus(`Uploading the ${side} photo to the board folder…`);
    try { await json(new URL('api/donor/photo', document.baseURI).href, { method: 'POST', body: fd }); photos[side] = null; delete notes.photos[side]; await loadPhotos(); }
    catch (e) { photoStatus('Upload failed: ' + e.message); }
  });

  /* ---------------- notes (boxes, part notes) ---------------- */
  function saveNotes() {
    clearTimeout(notesTimer);
    $('save-state').textContent = 'saving…'; $('save-state').className = '';
    notesTimer = setTimeout(async () => {
      try {
        await json(new URL('api/donor/notes?board=' + encodeURIComponent(board), document.baseURI).href,
          { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...notes, boardview: $('board-file').value || '' }) });
        $('save-state').textContent = 'saved to folder'; $('save-state').className = 'ok';
      } catch (e) { $('save-state').textContent = 'NOT saved: ' + e.message; $('save-state').className = 'err'; }
    }, 600);
  }
  async function loadNotes() {
    try { notes = await json(new URL('api/donor/notes?board=' + encodeURIComponent(board), document.baseURI).href); }
    catch (_) { notes = { version: 1, photos: {}, boxes: [], parts: {} }; }
    notes.photos ||= {}; notes.boxes ||= []; notes.parts ||= {};
  }
  function nextRef(prefix) {
    const used = new Set([...compByRef.keys(), ...notes.boxes.map(b => cap(b.ref))]);
    let n = 1; while (used.has(prefix + n)) n++; return prefix + n;
  }
  let lastPrefix = 'U';
  function openCard({ comp, box, rect, side, at }) {
    closeCard();
    const el = document.createElement('div'); el.id = 'note-card';
    const cur = box || (comp ? notes.parts[cap(comp.ref)] || {} : {});
    const refVal = box ? box.ref : '';
    const sug = nextRef(lastPrefix);
    el.innerHTML = `<div class="nc-h">${comp ? esc(comp.ref) + (comp.mfg ? ` <span>${esc(comp.mfg)}</span>` : '') : box ? 'Box ' + esc(box.ref) : 'New box'}</div>` +
      (comp ? '' : `<label><span>Ref</span><input class="nc-ref" value="${esc(refVal)}" placeholder="${esc(sug)}" title="Designator; empty = ${esc(sug)}; letters only = next free number"></label>`) +
      `<label><span>Marking</span><input class="nc-mark" value="${esc(cur.marking)}" title="As printed on the part; ? for unreadable characters"></label>` +
      `<label><span>MPN</span><input class="nc-mpn" value="${esc(cur.mpn)}" title="Part number, if known"></label>` +
      `<label><span>Package</span><input class="nc-pkg" value="${esc(cur.package)}" list="nc-pkgs" title="e.g. SOT-23-5, 0402, QFN32"></label>` +
      `<label><span>Note</span><input class="nc-note" value="${esc(cur.note)}" title="Function, condition, removed…"></label>` +
      `<datalist id="nc-pkgs">${['0201', '0402', '0603', '0805', '1206', 'SOT-23', 'SOT-23-5', 'SOT-23-6', 'SOT-363', 'SC-70', 'SOD-123', 'SOD-323', 'SOIC-8', 'TSSOP', 'MSOP-8', 'DFN', 'WDFN-8', 'QFN', 'PowerPAK', 'BGA'].map(x => `<option value="${x}">`).join('')}</datalist>` +
      `<div class="nc-foot"><span class="nc-err"></span><span>Enter save · Esc ${box || (comp && notes.parts[cap(comp.ref)]) ? 'close · <a href="#" class="nc-del">delete</a>' : 'cancel'}</span></div>`;
    document.body.append(el);
    el.style.left = Math.max(4, Math.min(innerWidth - 270, at[0] + 12)) + 'px'; el.style.top = Math.max(4, Math.min(innerHeight - 210, at[1] + 12)) + 'px';
    card = { el, comp, box, rect, side };
    const first = el.querySelector(comp || box ? '.nc-mark' : '.nc-ref'); first.focus(); first.select?.();
    el.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); saveCard(); } else if (e.key === 'Escape') { e.preventDefault(); closeCard(); } });
    el.querySelector('.nc-del')?.addEventListener('click', e => {
      e.preventDefault();
      if (box) notes.boxes = notes.boxes.filter(b => b !== box); else delete notes.parts[cap(comp.ref)];
      saveNotes(); closeCard(); draw(); updateInfo();
    });
  }
  function closeCard() { card?.el.remove(); card = null; }
  function saveCard() {
    const { el, comp, box, rect, side } = card, v = s => el.querySelector(s)?.value.trim() || '';
    const e = { marking: v('.nc-mark'), mpn: v('.nc-mpn'), package: v('.nc-pkg'), note: v('.nc-note') };
    if (comp) {
      if (Object.values(e).some(Boolean)) notes.parts[cap(comp.ref)] = e; else delete notes.parts[cap(comp.ref)];
    } else {
      let ref = cap(v('.nc-ref')) || el.querySelector('.nc-ref').placeholder;
      if (/^[A-Z]+$/.test(ref)) ref = nextRef(ref);
      if (!/^[A-Z]+[0-9]+[A-Z0-9_-]*$/.test(ref)) { el.querySelector('.nc-err').textContent = 'Ref like U11'; return; }
      if ((!box || cap(box.ref) !== ref) && (notes.boxes.some(b => cap(b.ref) === ref) || compByRef.has(ref))) { el.querySelector('.nc-err').textContent = ref + ' already exists'; return; }
      lastPrefix = (/^[A-Z]+/.exec(ref) || ['U'])[0];
      if (box) Object.assign(box, e, { ref });
      else notes.boxes.push({ id: Math.random().toString(36).slice(2, 10), ref, ...e, side, rect });
    }
    if (e.marking && e.mpn) fetch(new URL('api/donor/aliases', document.baseURI).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ marking: e.marking.replace(/\s+/g, ''), mpn: e.mpn }) }).catch(() => {});
    saveNotes(); closeCard(); draw(); updateInfo();
  }
  function setBoxMode(on) {
    boxMode = on; $('box-mode').classList.toggle('on', on); canvas.style.cursor = on ? 'crosshair' : 'default';
    $('board-status').textContent = on ? 'Box: drag over a part on either side, type Ref + Marking, Enter. Click a box to edit. Esc or B stops.' : statusText();
  }
  $('box-mode').addEventListener('click', () => setBoxMode(!boxMode));

  /* ---------------- selection + info ---------------- */
  const statusText = () => model ? `${String(model.format || '').toUpperCase()} · ${comps.length} parts · ${pads.length} pins · ${padNets.size} nets` : photoOnly ? 'No readable boardview: the photos are shown instead. Draw boxes over parts (Box / B).' : '';
  function hitPad(sx, sy, v) {
    let best = null, bd = Infinity;
    for (const p of pads) {
      if (!onSide(p, v.side)) continue;
      const [x, y] = point(p.x, p.y, v), d = Math.hypot(sx - x, sy - y), lim = Math.max(5, p.r * camera.scale * 1.15);
      if (d < lim && d < bd) { bd = d; best = p; }
    }
    return best;
  }
  function hitComp(sx, sy, v) {
    const [x, y] = worldAt(sx, sy, v);
    let best = null, ba = Infinity;
    for (const c of comps) if (c.side === v.side && x >= c.b[0] && x <= c.b[2] && y >= c.b[1] && y <= c.b[3]) {
      const a = (c.b[2] - c.b[0]) * (c.b[3] - c.b[1]); if (a < ba) { ba = a; best = c; }
    }
    return best;
  }
  function hitBox(sx, sy, v) {
    const [x, y] = worldAt(sx, sy, v);
    return notes.boxes.filter(b => b.side === v.side && x >= b.rect[0] && x <= b.rect[2] && y >= b.rect[1] && y <= b.rect[3]).at(-1) || null;
  }
  function chip(text, title, fn, cls) { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; if (title) b.title = title; if (cls) b.className = cls; b.addEventListener('click', fn); return b; }
  function updateInfo() {
    const out = [];
    let title = 'Click a part or pin · double-click a part to note its marking · B draws boxes';
    if (sel.net != null) {
      const list = padNets.get(sel.net) || [];
      title = `${netLabel(list[0] || sel.pad || {})} · ${list.length} pins${list.length > 3000 ? ' (lines hidden: very large net)' : ''}`;
      const refs = [...new Set(list.map(p => p.ref))].slice(0, 400);
      for (const r of refs) out.push(chip(r, 'Select ' + r, () => selectComp(compByRef.get(cap(r)), true, true)));
    } else if (sel.ref) {
      const c = compByRef.get(sel.ref), n = notes.parts[sel.ref];
      title = `${c.ref}${c.mfg ? ' · ' + c.mfg : ''}${n?.marking ? ' · marking ' + n.marking : ''}${n?.mpn ? ' · ' + n.mpn : ''} · ${c.pads.length} pins · ${c.side}${c.pin1 && !c.pin1Real && c.pads.length >= 3 ? ' · pin 1 = first in file (grey notch), verify' : ''}`;
      const ps = c.pads.slice().sort((a, b) => String(a.pin).localeCompare(String(b.pin), undefined, { numeric: true }));
      for (const p of ps.slice(0, 600)) out.push(chip(`${p.name || p.pin}: ${p.net || '—'}`, 'Select net ' + (p.net || ''), () => selectPad(p, false, true), p.kind));
    }
    $('net-title').textContent = title; $('pins').replaceChildren(...out);
    $('fit-net').disabled = sel.net == null && !sel.ref;
    if (embedded && parent !== window) {
      const list = sel.net != null ? padNets.get(sel.net) || [] : sel.ref ? compByRef.get(sel.ref)?.pads || [] : [];
      parent.postMessage({ kind: 'wb-inspect-selection', board, ref: String(sel.pad?.ref || sel.ref || ''), pin: String(sel.pad?.pin || ''), net: String(sel.pad?.net || ''), count: list.length }, location.origin);
    }
  }
  function selectPad(p, focus, probe) {
    sel = { pad: p, ref: null, net: netKey(p), side: p.side }; netEdgesKey = null;
    if (focus) fitPads(padNets.get(sel.net) || [p]);
    updateInfo(); draw();
    if (probe) void findPdf([p.net, p.ref].filter(Boolean).map(String), true);
  }
  function selectComp(c, focus, probe) {
    if (!c) return;
    sel = { pad: null, ref: cap(c.ref), net: null, side: c.side };
    if (focus) centerOn(c);
    updateInfo(); draw();
    if (probe) void findPdf([String(c.ref)], true);
  }
  function clearSel() { sel = { pad: null, ref: null, net: null, side: 'top' }; updateInfo(); draw(); }
  function findBoard(query) {
    const q = cap(String(query).trim()); if (!q) return;
    const c = compByRef.get(q);
    const pinM = /^(.+)[.\-](\w+)$/.exec(q), pin = pinM && compByRef.get(pinM[1])?.pads.find(p => cap(p.pin) === pinM[2] || cap(p.name) === pinM[2]);
    const nets = namedNetGroups(pads, q);
    const box = notes.boxes.find(b => cap(b.ref) === q);
    if (pin) selectPad(pin, true, true);
    else if (c) selectComp(c, true, true);
    else if (nets.length) selectPad(nets[0], true, true);
    else if (box) fitBox(box);
    else {
      const hit = Object.entries(notes.parts).find(([, n]) => [n.marking, n.mpn].some(x => x && cap(x).includes(q)));
      if (hit && compByRef.get(hit[0])) selectComp(compByRef.get(hit[0]), true, true);
      else { $('board-status').textContent = `No part, pin or net named ${query} on this board.`; void findPdf([String(query)], true); }
    }
  }
  function fitBox(b) { if (view() !== 'both' && view() !== b.side) $('side').value = b.side; const m = Math.max(40, (b.rect[2] - b.rect[0]) * 3); fit([b.rect[0] - m, b.rect[1] - m, b.rect[2] + m, b.rect[3] + m]); }

  /* ---------------- pointer ---------------- */
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.button !== 1) return;
    closeCard();
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, v = paneAt(sx);
    canvas.setPointerCapture(e.pointerId);
    if (boxMode && e.button === 0 && !align) { boxDrag = { v, a: worldAt(sx, sy, v), b: null, sx, sy }; return; }
    drag = { x: e.clientX, y: e.clientY, dx: 0, dy: 0, ox: camera.x, oy: camera.y, v };
  });
  canvas.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (boxDrag) { boxDrag.b = worldAt(sx, sy, boxDrag.v); draw(); return; }
    if (drag) {
      drag.dx = e.clientX - drag.x; drag.dy = e.clientY - drag.y;
      if (Math.hypot(drag.dx, drag.dy) > 3) { camera.x = drag.ox - drag.dx / camera.scale * drag.v.mirror; camera.y = drag.oy - drag.dy / camera.scale; hover = null; draw(); }
      return;
    }
    const v = paneAt(sx), p = hitPad(sx, sy, v), c = p ? null : hitComp(sx, sy, v);
    const nh = p ? { ref: p.ref, pin: p.pin, name: p.name, net: p.net, at: [sx, sy] } : c ? { ref: c.ref, mfg: c.mfg, at: [sx, sy] } : null;
    if (nh || hover) { hover = nh; draw(); }
  });
  canvas.addEventListener('pointerleave', () => { if (hover) { hover = null; draw(); } });
  canvas.addEventListener('pointerup', e => {
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (boxDrag) {
      const d = boxDrag; boxDrag = null; draw();
      if (Math.hypot(sx - d.sx, sy - d.sy) < 6) { const b = hitBox(sx, sy, d.v); if (b) openCard({ box: b, at: [e.clientX, e.clientY] }); return; }
      const b2 = worldAt(sx, sy, d.v), rect = [Math.min(d.a[0], b2[0]), Math.min(d.a[1], b2[1]), Math.max(d.a[0], b2[0]), Math.max(d.a[1], b2[1])].map(x => Math.round(x * 100) / 100);
      openCard({ rect, side: d.v.side, at: [e.clientX, e.clientY] }); return;
    }
    const prev = drag; drag = null;
    if (!prev || Math.hypot(prev.dx, prev.dy) > 3) return;
    const v = paneAt(sx);
    if (align && align.mode === 'landmarks' && align.photo.length === 4) {
      if (v.side !== align.side) return;
      align.board.push(worldAt(sx, sy, v)); draw();
      if (align.board.length === 4) finishAlign(); else photoStatus(`Board point ${align.board.length}/4 placed. Click the next one.`);
      return;
    }
    const p = hitPad(sx, sy, v);
    if (p) return selectPad(p, false, true);
    const c = hitComp(sx, sy, v);
    if (c) return selectComp(c, false, true);
    const b = hitBox(sx, sy, v);
    if (b) return openCard({ box: b, at: [e.clientX, e.clientY] });
    clearSel();
  });
  canvas.addEventListener('dblclick', e => {
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, v = paneAt(sx);
    const p = hitPad(sx, sy, v), c = p?.comp || hitComp(sx, sy, v); if (c) openCard({ comp: c, at: [e.clientX, e.clientY] });
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, v = paneAt(sx);
    const x = (sx - v.left - v.width / 2) * v.mirror, y = e.clientY - r.top - r.height / 2;
    const old = camera.scale, delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    camera.scale = Math.max(1e-5, Math.min(1000, old * Math.exp(-delta * 0.0018)));
    camera.x += x * (1 / old - 1 / camera.scale); camera.y += y * (1 / old - 1 / camera.scale); draw();
  }, { passive: false });
  $('side').addEventListener('change', () => { try { localStorage.setItem('workbenchy.board.side', view()); } catch (_) {} fit(); });
  $('fit').addEventListener('click', () => fit());
  $('fit-net').addEventListener('click', () => { if (sel.net != null) fitPads(padNets.get(sel.net) || []); else if (sel.ref) { centerOn(compByRef.get(sel.ref)); draw(); } });
  $('show-lines').addEventListener('change', draw);
  try { const s = localStorage.getItem('workbenchy.board.palette2'); if (s in palettes) $('palette').value = s; const sd = localStorage.getItem('workbenchy.board.side'); if (['both', 'top', 'bottom'].includes(sd)) $('side').value = sd; } catch (_) {}
  $('palette').addEventListener('change', () => { try { localStorage.setItem('workbenchy.board.palette2', $('palette').value); } catch (_) {} draw(); });
  $('search').addEventListener('submit', e => { e.preventDefault(); findBoard($('query').value); });

  /* ---------------- keyboard ---------------- */
  function key(e) {
    if (e.target?.closest?.('input,select,textarea,[contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return false;
    const k = e.key;
    if (k === 'ArrowLeft' || k === 'PageUp') { void showPage(pageNo - 1); return true; }
    if (k === 'ArrowRight' || k === 'PageDown') { void showPage(pageNo + 1); return true; }
    if (k === 'b' || k === 'B') { setBoxMode(!boxMode); return true; }
    if (k === 'f' || k === 'F') { fit(); return true; }
    if (k === ' ') { $('side').value = view() === 'both' ? 'top' : view() === 'top' ? 'bottom' : 'both'; fit(); return true; }
    if (k === 'Escape') { if (card) closeCard(); else if (align) endAlign(); else if (boxMode) setBoxMode(false); else clearSel(); return true; }
    if (k === '/') { $('query').focus(); $('query').select(); return true; }
    return false;
  }
  document.addEventListener('keydown', e => { if (!e.defaultPrevented && key(e)) e.preventDefault(); });
  window.addEventListener('message', e => {               // keys typed while the parent page has focus
    if (e.origin !== location.origin || typeof e.data?.kind !== 'string') return;
    if (e.data.kind === 'wb-key' && typeof e.data.key === 'string') key({ key: e.data.key, target: document.body });
    if (e.data.kind === 'wb-find' && typeof e.data.q === 'string') { $('query').value = e.data.q; findBoard(e.data.q); }
  });

  /* ---------------- schematic (pdf.js) ---------------- */
  let pdfjs, pdfTask, pdf = null, pageNo = 1, zoom = 1, renderedZoom = 1, renderTask, pdfMatch = '', pdfRevision = 0, renderRevision = 0, searchRevision = 0, wheelTimer = 0;
  const pdfText = new Map();
  async function textFor(doc, n) {
    if (doc !== pdf) return [];
    if (!pdfText.has(n)) pdfText.set(n, doc.getPage(n).then(p => p.getTextContent()).then(t => t.items.filter(i => typeof i.str === 'string')));
    return pdfText.get(n);
  }
  async function showPage(n, anchor = null, focus = false) {
    const doc = pdf; if (!doc) return; n = Math.max(1, Math.min(doc.numPages, n));
    const revision = ++renderRevision; pageNo = n; $('page').value = `${n} / ${doc.numPages}`;
    $('prev').disabled = n <= 1; $('next').disabled = n >= doc.numPages; renderTask?.cancel();
    try {
      const page = await doc.getPage(n), raw = page.getViewport({ scale: 1 }), d = Math.min(window.devicePixelRatio || 1, 2);
      const fitScale = Math.max(0.15, ($('pdf-scroll').clientWidth - 14) / raw.width);
      const want = zoom * fitScale;
      const actual = Math.min(want, 8192 / (d * Math.max(raw.width, raw.height)), Math.sqrt(24_000_000 / raw.width / raw.height) / d);
      const v = page.getViewport({ scale: actual }), k = want / actual;
      const out = document.createElement('canvas');
      out.width = Math.ceil(v.width * d); out.height = Math.ceil(v.height * d); out.style.width = `${v.width * k}px`; out.style.height = `${v.height * k}px`;
      if (revision !== renderRevision || pdf !== doc) return;
      renderTask = page.render({ canvasContext: out.getContext('2d'), viewport: v, transform: d === 1 ? null : [d, 0, 0, d, 0, 0] });
      const [, items] = await Promise.all([renderTask.promise, textFor(doc, n)]);
      if (revision !== renderRevision || pdf !== doc) return;
      const marks = []; let first = null;
      for (const item of items) {
        const q = knownAtText(item.str, names), active = pdfMatch && matches(item.str, pdfMatch);
        if (!q && !active) continue;
        const tr = pdfjs.Util.transform(v.transform, item.transform), hh = Math.max(6, Math.hypot(tr[2], tr[3]));
        const b = document.createElement(q ? 'button' : 'span');
        if (q) { b.type = 'button'; b.title = `Show ${q} on the board`; b.addEventListener('click', () => { $('query').value = q; findBoard(q); }); }
        b.className = 'pdf-mark' + (active ? ' active' : '');
        Object.assign(b.style, { left: `${tr[4] * k}px`, top: `${(tr[5] - hh) * k}px`, width: `${Math.max(8, item.width * v.scale) * k}px`, height: `${hh * 1.2 * k}px` });
        marks.push(b); if (active && !first) first = b;
      }
      const paper = $('pdf-paper'); paper.style.transform = ''; renderedZoom = zoom;
      paper.replaceChildren(out, ...marks);
      const sc = $('pdf-scroll');
      if (anchor) { sc.scrollLeft = paper.offsetLeft + anchor.rx * v.width * k - anchor.x; sc.scrollTop = anchor.ry * v.height * k - anchor.y; }
      else if (first && focus) { sc.scrollLeft = paper.offsetLeft + first.offsetLeft - sc.clientWidth / 2; sc.scrollTop = first.offsetTop - sc.clientHeight / 2; }
      else if (first) sc.scrollTop = Math.max(0, first.offsetTop - sc.clientHeight / 3);
      else sc.scrollTop = 0;
    } catch (e) { if (revision === renderRevision && e.name !== 'RenderingCancelledException' && pdf === doc) $('pdf-status').textContent = e.message; }
  }
  async function findPdf(queries, focus) {
    const doc = pdf, rev = ++searchRevision;
    $('hits').replaceChildren(); if (!doc || !queries.length) return;
    $('pdf-status').textContent = `Finding ${queries.join(' / ')}…`;
    const hits = []; let hasText = false;
    try {
      for (let from = 1; from <= doc.numPages; from += 6) {
        const batch = await Promise.all(Array.from({ length: Math.min(6, doc.numPages - from + 1) }, (_, i) => textFor(doc, from + i)));
        if (rev !== searchRevision || pdf !== doc) return;
        batch.forEach((items, i) => {
          hasText ||= items.some(it => it.str.trim());
          const words = new Set(items.flatMap(it => tokens(it.str)));
          for (const q of queries) if (words.has(cap(q))) hits.push({ n: from + i, q });
        });
      }
    } catch (e) { if (rev === searchRevision && pdf === doc) $('pdf-status').textContent = e.message; return; }
    if (rev !== searchRevision || pdf !== doc) return;
    hits.sort((a, b) => queries.indexOf(b.q) - queries.indexOf(a.q) || a.n - b.n);   // the part's own sheet before net mentions
    $('pdf-status').textContent = hits.length ? `${hits.length} page(s) mention ${[...new Set(hits.map(h => h.q))].join(' / ')}` : hasText ? 'Not found in the schematic text.' : 'This PDF has no searchable text.';
    const jump = (h, f) => { pdfMatch = h.q; if (f) zoom = Math.max(zoom, 2.6); void showPage(h.n, null, f); };
    $('hits').replaceChildren(...hits.map(h => chip(`p.${h.n} ${h.q}`, 'Show this page', () => jump(h, true))));
    if (hits.length) jump(hits[0], focus); else { pdfMatch = ''; void showPage(pageNo); }
  }
  async function loadPdf(file) {
    const rev = ++pdfRevision; ++renderRevision; ++searchRevision; renderTask?.cancel();
    if (pdfTask) void pdfTask.destroy().catch(() => {});
    pdfTask = null; pdf = null; pdfMatch = ''; pdfText.clear(); $('pdf-paper').replaceChildren(); $('hits').replaceChildren();
    $('page').value = ''; $('prev').disabled = $('next').disabled = true;
    $('pdf-status').textContent = file ? 'Loading schematic…' : 'No schematic PDF in this folder.';
    if (!file) return;
    try {
      pdfjs ||= await import('./vendor/pdfjs/pdf.mjs');
      if (rev !== pdfRevision) return;
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('js/vendor/pdfjs/pdf.worker.mjs', document.baseURI).href;
      pdfTask = pdfjs.getDocument({ url: api('pdf', file), isEvalSupported: false, enableXfa: false });
      const doc = await pdfTask.promise; if (rev !== pdfRevision) return;
      pdf = doc; zoom = 1; $('pdf-status').textContent = 'Wheel zooms · drag scrolls · ← → change page · click a ref to find it on the board';
      await showPage(1);
    } catch (e) { if (rev === pdfRevision) $('pdf-status').textContent = e.message; }
  }
  $('prev').addEventListener('click', () => void showPage(pageNo - 1)); $('next').addEventListener('click', () => void showPage(pageNo + 1));
  const sc = $('pdf-scroll');
  sc.addEventListener('wheel', e => {
    if (!pdf || e.shiftKey) return;
    const cv = $('pdf-paper').querySelector('canvas'); if (!cv || !e.deltaY) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect(), s = sc.getBoundingClientRect();
    const anchor = { rx: (e.clientX - r.left) / r.width, ry: (e.clientY - r.top) / r.height, x: e.clientX - s.left, y: e.clientY - s.top };
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1);
    zoom = Math.min(14, Math.max(0.3, zoom * Math.exp(-delta * 0.002)));
    const paper = $('pdf-paper'), pr = paper.getBoundingClientRect();   // instant preview, sharp re-render after
    paper.style.transformOrigin = `${e.clientX - pr.left}px ${e.clientY - pr.top}px`;
    paper.style.transform = `scale(${zoom / renderedZoom})`;
    clearTimeout(wheelTimer); wheelTimer = setTimeout(() => void showPage(pageNo, anchor), 140);
  }, { passive: false });
  let pdrag = null;                                       // drag to scroll the schematic
  sc.addEventListener('pointerdown', e => { if (e.button !== 0 || e.target.closest('.pdf-mark')) return; pdrag = { x: e.clientX, y: e.clientY, l: sc.scrollLeft, t: sc.scrollTop }; sc.setPointerCapture(e.pointerId); sc.classList.add('dragging'); });
  sc.addEventListener('pointermove', e => { if (pdrag) { sc.scrollLeft = pdrag.l - (e.clientX - pdrag.x); sc.scrollTop = pdrag.t - (e.clientY - pdrag.y); } });
  sc.addEventListener('pointerup', () => { pdrag = null; sc.classList.remove('dragging'); });
  $('smaller').addEventListener('click', () => { zoom = Math.max(0.3, zoom / 1.3); void showPage(pageNo); });
  $('larger').addEventListener('click', () => { zoom = Math.min(14, zoom * 1.3); void showPage(pageNo); });
  $('pdf-fit').addEventListener('click', () => { zoom = 1; void showPage(pageNo); });

  /* ---------------- splitter (board / schematic) ---------------- */
  const split = $('split');
  if (split) {
    const setSplit = f => { document.documentElement.style.setProperty('--board-frac', String(f)); try { localStorage.setItem('workbenchy.board.split', String(f)); } catch (_) {} draw(); };
    try { const f = Number(localStorage.getItem('workbenchy.board.split')); if (f > 0.15 && f < 0.9) document.documentElement.style.setProperty('--board-frac', String(f)); } catch (_) {}
    split.addEventListener('pointerdown', e => {
      split.setPointerCapture(e.pointerId);
      const main = document.querySelector('main'), r = main.getBoundingClientRect();
      const mv = ev => setSplit(Math.max(0.2, Math.min(0.88, (ev.clientY - r.top) / r.height)));
      const up = () => { split.removeEventListener('pointermove', mv); split.removeEventListener('pointerup', up); setTimeout(() => void showPage(pageNo), 50); };
      split.addEventListener('pointermove', mv); split.addEventListener('pointerup', up);
    });
  }

  /* ---------------- load ---------------- */
  async function loadBoard(file) {
    const revision = ++boardRevision;
    model = null; pads = []; comps = []; compByRef = new Map(); padNets = new Map(); names = new Set(); outline = []; segments = []; extent = null; photoOnly = false;
    sel = { pad: null, ref: null, net: null, side: 'top' }; netEdgesKey = null;
    $('board-status').textContent = file ? 'Loading boardview…' : '';
    if (!file) { photoOnly = true; photoOnlyModel(); $('board-status').textContent = statusText(); updateInfo(); fit(); return; }
    try {
      const data = await json(api('board', file)); if (revision !== boardRevision) return;
      if (!(data.pads || []).length) throw new Error('No pins found in this boardview.');
      model = data; normalize(data);
      $('board-status').textContent = statusText(); updateInfo(); fit();
      if (pdf) void showPage(pageNo);
    } catch (e) {
      if (revision !== boardRevision) return;
      photoOnly = true; photoOnlyModel(); fit();
      $('board-status').textContent = e.message + (photos.top || photos.bottom ? ' · showing the photos instead: draw boxes over them (B).' : ' · add photos to draw boxes instead.');
    }
  }
  function options(el, files, empty) { el.replaceChildren(...(files.length ? files.map(f => new Option(f, f)) : [new Option(empty, '')])); el.disabled = !files.length; }
  $('board-file').addEventListener('change', e => { void loadBoard(e.target.value); saveNotes(); });
  $('pdf-file').addEventListener('change', e => void loadPdf(e.target.value));
  (async () => {
    if (!board) { $('files-status').textContent = 'Open a board from WorkBenchy Donor Search.'; return; }
    $('files-status').textContent = 'Finding board files…';
    try {
      const files = await json(api('files'));
      $('title').textContent = board.split('/').at(-1);
      const rank = f => ({ bvr: 0, bdv: 1, brd: 2 })[f.split('.').pop().toLowerCase()] ?? 5;   // real pin numbers first
      const bvs = (files.boardviews || []).slice().sort((a, b) => rank(a) - rank(b));
      options($('board-file'), bvs, 'No boardview'); options($('pdf-file'), files.pdfs || [], 'No schematic PDF');
      $('files-status').textContent = '';
      await loadNotes();
      await loadPhotos();
      if (notes.boardview && bvs.includes(notes.boardview)) $('board-file').value = notes.boardview;
      const want = params.get('ref');
      await Promise.all([loadBoard($('board-file').value).then(() => { if (want) { $('query').value = want; findBoard(want); } }), loadPdf($('pdf-file').value)]);
      photoStatus();
      if (want && pdf) void findPdf([want], true);
    } catch (e) { $('files-status').textContent = e.message; }
  })();
  setInterval(() => { if (!align && document.visibilityState === 'visible') void loadPhotos(); }, 6000);   // phone uploads
})();
