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
  const params = new URLSearchParams(location.search), board = params.get('board');
  if (params.get('embed')==='1') document.body.classList.add('embedded');
  const donor = new URL('./',location.href); donor.searchParams.set('view','donor');
  if (board) donor.searchParams.set('board',board);
  $('back-to-donor').href=donor.href;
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
  let components=[];
  const photos={top:null,bottom:null}; let editingPhoto=null,photoLoadRevision=0;
  const palettes={bench:['#0a1713','#143c2a','#80d4a3','#478363','#d5c6a0','#ff819f','#ffd15b','#1d5237','#d7fae4'],
    contrast:['#111015','#23242e','#b9d1fc','#8397bd','#d3daed','#ff82c8','#ffe066','#39384c','#f0f3ff'],
    light:['#e8ecef','#d5edcd','#2d644d','#587964','#283849','#a11d63','#b23a00','#c0d6bf','#152b22']};
  const visible = (p,side=$('side').value) => side === 'both' || !sideOf(p) || sideOf(p) === 'both' || sideOf(p) === side;
  function panes(){
    const w=canvas.clientWidth;
    if ($('side').value==='both') return [{side:'top',left:0,width:w/2,mirror:1},{side:'bottom',left:w/2,width:w/2,mirror:-1}];
    const bottom=$('side').value==='bottom'; return [{side:bottom?'bottom':'top',left:0,width:w,mirror:bottom?-1:1}];
  }
  const paneAt=x=>panes().find(p=>x<p.left+p.width)||panes().at(-1);
  const point = (x,y,p) => [p.left+p.width/2+(x-camera.x)*camera.scale*p.mirror,canvas.clientHeight/2+(y-camera.y)*camera.scale];
  const inPane=(x,y,v)=>x>=v.left&&x<v.left+v.width&&y>=24&&y<canvas.clientHeight;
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
  function fit(bounds=extent) {
    if (!bounds || !canvas.clientWidth || !canvas.clientHeight) return draw();
    const {x1,y1,x2,y2}=bounds;
    const minSpan=extent?Math.max(1,(extent.x2-extent.x1)/100):1;
    camera = { x:(x1+x2)/2, y:(y1+y2)/2, scale:Math.max(.00001,Math.min((panes()[0].width-30)/Math.max(minSpan,x2-x1),(canvas.clientHeight-46)/Math.max(minSpan,y2-y1))) };
    draw();
  }
  function fitNet(){
    const pads=padNets.get(selectedNet)||[]; if (!pads.length) return;
    if (pads.some(p=>!visible(p))) $('side').value='both';
    const b={x1:Infinity,y1:Infinity,x2:-Infinity,y2:-Infinity};
    for(const p of pads){ b.x1=Math.min(b.x1,p.x);b.x2=Math.max(b.x2,p.x);b.y1=Math.min(b.y1,p.y);b.y2=Math.max(b.y2,p.y); }
    fit(b);
  }
  function componentBounds(data){
    if (Array.isArray(data.components) && data.components.length) return data.components.filter(c=>Array.isArray(c.bounds)&&c.bounds.length===4&&c.bounds.every(Number.isFinite));
    const groups=new Map();
    for (const p of pads){
      if (!p.ref) continue;
      if (!groups.has(p.ref)) groups.set(p.ref,{ref:p.ref,side:sideOf(p),bounds:[p.x,p.y,p.x,p.y],inferred:true});
      const r=groups.get(p.ref).bounds; r[0]=Math.min(r[0],p.x);r[1]=Math.min(r[1],p.y);r[2]=Math.max(r[2],p.x);r[3]=Math.max(r[3],p.y);
    }
    return [...groups.values()];
  }
  function draw() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const d = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w*d) || canvas.height !== Math.round(h*d)) {
      canvas.width = Math.round(w*d); canvas.height = Math.round(h*d);
    }
    ctx.setTransform(d,0,0,d,0,0); ctx.clearRect(0,0,w,h);
    const [bg,boardFill,edge,bodyStroke,padFill,firstFill,netFill,bodyFill,text]=palettes[$('palette').value]||palettes.bench;
    const views=panes(), border=outline(), selected=padNets.get(selectedNet)||[], labels=new Map();
    const markedRefs=new Set(selected.map(p=>cap(p.ref))); if(selectedRef)markedRefs.add(selectedRef);
    ctx.fillStyle=bg;ctx.fillRect(0,0,w,h);
    const clip=v=>{ctx.beginPath();ctx.rect(v.left,24,v.width,h-24);ctx.clip();};
    const poly=(points,v)=>{
      if(points.length<3) return;
      ctx.moveTo(...point(...points[0],v));for(const p of points.slice(1))ctx.lineTo(...point(...p,v));ctx.closePath();
    };
    for(const v of views){
      ctx.save();clip(v);
      const queue=[]; labels.set(v,queue);
      if(border.length>=3){ctx.beginPath();poly(border.map(p=>[p.x,p.y]),v);
        for(const hole of model?.cutouts||[]) poly(hole,v);
        ctx.fillStyle=boardFill;ctx.fill('evenodd');ctx.lineWidth=1.7;ctx.strokeStyle=edge;ctx.stroke();}
      if(typeof drawPhoto==='function')drawPhoto(v);
      for(const c of components){
        if(!visible(c,v.side))continue;
        const [x1,y1,x2,y2]=c.bounds, a=point(x1,y1,v), b=point(x2,y2,v);
        const x=Math.min(a[0],b[0])-2,y=Math.min(a[1],b[1])-2,rw=Math.abs(a[0]-b[0])+4,rh=Math.abs(a[1]-b[1])+4;
        if(x+rw<v.left||x>v.left+v.width||y+rh<24||y>h)continue;
        const mark=markedRefs.has(cap(c.ref));
        if(rw<7&&rh<7&&!mark)continue;
        ctx.fillStyle=bodyFill;ctx.globalAlpha=.58;ctx.fillRect(x,y,rw,rh);ctx.globalAlpha=1;
        ctx.strokeStyle=mark?netFill:bodyStroke;ctx.lineWidth=mark?1.5:1;
        if(c.inferred)ctx.setLineDash([2,2]);ctx.strokeRect(x,y,rw,rh);ctx.setLineDash([]);
        if(mark||rw>29&&rh>11)queue.push({ref:c.ref,x:x+2,y:Math.max(36,y-2),mark,priority:cap(c.ref)===cap(selection?.ref)?2:mark?1:0});
      }ctx.restore();
    }
    if($('show-lines').checked&&selected.length&&selection){
      let anchor=selection;
      let origin=views.find(v=>v.side===selectionSide&&visible(anchor,v.side))||views.find(v=>visible(anchor,v.side));
      if(!origin){anchor=selected.find(p=>views.some(v=>visible(p,v.side))); origin=anchor&&views.find(v=>visible(anchor,v.side));}
      if(origin){ const a=point(anchor.x,anchor.y,origin);
        ctx.save();ctx.beginPath();ctx.rect(0,24,w,h-24);ctx.clip();ctx.beginPath();
        for(const [,p] of links(selected,anchor,selectedNet))for(const v of views)if(visible(p,v.side)){
          ctx.moveTo(...a);ctx.lineTo(...point(p.x,p.y,v));}
        ctx.strokeStyle='#050608';ctx.lineWidth=4.2;ctx.globalAlpha=.55;ctx.stroke();
        ctx.strokeStyle=netFill;ctx.lineWidth=1.8;ctx.globalAlpha=.84;ctx.stroke();ctx.restore();
      }
    }
    for(const v of views){
      ctx.save();clip(v);
      for(const p of pads){
        if(!visible(p,v.side))continue;
        const [x,y]=point(p.x,p.y,v);if(!inPane(x,y,v))continue;
        const active=same(netKey(p),selectedNet)||(selectedRef&&cap(p.ref)===selectedRef);
        const first=p.pin1===true||(p.ordinalFirst??String(p.pin)==='1');
        const radius=p===selection?5.7:active?4.7:first?Math.max(2.3,Math.min(4,camera.scale*8)):Math.max(1.5,Math.min(3.3,camera.scale*6));
        ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);ctx.fillStyle=p===selection?'#fff':active?netFill:first?firstFill:padFill;ctx.fill();
        if(active||p===selection){ctx.lineWidth=1.1;ctx.strokeStyle=bg;ctx.stroke();}
      }
      const occupied=[];
      for(const l of labels.get(v).sort((a,b)=>b.priority-a.priority)){
        ctx.font=(l.mark?'bold ':'')+'11px system-ui';
        const tw=ctx.measureText(l.ref).width+6;
        if(tw>v.width-4)continue;
        const x=Math.max(v.left+2,Math.min(v.left+v.width-tw-2,l.x)), y=l.y;
        if(occupied.some(k=>x<k.x+k.w&&x+tw>k.x&&y-12<k.y+2&&y+2>k.y-12))continue;
        occupied.push({x,y,w:tw});
        if(l.mark){ctx.fillStyle=bg;ctx.fillRect(x-2,y-10,tw,12);}
        ctx.fillStyle=l.mark?netFill:text;ctx.fillText(l.ref,x,y);
      }
      ctx.restore();
      ctx.fillStyle=bg;ctx.fillRect(v.left,0,v.width,24);ctx.fillStyle=text;ctx.font='bold 12px system-ui';
      ctx.fillText(v.side==='top'?'TOP':'BOTTOM · MIRRORED',v.left+9,17);
      if(v.left){ctx.strokeStyle=edge;ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(v.left,0);ctx.lineTo(v.left,h);ctx.stroke();}
    }
    if(editingPhoto){const v=views.find(p=>p.side===editingPhoto.side); if(v){ctx.save();clip(v);
      editingPhoto.board.forEach(([x,y],i)=>{
        const [sx,sy]=point(x,y,v);ctx.beginPath();ctx.arc(sx,sy,8,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();
        ctx.fillStyle='#172229';ctx.font='bold 11px system-ui';ctx.fillText(String(i+1),sx-3,sy+4);
      });ctx.restore();}}
  }
  let selectionSide='top';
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
    $('fit-net').disabled=selectedNet==null;
    $('net-title').textContent = selectedNet != null ? `${netLabel(selection)} · ${group.length} connected pins` : selectedRef ? `${selectedRef} · ${group.length} pins` : 'Connected pins';
    $('pins').replaceChildren(...group.map(p => btn(label(p), () => choosePad(p,true,false))));
    if (params.get('embed')==='1' && parent!==window) parent.postMessage({kind:'wb-inspect-selection',board,
      ref:String(selection?.ref||selectedRef||''),pin:String(selection?.pin||''),net:String(selection?.net||''),count:group.length},location.origin);
  }
  function choosePad(p, focus, probe, side=sideOf(p)==='bottom'?'bottom':'top') {
    selection = p; selectedNet = netKey(p); selectedRef = null;
    selectionSide=side;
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
      selection=null; selectedNet=null; selectedRef=null; updatePins(); draw();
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
    else {selection=null;selectedRef=null;selectedNet=null;updatePins();draw();}
    if (model) $('board-status').textContent = !ref && !pin && !net ? `No pad, component or net named ${query} in this boardview.` : (model.status || `${pads.length} pads · ${padNets.size} nets`);
  }
  function probeText(q) { $('query').value=q; findBoard(q); void findPdf([q]); }
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId); drag = { x:e.clientX,y:e.clientY,dx:0,dy:0,ox:camera.x,oy:camera.y,pane:paneAt(e.clientX-canvas.getBoundingClientRect().left) };
  });
  canvas.addEventListener('pointermove', e => {
    if (!drag) return;
    drag.dx=e.clientX-drag.x; drag.dy=e.clientY-drag.y;
    if (Math.hypot(drag.dx,drag.dy)>3) {
      camera.x=drag.ox-drag.dx/camera.scale*drag.pane.mirror; camera.y=drag.oy-drag.dy/camera.scale; draw();
    }
  });
  canvas.addEventListener('pointercancel', () => { drag=null; });
  canvas.addEventListener('pointerup', e => {
    const prev=drag; drag=null;
    if (!prev || Math.hypot(prev.dx,prev.dy)>3) return;
    const rect=canvas.getBoundingClientRect(), sx=e.clientX-rect.left,sy=e.clientY-rect.top,v=paneAt(sx); let near=null,distance=9;
    if(sy<24)return;
    if(editingPhoto){ markBoardPhoto(v,sx,sy); return; }
    for (const p of pads) {
      if (!visible(p,v.side)) continue;
      const [x,y]=point(p.x,p.y,v), d=Math.hypot(sx-x,sy-y);
      if (d<distance&&inPane(x,y,v)) { distance=d; near=p; }
    }
    if (near) {choosePad(near,false,true,v.side);return;}
    const x=camera.x+(sx-v.left-v.width/2)*v.mirror/camera.scale,y=camera.y+(sy-canvas.clientHeight/2)/camera.scale;
    const hit=components.filter(c=>visible(c,v.side)&&x>=c.bounds[0]&&x<=c.bounds[2]&&y>=c.bounds[1]&&y<=c.bounds[3])
      .sort((a,b)=>(a.bounds[2]-a.bounds[0])*(a.bounds[3]-a.bounds[1])-(b.bounds[2]-b.bounds[0])*(b.bounds[3]-b.bounds[1]))[0];
    const ref=hit&&pads.find(p=>p.ref===hit.ref&&visible(p,v.side));
    if (ref){ chooseRef(ref); void findPdf([String(ref.ref)]); }
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r=canvas.getBoundingClientRect(), sx=e.clientX-r.left,v=paneAt(sx),x=(sx-v.left-v.width/2)*v.mirror,y=e.clientY-r.top-r.height/2;
    const old=camera.scale, delta=e.deltaY*(e.deltaMode===1 ? 16 : 1);
    camera.scale=Math.max(.00001,Math.min(1000,old*Math.exp(-delta*.0015)));
    camera.x+=x*(1/old-1/camera.scale); camera.y+=y*(1/old-1/camera.scale); draw();
  },{passive:false});
  $('side').addEventListener('change',()=>fit()); $('fit').addEventListener('click',()=>fit()); $('fit-net').addEventListener('click',fitNet);
  $('show-lines').addEventListener('change',draw);
  try {const saved=localStorage.getItem('workbenchy.board.palette');if(saved in palettes)$('palette').value=saved;}catch(_){}
  $('palette').addEventListener('change',()=>{try {localStorage.setItem('workbenchy.board.palette',$('palette').value);}catch(_){}draw();});
  function drawPhoto(v){
    const p=photos[v.side]; if(!p?.H||!window.HCInspectPhoto)return;
    ctx.save();ctx.globalAlpha=Number($('photo-opacity').value)/100;
    try {window.HCInspectPhoto.render(ctx,p.image,p.H,(x,y)=>point(v.side==='bottom'?-x:x,y,v));} finally {ctx.restore();}
  }
  function photoControls(){
    const p=photos[$('photo-side').value];
    $('photo-pick').disabled=!(p&&model&&window.HCInspectPhoto)||Boolean(editingPhoto);
    $('photo-cancel').disabled=!editingPhoto;$('photo-clear').disabled=!p;
    $('photo-side').disabled=Boolean(editingPhoto); $('photo-file').disabled=Boolean(editingPhoto);
  }
  function clearPhotoEditor(){
    editingPhoto=null;$('photo-reference').hidden=true;
    $('photo-reference').querySelectorAll('.photo-landmark').forEach(x=>x.remove());photoControls();draw();
  }
  function resetPhotos(){
    ++photoLoadRevision;
    for(const side of ['top','bottom']){if(photos[side])URL.revokeObjectURL(photos[side].url);photos[side]=null;}
    clearPhotoEditor(); $('photo-image').removeAttribute('src'); $('photo-status').textContent='Load a photo and pick four matching landmarks.';
  }
  $('photo-side').addEventListener('change',photoControls);
  $('photo-opacity').addEventListener('input',draw);
  $('photo-file').addEventListener('change',()=>{
    const input=$('photo-file'),file=input.files?.[0],side=$('photo-side').value,rev=++photoLoadRevision;input.value='';
    if (!file) return;
    if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>24*1024*1024){$('photo-status').textContent='Choose a JPEG, PNG or WebP photo under 24 MB.';return;}
    const url=URL.createObjectURL(file),image=new Image();
    image.onload=()=>{
      if(rev!==photoLoadRevision){URL.revokeObjectURL(url);return;}
      if(image.naturalWidth*image.naturalHeight>30_000_000){URL.revokeObjectURL(url);$('photo-status').textContent='Use a smaller photo (up to 30 megapixels).';return;}
      if(photos[side])URL.revokeObjectURL(photos[side].url);
      photos[side]={image,url,H:null};$('photo-status').textContent=`${side==='top'?'Top':'Bottom'} photo loaded. Pick four matching landmarks.`;photoControls();draw();
    };
    image.onerror=()=>{URL.revokeObjectURL(url);if(rev===photoLoadRevision)$('photo-status').textContent='Could not read this image.';};
    image.src=url;
  });
  $('photo-clear').addEventListener('click',()=>{
    const side=$('photo-side').value,p=photos[side];if(!p)return;
    URL.revokeObjectURL(p.url);photos[side]=null;clearPhotoEditor();$('photo-image').removeAttribute('src');$('photo-status').textContent='Overlay removed. The original photo was not changed.';
  });
  $('photo-cancel').addEventListener('click',()=>{
    clearPhotoEditor();$('photo-status').textContent='Alignment cancelled; the previous overlay is unchanged.';
  });
  $('photo-pick').addEventListener('click',()=>{
    const side=$('photo-side').value,p=photos[side];if(!p||!model)return;
    if($('side').value!=='both'&&$('side').value!==side){$('side').value=side;fit();}
    editingPhoto={side, photo:[], board:[]};
    $('photo-image').src=p.url;$('photo-reference').hidden=false;photoControls();
    $('photo-status').textContent=`Click four widely spaced landmarks around the ${side} photo in order.`;
  });
  $('photo-image').addEventListener('click',e=>{
    if(!editingPhoto||editingPhoto.photo.length>=4)return;
    const image=$('photo-image'),r=image.getBoundingClientRect(),x=(e.clientX-r.left)/r.width,y=(e.clientY-r.top)/r.height;
    editingPhoto.photo.push([x*image.naturalWidth,y*image.naturalHeight]);
    const mark=document.createElement('span');mark.className='photo-landmark';mark.textContent=String(editingPhoto.photo.length);
    Object.assign(mark.style,{left:`${x*100}%`,top:`${y*100}%`});$('photo-reference').append(mark);
    if(editingPhoto.photo.length===4){$('photo-reference').hidden=true;$('photo-status').textContent=`Click the same four locations on the ${editingPhoto.side} board view, in the same order.`;}
  });
  function markBoardPhoto(v,sx,sy){
    const edit=editingPhoto;if(!edit||edit.photo.length!==4||v.side!==edit.side)return;
    edit.board.push([camera.x+(sx-v.left-v.width/2)*v.mirror/camera.scale,camera.y+(sy-canvas.clientHeight/2)/camera.scale]);
    if(edit.board.length<4){$('photo-status').textContent=`Board landmark ${edit.board.length}/4. Click the next matching point.`;draw();return;}
    try {
      const target=edit.side==='bottom'?edit.board.map(([x,y])=>[-x,y]):edit.board;
      const h=window.HCInspectPhoto.solve(edit.photo,target);
      if(!h||!window.HCInspectPhoto.canRender(photos[edit.side].image,h))throw new Error('Invalid landmarks');
      photos[edit.side].H=h;clearPhotoEditor();$('photo-status').textContent='Photo aligned. Adjust opacity to compare pads. The board and source photo were not changed.';
    }catch(e){clearPhotoEditor();$('photo-status').textContent='The landmarks could not be aligned. Pick four spread-out points in matching order.';}
  }
  $('search').addEventListener('submit', e => { e.preventDefault(); if ($('query').value.trim()) probeText($('query').value.trim()); });
  function options(el, files, empty) {
    el.replaceChildren(...(files.length ? files.map(f => new Option(f,f)) : [new Option(empty,'')])); el.disabled=!files.length;
  }
  async function loadBoard(file) {
    const revision=++boardRevision;
    ++searchRevision; pdfMatch=''; $('hits').replaceChildren();
    if (pdf) $('pdf-status').textContent='Use page controls or search for an exact reference or net name.';
    $('pdf-paper').querySelectorAll('.pdf-mark').forEach(mark=>mark.remove());
    model=null; pads=[]; components=[]; names=new Set(); padNets=new Map(); extent=null; selection=null;selectedNet=null;selectedRef=null;
    resetPhotos();updatePins();draw();
    $('board-status').textContent=file ? 'Loading boardview…' : 'No boardview in this folder.';
    if (!file) return;
    try {
      const data=await json(api('board',file)); if (revision!==boardRevision) return;
      pads=(data.pads || []).filter(valid);
      if (!pads.length) throw new Error('No pad coordinates found.');
      model=data; components=componentBounds(data);
      for (const p of pads) {
        if (p.ref) names.add(cap(p.ref));
        const key=netKey(p);
        if (p.net) names.add(cap(p.net));
        if (key!=null) {
          if (!padNets.has(key)) padNets.set(key,[]); padNets.get(key).push(p);
        }
      }
      cacheExtent(); $('board-status').textContent=`${pads.length} pads · ${padNets.size} nets`; photoControls(); fit();
      if (pdf) void showPage(pageNo);
    } catch(e) { if (revision===boardRevision) $('board-status').textContent=e.message; }
  }
  async function textFor(doc,n) {
    if (doc!==pdf) return [];
    if (!pdfText.has(n)) pdfText.set(n, doc.getPage(n).then(p => p.getTextContent()).then(t => t.items.filter(i => typeof i.str==='string')));
    return pdfText.get(n);
  }
  async function showPage(n, anchor=null) {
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
      if (anchor) {
        const scroller=$('pdf-scroll'), paper=$('pdf-paper');
        scroller.scrollLeft=paper.offsetLeft+anchor.rx*v.width-anchor.x;
        scroller.scrollTop=anchor.ry*v.height-anchor.y;
      } else if (first) $('pdf-scroll').scrollTop=Math.max(0,first.offsetTop-$('pdf-scroll').clientHeight/3);
      else $('pdf-scroll').scrollTop=0;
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
  $('pdf-scroll').addEventListener('wheel',e=>{
    if (!pdf || e.shiftKey) return;
    const canvas=$('pdf-paper').querySelector('canvas'); if (!canvas || !e.deltaY) return;
    e.preventDefault();
    const r=canvas.getBoundingClientRect(), s=$('pdf-scroll').getBoundingClientRect();
    const anchor={rx:(e.clientX-r.left)/r.width,ry:(e.clientY-r.top)/r.height,x:e.clientX-s.left,y:e.clientY-s.top};
    const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?120:1);
    zoom=Math.min(8,Math.max(.4,zoom*Math.exp(-delta*.0018)));
    void showPage(pageNo,anchor);
  },{passive:false});
  document.addEventListener('keydown',e=>{
    if (!pdf || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.target.closest?.('input,select,textarea,[contenteditable]')) return;
    if (e.key!=='ArrowLeft' && e.key!=='ArrowRight') return;
    e.preventDefault(); void showPage(pageNo+(e.key==='ArrowRight'?1:-1));
  });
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
