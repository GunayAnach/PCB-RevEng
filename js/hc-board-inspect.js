/* Read-only donor-board inspector; links are logical, never editable copper. */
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
    const groups=new Map(), q=String(query).trim().toUpperCase();
    for (const p of pads) if (p.net && String(p.net).toUpperCase()===q && !groups.has(netKey(p))) groups.set(netKey(p),p);
    return [...groups.values()];
  };
  const links = (pads, selected, net) => {
    if (net == null || net === '') return [];
    const group = pads.filter(p => same(netKey(p), net));
    const anchor = group.includes(selected) ? selected : group[0];
    return group.filter(p => p !== anchor).map(p => [anchor, p]);
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { tokens, matches, links, knownAtText, namedNetGroups };
    return;
  }
  const $ = id => document.getElementById(id);
  const board = new URLSearchParams(location.search).get('board');
  const api = (kind, file) => {
    const q = new URLSearchParams({ board });
    if (file) q.set('file', file);
    return new URL(`api/donor/inspect/${kind}?${q}`, document.baseURI).href;
  };
  async function json(url) {
    const res = await fetch(url);
    const out = await res.json();
    if (!res.ok) throw new Error(typeof out.detail === 'string' ? out.detail : `HTTP ${res.status}`);
    return out;
  }
  const cap = s => String(s ?? '').toUpperCase();
  const valid = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const sideOf = p => ({ front: 'top', back: 'bottom', both: 'both', through: 'both' })[String(p.side).toLowerCase()] || String(p.side || '').toLowerCase();
  const canvas = $('board'), ctx = canvas.getContext('2d');
  let model = null, pads = [], selection = null, selectedNet = null, selectedRef = null;
  let names = new Set(), padNets = new Map(), camera = { x: 0, y: 0, scale: 1 }, drag;
  let boardRevision = 0, pdfRevision = 0, searchRevision = 0, renderRevision = 0;
  let pdfjs, pdfTask, pdf = null, pageNo = 1, zoom = 1, renderTask, pdfMatch = '';
  const pdfText = new Map();
  const visible = p => $('side').value === 'both' || !sideOf(p) || sideOf(p) === 'both' || sideOf(p) === $('side').value;
  const mirror = () => $('side').value === 'bottom' ? -1 : 1;
  const point = (x, y) => [canvas.clientWidth / 2 + (x - camera.x) * camera.scale * mirror(), canvas.clientHeight / 2 + (y - camera.y) * camera.scale];
  const outline = () => (model?.outline || []).map(p => Array.isArray(p) ? { x: p[0], y: p[1] } : p).filter(valid);
  let extent = null;
  function cacheExtent() {
    extent = null;
    for (const p of [...pads, ...outline()]) {
      if (!extent) extent = { x1:p.x, y1:p.y, x2:p.x, y2:p.y };
      else {
        extent.x1 = Math.min(extent.x1, p.x); extent.x2 = Math.max(extent.x2, p.x);
        extent.y1 = Math.min(extent.y1, p.y); extent.y2 = Math.max(extent.y2, p.y);
      }
    }
  }
  function fit() {
    if (!extent) return draw();
    const { x1, y1, x2, y2 } = extent;
    camera = { x: (x1+x2)/2, y: (y1+y2)/2, scale: Math.max(0.00001, Math.min((canvas.clientWidth-24)/Math.max(1,x2-x1),(canvas.clientHeight-24)/Math.max(1,y2-y1))) };
    draw();
  }
  function draw() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const d = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w*d) || canvas.height !== Math.round(h*d)) {
      canvas.width = Math.round(w*d); canvas.height = Math.round(h*d);
    }
    ctx.setTransform(d,0,0,d,0,0); ctx.clearRect(0,0,w,h);
    const border = outline();
    ctx.lineWidth = 1;
    if (border.length > 1) {
      ctx.beginPath(); ctx.moveTo(...point(border[0].x,border[0].y));
      for (const p of border.slice(1)) ctx.lineTo(...point(p.x,p.y));
      ctx.closePath(); ctx.strokeStyle = '#758895'; ctx.stroke();
    }
    if ($('show-lines').checked && selectedNet != null) {
      ctx.strokeStyle = '#edbd64aa'; ctx.setLineDash([5,4]); ctx.beginPath();
      for (const [a,b] of links(padNets.get(selectedNet) || [],selection,selectedNet)) {
        ctx.moveTo(...point(a.x,a.y)); ctx.lineTo(...point(b.x,b.y));
      }
      ctx.stroke(); ctx.setLineDash([]);
    }
    for (const p of pads) {
      if (!visible(p)) continue;
      const [x,y] = point(p.x,p.y);
      if (x< -8 || y< -8 || x>w+8 || y>h+8) continue;
      const active = same(netKey(p),selectedNet) || (selectedRef && cap(p.ref)===selectedRef);
      ctx.fillStyle = p === selection ? '#fff' : active ? '#ffcf5b' : sideOf(p)==='bottom' ? '#8f97cc' : '#6aadb5';
      const size = p === selection ? 8 : active ? 6 : 3;
      ctx.fillRect(x-size/2,y-size/2,size,size);
    }
  }
  new ResizeObserver(draw).observe(canvas);
  function btn(text, action) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.addEventListener('click',action); return b;
  }
  function center(p) {
    if (!visible(p) && ['top','bottom'].includes(sideOf(p))) $('side').value = sideOf(p);
    camera.x = p.x; camera.y = p.y;
    if (extent) camera.scale = Math.max(camera.scale, Math.min(canvas.clientWidth/Math.max(1,extent.x2-extent.x1),canvas.clientHeight/Math.max(1,extent.y2-extent.y1))*1.6);
  }
  const label = p => `${p.ref || 'Pad'}${p.pin == null || p.pin === '' ? '' : '.'+p.pin}${sideOf(p) ? ' · '+sideOf(p) : ''}`;
  function updatePins() {
    const group = selectedNet != null ? (padNets.get(selectedNet) || []) : pads.filter(p => selectedRef && cap(p.ref)===selectedRef);
    $('net-title').textContent = selectedNet != null ? `${netLabel(selection)} · ${group.length} connected pins` : selectedRef ? `${selectedRef} · ${group.length} pins` : 'Connected pins';
    $('pins').replaceChildren(...group.map(p => btn(label(p), () => choosePad(p,true,false))));
  }
  function choosePad(p, focus, probe) {
    selection = p; selectedNet = netKey(p); selectedRef = null;
    if (focus) center(p);
    updatePins(); draw();
    if (probe) void findPdf([p.net,p.ref].filter(Boolean).map(String));
  }
  function chooseRef(p) {
    selection=p; selectedNet=null; selectedRef=cap(p.ref); center(p); updatePins(); draw();
  }
  function findBoard(query) {
    const q = cap(query.trim());
    const ref = pads.find(p => cap(p.ref)===q);
    const pin = pads.find(p => p.ref && p.pin != null && cap(`${p.ref}.${p.pin}`)===q);
    const nets = namedNetGroups(pads,q), net=nets[0];
    const count=Number(Boolean(ref))+Number(Boolean(pin))+nets.length;
    const ready=()=>{ $('board-status').textContent=`${pads.length} pads · ${padNets.size} nets`; };
    if (count>1) {
      selection=null; selectedNet=null; selectedRef=null; draw();
      $('board-status').textContent=`${query} has ${count} board matches. Choose one below.`;
      $('net-title').textContent=ref || pin ? 'Choose a board match' : 'Choose a net';
      const choices=[];
      if (ref) choices.push(btn(`Component ${ref.ref}`,()=>{ready();chooseRef(ref);}));
      if (pin) choices.push(btn(`Pad ${label(pin)}`,()=>{ready();choosePad(pin,true,false);}));
      choices.push(...nets.map(p=>btn(`${netLabel(p)} · ${p.netId == null ? 'net' : `net #${p.netId}`} · ${label(p)}`,()=>{
        ready(); choosePad(p,true,false);
      })));
      $('pins').replaceChildren(...choices);
      return;
    }
    if (pin || net) choosePad(pin || net,true,false);
    else if (ref) chooseRef(ref);
    if (model) $('board-status').textContent = !ref && !pin && !net ? `No pad, component or net named ${query} in this boardview.` : (model.status || `${pads.length} pads · ${padNets.size} nets`);
  }
  function probeText(q) { $('query').value=q; findBoard(q); void findPdf([q]); }
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId); drag = { x:e.clientX,y:e.clientY,dx:0,dy:0,ox:camera.x,oy:camera.y };
  });
  canvas.addEventListener('pointermove', e => {
    if (!drag) return;
    drag.dx=e.clientX-drag.x; drag.dy=e.clientY-drag.y;
    if (Math.hypot(drag.dx,drag.dy)>3) {
      camera.x=drag.ox-drag.dx/camera.scale*mirror(); camera.y=drag.oy-drag.dy/camera.scale; draw();
    }
  });
  canvas.addEventListener('pointercancel', () => { drag=null; });
  canvas.addEventListener('pointerup', e => {
    const prev=drag; drag=null;
    if (!prev || Math.hypot(prev.dx,prev.dy)>3) return;
    const rect=canvas.getBoundingClientRect(); let near=null, distance=9;
    for (const p of pads) {
      if (!visible(p)) continue;
      const [x,y]=point(p.x,p.y), d=Math.hypot(e.clientX-rect.left-x,e.clientY-rect.top-y);
      if (d<distance) { distance=d; near=p; }
    }
    if (near) choosePad(near,false,true);
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r=canvas.getBoundingClientRect(), x=(e.clientX-r.left-r.width/2)*mirror(),y=e.clientY-r.top-r.height/2;
    const old=camera.scale, delta=e.deltaY*(e.deltaMode===1 ? 16 : 1);
    camera.scale=Math.max(.00001,Math.min(1000,old*Math.exp(-delta*.0015)));
    camera.x+=x*(1/old-1/camera.scale); camera.y+=y*(1/old-1/camera.scale); draw();
  },{passive:false});
  $('side').addEventListener('change',draw); $('fit').addEventListener('click',fit); $('show-lines').addEventListener('change',draw);
  $('search').addEventListener('submit', e => { e.preventDefault(); if ($('query').value.trim()) probeText($('query').value.trim()); });
  function options(el, files, empty) {
    el.replaceChildren(...(files.length ? files.map(f => new Option(f,f)) : [new Option(empty,'')])); el.disabled=!files.length;
  }
  async function loadBoard(file) {
    const revision=++boardRevision;
    ++searchRevision; pdfMatch=''; $('hits').replaceChildren();
    if (pdf) $('pdf-status').textContent='Use page controls or search for an exact reference or net name.';
    $('pdf-paper').querySelectorAll('.pdf-mark').forEach(mark=>mark.remove());
    model=null; pads=[]; names=new Set(); padNets=new Map(); extent=null; selection=null;selectedNet=null;selectedRef=null;
    updatePins();draw();
    $('board-status').textContent=file ? 'Loading boardview…' : 'No boardview in this folder.';
    if (!file) return;
    try {
      const data=await json(api('board',file)); if (revision!==boardRevision) return;
      pads=(data.pads || []).filter(valid);
      if (!pads.length) throw new Error('No pad coordinates found.');
      model=data;
      for (const p of pads) {
        if (p.ref) names.add(cap(p.ref));
        const key=netKey(p);
        if (p.net) names.add(cap(p.net));
        if (key!=null) {
          if (!padNets.has(key)) padNets.set(key,[]); padNets.get(key).push(p);
        }
      }
      cacheExtent(); $('board-status').textContent=`${pads.length} pads · ${padNets.size} nets`; fit();
      if (pdf) void showPage(pageNo);
    } catch(e) { if (revision===boardRevision) $('board-status').textContent=e.message; }
  }
  async function textFor(doc,n) {
    if (doc!==pdf) return [];
    if (!pdfText.has(n)) pdfText.set(n, doc.getPage(n).then(p => p.getTextContent()).then(t => t.items.filter(i => typeof i.str==='string')));
    return pdfText.get(n);
  }
  async function showPage(n) {
    const doc=pdf; if (!doc || n<1 || n>doc.numPages) return;
    const revision=++renderRevision; pageNo=n; $('page').value=`${n} / ${doc.numPages}`;
    $('prev').disabled=n<=1; $('next').disabled=n>=doc.numPages; renderTask?.cancel();
    try {
      const page=await doc.getPage(n), raw=page.getViewport({scale:1});
      const d=Math.min(window.devicePixelRatio || 1,2);
      if (![raw.width,raw.height].every(n=>Number.isFinite(n)&&n>0)) throw new Error('Invalid PDF page size');
      const scale=Math.min(zoom*Math.min(1.3,Math.max(.2,($('pdf-scroll').clientWidth-14)/raw.width)),
        4095/(d*Math.max(raw.width,raw.height)), Math.sqrt(7_900_000/raw.width/raw.height)/d);
      const v=page.getViewport({scale});
      const out=document.createElement('canvas');
      out.width=Math.ceil(v.width*d);out.height=Math.ceil(v.height*d);out.style.width=`${v.width}px`;out.style.height=`${v.height}px`;
      if (revision!==renderRevision || pdf!==doc) return;
      renderTask=page.render({canvas:out,canvasContext:out.getContext('2d'),viewport:v,transform:d===1?null:[d,0,0,d,0,0]});
      const [,items]=await Promise.all([renderTask.promise,textFor(doc,n)]);
      if (revision!==renderRevision || pdf!==doc) return;
      const marks=[]; let first=null;
      for (const item of items) {
        const q=knownAtText(item.str,names), active=pdfMatch && matches(item.str,pdfMatch);
        if (!q && !active) continue;
        const tr=pdfjs.Util.transform(v.transform,item.transform), h=Math.max(6,Math.hypot(tr[2],tr[3]));
        const b=q ? btn('',()=>probeText(q)) : document.createElement('span');
        b.className='pdf-mark'+(active?' active':'');
        if (q) { b.title=`Find ${q} on the board`; b.setAttribute('aria-label',b.title); }
        Object.assign(b.style,{left:`${tr[4]}px`,top:`${tr[5]-h}px`,width:`${Math.max(8,item.width*v.scale)}px`,height:`${h*1.2}px`});
        marks.push(b); if (active && !first) first=b;
      }
      $('pdf-paper').replaceChildren(out,...marks);
      if (first) $('pdf-scroll').scrollTop=Math.max(0,first.offsetTop-$('pdf-scroll').clientHeight/3);
    } catch(e) { if (revision===renderRevision && e.name!=='RenderingCancelledException' && pdf===doc) $('pdf-status').textContent=e.message; }
  }
  async function findPdf(queries) {
    const doc=pdf, rev=++searchRevision;
    $('hits').replaceChildren(); if (!doc || !queries.length) return;
    $('pdf-status').textContent=`Finding ${queries.join(' / ')}…`;
    const hits=[]; let hasText=false;
    try {
      for (let from=1;from<=doc.numPages;from+=6) {
        const batch=await Promise.all(Array.from({length:Math.min(6,doc.numPages-from+1)},(_,i)=>textFor(doc,from+i)));
        if (rev!==searchRevision || pdf!==doc) return;
        batch.forEach((items,i)=>{
          hasText ||= items.some(item=>item.str.trim());
          const words=new Set(items.flatMap(i=>tokens(i.str)));
          for(const q of queries) if (words.has(cap(q))) hits.push({n:from+i,q});
        });
      }
    } catch(e) { if (rev===searchRevision && pdf===doc) $('pdf-status').textContent=e.message; return; }
    if (rev!==searchRevision || pdf!==doc) return;
    hits.sort((a,b)=>queries.indexOf(a.q)-queries.indexOf(b.q)||a.n-b.n);
    $('pdf-status').textContent=hits.length ? `${hits.length} matching page ${hits.length===1?'result':'results'}.` : hasText ? 'No exact schematic text match.' : 'This PDF has no searchable text. Browse pages manually; OCR is not available here.';
    const jump=h=>{pdfMatch=h.q;void showPage(h.n);};
    $('hits').replaceChildren(...hits.map(h=>btn(`p. ${h.n} · ${h.q}`,()=>jump(h))));
    if (hits.length) jump(hits[0]); else { pdfMatch=''; void showPage(pageNo); }
  }
  async function loadPdf(file) {
    const rev=++pdfRevision; ++renderRevision; ++searchRevision; renderTask?.cancel();
    if (pdfTask) void pdfTask.destroy().catch(()=>{});
    pdfTask=null; pdf=null; pdfMatch=''; pdfText.clear(); $('pdf-paper').replaceChildren(); $('hits').replaceChildren();
    $('page').value=''; $('prev').disabled=$('next').disabled=true;
    $('pdf-status').textContent=file ? 'Loading schematic…' : 'No schematic PDF in this folder.';
    if (!file) return;
    try {
      pdfjs ||= await import('./vendor/pdfjs/pdf.mjs');
      if (rev!==pdfRevision) return;
      pdfjs.GlobalWorkerOptions.workerSrc=new URL('js/vendor/pdfjs/pdf.worker.mjs',document.baseURI).href;
      pdfTask=pdfjs.getDocument({url:api('pdf',file),isEvalSupported:false,enableXfa:false});
      const doc=await pdfTask.promise; if (rev!==pdfRevision) return;
      pdf=doc; zoom=1; $('pdf-status').textContent='Use page controls or search for an exact reference or net name.'; await showPage(1);
    } catch(e) { if (rev===pdfRevision) $('pdf-status').textContent=e.message; }
  }
  $('prev').addEventListener('click',()=>void showPage(pageNo-1)); $('next').addEventListener('click',()=>void showPage(pageNo+1));
  $('smaller').addEventListener('click',()=>{zoom=Math.max(.45,zoom/1.25);void showPage(pageNo);});
  $('larger').addEventListener('click',()=>{zoom=Math.min(4,zoom*1.25);void showPage(pageNo);});
  $('board-file').addEventListener('change',e=>void loadBoard(e.target.value)); $('pdf-file').addEventListener('change',e=>void loadPdf(e.target.value));
  (async()=>{
    if (!board) { $('files-status').textContent='Open a board from WorkBenchy Donor Search.'; return; }
    $('files-status').textContent='Finding board files…';
    try {
      const files=await json(api('files'));
      $('title').textContent=files.name || board.split('/').at(-1);
      options($('board-file'),files.boardviews || [],'No boardview'); options($('pdf-file'),files.pdfs || [],'No schematic PDF');
      $('files-status').textContent='';
      await Promise.all([loadBoard($('board-file').value),loadPdf($('pdf-file').value)]);
    } catch(e) { $('files-status').textContent=e.message; }
  })();
})();
