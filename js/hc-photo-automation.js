/* Reviewable photo automation: AutoPlace → correct footprints/pads → AutoTrace. */
"use strict";
const HCPhoto = {
  draft:null, busy:false, activeKind:null,
  el(id){return document.getElementById('hc-photo-'+id);},
  status(text){this.el(this.activeKind==='trace'?'trace-status':'status').textContent=text;},
  layers(){return ['front','back'].map(side=>{const a=UI.activeLayer?.(); return a?.side===side&&a.img?a:State.layers.find(l=>l.side===side&&l.img);}).filter(Boolean);},
  fingerprint(ids=this.layers().map(l=>l.id)){
    const layers=ids.map(id=>State.layers.find(l=>l.id===id));
    return JSON.stringify([activeBoard().id,State.pxPerMm,layers.map(l=>l&&[l.id,l.side,l.imageRev,l.img?.width,l.img?.height,l.url,l.tx,l.ty,l.warp,l.scale,l.rot,l.mirror]),State.components.map(c=>[c.id,c.fpId,c.fpParams,c.x,c.y,c.rot,c.side,c.scale,c.mod,c.pins.map(p=>[p.netId,p.nc])]),State.vias,State.traces]);
  },
  world(l,x,y){const L=layerLinear(l);x-=l.img.width/2;y-=l.img.height/2;return {x:l.tx+L.a*x+L.c*y,y:l.ty+L.b*x+L.d*y};},
  makeImage(l,max){const c=document.createElement('canvas'), s=Math.min(1,max/Math.max(l.img.width,l.img.height)); c.width=Math.round(l.img.width*s);c.height=Math.round(l.img.height*s);c.getContext('2d').drawImage(l.img,0,0,c.width,c.height);return {c,sx:c.width/l.img.width,sy:c.height/l.img.height};},
  canEdit(){return !mpDenied('editObjects','add photo suggestions') && !HCMod.on;},
  async run(kind){
    if(this.busy)return;
    this.activeKind=kind;
    if(!this.canEdit()){this.status('Leave Mod mode and check Live edit permissions first.');return;}
    // AutoTrace follows the Draw-on side only; switch the side to trace the other copper.
    const layers=kind==='trace'?this.layers().filter(l=>l.side===effDrawSide()):this.layers();
    if(!layers.length){this.status('Load a Front or Back PCB photo first.');return;}
    if(kind==='trace'&&!State.components.length){this.status('AutoTrace did not start: place components so their pads can guide the scan.');return;}
    if(kind==='trace'&&!this.el('aligned').checked){this.status('AutoTrace did not start: check “Pads aligned to photos” after verifying alignment.');return;}
    if(kind==='via'&&(!State.layers.some(l=>l.side==='front'&&l.img)||!State.layers.some(l=>l.side==='back'&&l.img))){this.status('Detect Vias needs an aligned Front and Back photo.');return;}
    const review=this.el(kind==='trace'?'trace-review':'review-home');
    if(review)review.append(this.el('review'));
    this.clear();this.busy=true;this.el('place').disabled=this.el('trace').disabled=this.el('via').disabled=true;
    const traceButton=this.el('trace');
    if(kind==='trace'){
      traceButton.textContent='AutoTrace: scanning…';
      this.el('trace-progress').hidden=false;
    }
    try{
      const ids=layers.map(l=>l.id), key=this.fingerprint(ids);
      this.status(kind==='place'?'Scanning the active photo for part footprints…':kind==='via'?'Looking for holes that show on both the front and back photos…':
        `Scanning ${layers.map(l=>l.side==='front'?'Front':'Back').join(' and ')} for copper between pads and vias…`);
      const selected=UI.activeLayer?.(), l=layers.find(p=>p===selected)||layers[0];
      const result=kind==='place'?await this.place(l):kind==='via'?await this.vias():await this.trace(layers);
      if(key!==this.fingerprint(ids)) throw Error('The board changed while scanning. Run the scan again.');
      this.draft={kind,key,ids,rows:result.rows}; this.list();
      if(kind==='via'){this.status(result.rows.length?`${result.rows.length} via candidates (${result.high} high confidence, pre-ticked)${result.learned?`, matched against your ${result.learned} placed vias`:''}. Check each against both photos, then Apply selected.`:'No new via candidates found. Existing vias were not changed.');return;}
      this.status(kind==='place'?(result.rows.length?`${result.rows.length} footprint suggestions. Review and apply, then reposition or resize pads before AutoTrace.`:'No new footprint suggestions. Existing parts were not moved.'):
        result.rows.length ? `Finished: ${result.rows.length} candidate routes; ${result.open} unmatched points; ${result.review} ambiguous regions skipped. Tick routes to preview, then click Apply selected.` :
          `Finished: no new routes found (${result.open} unmatched points; ${result.review} ambiguous regions skipped). Nothing was added. Check photo alignment and trace contrast.`);
    }catch(e){this.status(`${kind==='trace'?'AutoTrace stopped: ':''}${e.name==='TimeoutError'?'The scan timed out. Try again.':e.message||String(e)}`);}
    finally{
      this.busy=false;this.el('place').disabled=traceButton.disabled=this.el('via').disabled=false;
      traceButton.textContent='AutoTrace';this.el('trace-progress').hidden=true;
    }
  },
  async place(l){
    const {c,sx,sy}=this.makeImage(l,1650);
    const keys=['chip2','qfp','dfn','soic','sot23','sod','crystal','sip','jstxh','radial','ecap_smd'];
    const defs=Footprints.catalog.filter(d=>keys.includes(d.id));
    const schema=defs.map(d=>({id:d.id,name:d.name,params:d.params.map(p=>({key:p.key,options:p.options,min:p.min,max:p.max,def:p.def}))}));
    const existing=State.components.filter(p=>p.side===l.side).map(p=>{const q=worldToImagePx(l,p.x,p.y); return [p.ref,Math.round(q.x*sx),Math.round(q.y*sy)];});
    const prompt=`Locate physical electronic components on this PCB photo. Do not infer electrical connections. Return only JSON {"parts":[{"fpId":"chip2","params":{"size":"0603"},"x":123,"y":456,"angle":0,"label":"R or C uncertain","confidence":"low"}]}. Coordinates are centre pixels in the ${c.width} by ${c.height} image (origin top left); angle degrees clockwise from x axis, matching the standard footprint, not merely the body. Prefer up to 45 clearly visible packages. Unknown values and pin numbering remain unverified. Do not place marks, through-holes, silkscreen or solder blobs. Only use these footprint IDs and parameters: ${JSON.stringify(schema)}. These [ref,x,y] centres are already placed; do not add duplicates: ${JSON.stringify(existing.slice(0,180))}. Do not use tools or modify files.`;
    const api=await fetch('/ai/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'hermes-agent',stream:false,messages:[{role:'user',content:[{type:'text',text:prompt},{type:'image_url',image_url:{url:c.toDataURL('image/jpeg',.92)}}]}]}),signal:AbortSignal.timeout(175000)});
    if(!api.ok) throw Error(`AutoPlace AI was unavailable (HTTP ${api.status}).`);
    const text=(await api.json()).choices?.[0]?.message?.content;
    if(typeof text!=='string')throw Error('The AI did not return a placement list.');
    const match=text.match(/\{[\s\S]*\}/); let data;
    try{data=JSON.parse(match?.[0]||'');}catch{throw Error('The AI returned invalid placement JSON. Try a clearer photo.');}
    if(!Array.isArray(data.parts))throw Error('The AI did not return parts.');
    const rows=[], L=layerLinear(l);
    for(const p of data.parts.slice(0,60)){
      const def=defs.find(d=>d.id===p?.fpId);
      if(!def||!Number.isFinite(p.x)||!Number.isFinite(p.y)||p.x<0||p.y<0||p.x>=c.width||p.y>=c.height)continue;
      const params={};
      for(const k of def.params){const v=p.params?.[k.key]; if(k.options?.includes(v)|| (k.type==='int'&&Number.isInteger(v)&&v>=k.min&&v<=k.max))params[k.key]=v;}
      const q=this.world(l,p.x/sx,p.y/sy);
      if(State.components.some(c=>c.side===l.side&&Math.hypot(c.x-q.x,c.y-q.y)<State.pxPerMm*.55)||rows.some(r=>Math.hypot(r.x-q.x,r.y-q.y)<State.pxPerMm*.45))continue;
      const angle=(Number.isFinite(p.angle)?p.angle:0)*Math.PI/180;
      const rot=Math.atan2(L.b*Math.cos(angle)+L.d*Math.sin(angle),L.a*Math.cos(angle)+L.c*Math.sin(angle))*180/Math.PI;
      const label=typeof p.label==='string'?p.label.slice(0,65):def.name;
      rows.push({...q,rot:l.side==='back'?rot+180:rot,fpId:def.id,params,label,side:l.side,
        name:`${label} · ${def.id} · ${p.confidence==='low'?'low confidence':'unverified'}`,pick:false});
    }
    return {rows};
  },
  anchors(side){
    const a=new Map();
    for(const c of State.components){
      if(c.mod)continue;
      const fp=compFootprint(c);
      c.pins.forEach((p,i)=>{
        const f=fp.pins[i];if(!f||p.nc|| (c.side!==side&&!(f.shape==='circle'&&f.tht!==false&&c.fpParams?.plated!=='No')))return;
        a.set(`p:${c.id}:${i}`,{...pinWorldPos(c,f),r:Math.min(f.w,f.h)*State.pxPerMm*(c.scale||1)*.45, node:p, owner:c,label:`${c.ref}.${p.num??i+1}`});
      });
    }
    for(const v of State.vias) if(!v.mod&&viaOnSide(v,side)) a.set(`v:${v.id}`,{x:v.x,y:v.y,r:v.r||State.viaR,node:v,label:`Via ${v.id}`});
    return a;
  },
  async trace(layers){
    const polarity=this.el('polarity').value, sensitivity=+this.el('sensitivity').value;
    const results=await Promise.all(layers.map(async l=>{
      const {c,sx,sy}=this.makeImage(l,1600), L=layerLinear(l), s=Math.sqrt(Math.abs(L.a*L.d-L.b*L.c))||1;
      const a=this.anchors(l.side);
      const anchors=Array.from(a,([id,p])=>{const q=worldToImagePx(l,p.x,p.y);return {id,x:q.x*sx,y:q.y*sy,r:p.r*sx/s};}).filter(p=>p.x>=0&&p.y>=0&&p.x<c.width&&p.y<c.height);
      if(anchors.length<2)return {rows:[],open:anchors.length,review:0};
      const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
      const form=new FormData();form.set('image',blob,'pcb.png');form.set('anchors',JSON.stringify({anchors,polarity,sensitivity,scale:State.pxPerMm*sx/s}));
      const r=await fetch('/api/auto-trace',{method:'POST',body:form,signal:AbortSignal.timeout(40000)});
      if(!r.ok)throw Error(`AutoTrace ${l.side}: HTTP ${r.status}. ${(await r.text()).slice(0,150)}`);
      const out=await r.json();const rows=[];
      for(const t of out.routes){
        const pa=a.get(t.a),pb=a.get(t.b);
        if(!pa||!pb||!Array.isArray(t.points)||t.points.length<2)continue;
        if(pa.node.netId&&pb.node.netId)continue; // do not duplicate or merge existing nets
        const points=t.points.map(([x,y])=>this.world(l,x/sx,y/sy));
        points[0]={x:pa.x,y:pa.y};points[points.length-1]={x:pb.x,y:pb.y};
        rows.push({a:t.a,b:t.b,side:l.side,name:`${l.side}: ${pa.label} ↔ ${pb.label}`,points,pick:false});
      }
      return {rows,open:out.unmatched.length,review:out.review.length};
    }));
    return {rows:results.flatMap(r=>r.rows),open:results.reduce((n,r)=>n+r.open,0),review:results.reduce((n,r)=>n+r.review,0)};
  },
  /* render a layer into a shared world-frame canvas (handles any alignment) */
  renderLayer(l,x0,y0,w,h,s){
    const c=document.createElement('canvas');c.width=w;c.height=h;const g=c.getContext('2d');
    g.fillStyle='#000';g.fillRect(0,0,w,h);
    const L=layerLinear(l);g.setTransform(s,0,0,s,-x0*s,-y0*s);g.translate(l.tx,l.ty);g.transform(L.a,L.b,L.c,L.d,0,0);
    g.drawImage(l.img,-l.img.width/2,-l.img.height/2);return c;
  },
  async vias(){
    const F=State.layers.find(l=>l.side==='front'&&l.img), B=State.layers.find(l=>l.side==='back'&&l.img);
    // world bbox of the front photo
    const L=layerLinear(F), hw=F.img.width/2, hh=F.img.height/2;
    const cs=[[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([u,v])=>({x:F.tx+L.a*u+L.c*v,y:F.ty+L.b*u+L.d*v}));
    const x0=Math.min(...cs.map(p=>p.x)),y0=Math.min(...cs.map(p=>p.y)),x1=Math.max(...cs.map(p=>p.x)),y1=Math.max(...cs.map(p=>p.y));
    const s=Math.min(1.5,3200/Math.max(x1-x0,y1-y0)), w=Math.round((x1-x0)*s), h=Math.round((y1-y0)*s);
    const toC=p=>({x:(p.x-x0)*s,y:(p.y-y0)*s}), pxmm=State.pxPerMm*s;
    const exclude=[], known=[];
    for(const v of State.vias){const q=toC(v);known.push([q.x,q.y]);exclude.push({x:q.x,y:q.y,r:((v.r||State.viaR)*s)+0.35*pxmm});}
    for(const c of State.components){
      const fp=compFootprint(c);
      fp.pins.forEach(fpin=>{const q=toC(pinWorldPos(c,fpin));exclude.push({x:q.x,y:q.y,r:Math.max(fpin.w,fpin.h||fpin.w)/2*pxmm*(c.scale||1)+0.15*pxmm});});
      if(fp.body&&fp.body.w&&c.fpId!=='pad1'&&c.fpId!=='mount'){
        const bw=fp.body.w/2,bh=fp.body.h/2;
        exclude.push({poly:[[-bw,-bh],[bw,-bh],[bw,bh],[-bw,bh]].map(([u,v])=>{const q=toC(compMmToWorld(c,u,v));return [Math.round(q.x),Math.round(q.y)];})});
      }
    }
    const blob=c=>new Promise(r=>c.toBlob(r,'image/png'));
    const form=new FormData();
    form.set('front',await blob(this.renderLayer(F,x0,y0,w,h,s)),'front.png');
    form.set('back',await blob(this.renderLayer(B,x0,y0,w,h,s)),'back.png');
    const num=(id,d)=>{const v=parseFloat((document.getElementById(id)||{}).value);return isFinite(v)?v:d;};
    form.set('meta',JSON.stringify({pxPerMm:pxmm,exclude,known,tolMm:num('hc-via-tol',0.45),minFront:num('hc-via-front',0.55)}));
    const r=await fetch('/api/auto-via',{method:'POST',body:form,signal:AbortSignal.timeout(120000)});
    if(!r.ok)throw Error(`Detect Vias: HTTP ${r.status}. ${(await r.text()).slice(0,150)}`);
    const out=await r.json();
    const sizes=State.vias.map(v=>v.r||State.viaR).sort((a,b)=>a-b);
    const viaR=sizes.length?sizes[sizes.length>>1]:State.viaR;
    const rows=out.candidates.map((k,i)=>({x:k.x/s+x0,y:k.y/s+y0,via:true,r:viaR,conf:k.confidence,
      name:`Via ${i+1} · ${k.confidence} (front ${k.front}, back ${k.back})`,pick:k.confidence==='high'}));
    return {rows,high:rows.filter(r=>r.pick).length,learned:out.learned_from};
  },
  locateRoute(r){
    if(!r?.points.length)return;
    const width=View.split?View.width/2:View.width;
    const xs=r.points.map(p=>p.x),ys=r.points.map(p=>p.y);
    const x=(Math.min(...xs)+Math.max(...xs))/2,y=(Math.min(...ys)+Math.max(...ys))/2;
    View.panX=width/2-x*View.zoom*(View.flip?-1:1);
    View.panY=View.height/2-y*View.zoom;
    requestRender();
  },
  updateReview(){
    const count=this.draft?.rows.filter(r=>r.pick).length||0;
    const apply=this.el('apply');
    apply.disabled=!count;
    apply.textContent=this.draft?.kind==='trace'&&count?`Apply selected (${count})`:'Apply selected';
    const locate=this.el('locate');
    locate.hidden=this.draft?.kind!=='trace'; locate.disabled=!count;
    return count;
  },
  list(){
    const box=this.el('results');box.replaceChildren();
    for(const r of this.draft?.rows||[]){
      const label=document.createElement('label'), input=document.createElement('input');
      input.type='checkbox';input.checked=r.pick;
      input.onchange=()=>{
        r.pick=input.checked;
        const count=this.updateReview();
        if(this.draft?.kind==='trace'){
          this.activeKind='trace';
          if(r.pick)this.draft.focus=r;
          this.status(count?`${count} selected (green; dashed on the opposite side). Use Locate preview if off-screen, then Apply selected to add them.`:'No routes selected. Tick a route to preview it.');
        }
        requestRender();
      };
      label.append(input,document.createTextNode(' '+r.name));box.append(label);
    }
    this.el('decisions').hidden=!this.draft?.rows.length;this.el('all').hidden=this.draft?.kind==='trace';this.updateReview();requestRender();
  },
  clear(){this.draft=null;this.list();},
  apply(){
    const d=this.draft;if(!d||!d.rows.some(r=>r.pick))return;
    this.activeKind=d.kind;
    if(!this.canEdit() || (d.kind==='trace'&&mpDenied('editNets','apply trace connections'))){this.status('These edits are not allowed in the current mode.');return;}
    if(d.key!==this.fingerprint(d.ids)){this.clear();this.status('Board changed since the scan. Rescan before applying.');return;}
    let n=0, skipped=0;
    const record=()=>{if(n===0)pushUndo(d.kind==='place'?'AutoPlace Parts':d.kind==='via'?'Detect Vias':'AutoTrace');n++;};
    const bySide=d.kind==='trace'?{front:this.anchors('front'),back:this.anchors('back')}:null;
    for(const r of d.rows.filter(r=>r.pick)){
      if(d.kind==='via'){
        if(State.vias.some(v=>Math.hypot(v.x-r.x,v.y-r.y)<(v.r||State.viaR)+r.r))continue;
        record();State.vias.push({id:nextId(),x:r.x,y:r.y,r:r.r,hole:State.viaHole,kind:'via',netId:null});
      }else if(d.kind==='place'){
        const fp=generateFootprint(r.fpId,r.params);if(!fp?.pins.length)continue;
        record();const ref=nextRef(refPrefixFor(r.fpId,''));registerRef(ref);
        State.components.push({id:nextId(),ref,fpId:r.fpId,fpParams:fp.params,kicad:fp.kicad||'',x:r.x,y:r.y,rot:r.rot,side:r.side,scale:1,value:'?',part:`Photo suggestion: ${r.label}. Verify footprint, pin 1 and value.`,pins:fp.pins.map(p=>({num:p.num,name:p.name||'',netId:null}))});
      }else{
        const a=bySide[r.side].get(r.a),b=bySide[r.side].get(r.b);
        if(!a||!b||a.node.nc||b.node.nc||(a.owner&&compEditLocked(a.owner))||(b.owner&&compEditLocked(b.owner))||(a.node.netId&&b.node.netId&&a.node.netId!==b.node.netId)){skipped++;continue;}
        record();const netId=a.node.netId||b.node.netId||createNet().id;
        a.node.netId=b.node.netId=netId;
        State.traces.push({id:nextId(),side:r.side,netId,points:r.points,width:Math.max(1,Math.min(State.traceW,State.pxPerMm*.2))});
      }
    }
    this.clear();if(n){markDirty();UI.refreshNets();UI.refreshInspector();requestRender();}
    if(d.kind==='via'){this.status(`${n} via(s) added with no net. They are now anchors for AutoTrace. Ctrl+Z undoes.`);return;}
    if(d.kind==='place'&&n){this.el('aligned').checked=false;this.status(`AutoPlace complete: ${n} parts added. Reposition or rotate them and align their pads, then check Pads aligned and click AutoTrace.`);}
    else {
      const hidden=View.hideTraces?' Traces are hidden: uncheck Hide → Traces to see them.':'';
      const why=skipped?` ${skipped} skipped because a pad is locked or already on a different net.`:'';
      this.status(`${n} route(s) applied on the ${d.rows.find(r=>r.pick)?.side||''} side.${why}${hidden}`);
      if(n){const first=State.traces.slice(-n)[0]; if(first) setTimeout(()=>{this.locateRoute({points:first.points});},0);}
    }
  },
  draw(ctx){
    if(!this.draft)return;
    const layer=View.split?State.layers.find(l=>l.id===View._paneLayerId):UI.activeLayer?.();
    const trace=this.draft.kind==='trace';
    const side=effDrawSide();
    ctx.save();ctx.translate(View.panX+(View._paneDX||0),View.panY);ctx.scale(View.zoom*(View.flip?-1:1),View.zoom);
    const rows=trace?[...this.draft.rows.filter(r=>!r.pick),...this.draft.rows.filter(r=>r.pick)]:this.draft.rows;
    for(const r of rows){
      const offSide=trace && r.side!==side;
      const hasOwnPane=View.split && ['left','right'].some(p=>paneSideOf(p)===r.side);
      if(trace ? offSide && (!r.pick || hasOwnPane || (View.split && View._paneDX>0)) : layer && r.side && layer.side!==r.side) continue;
      ctx.strokeStyle=r.pick?'#50f0ab':r.conf==='low'?'#ff6b6b':'#ffc863';ctx.lineWidth=(r.pick?4:1.5)/View.zoom;ctx.beginPath();
      if(r.points){for(const [i,p] of r.points.entries())i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y);}
      else{ctx.arc(r.x,r.y,r.via?Math.max(r.r*1.6,6/View.zoom):7/View.zoom,0,Math.PI*2);}
      if(trace && r.pick){
        if(offSide)ctx.setLineDash([7/View.zoom,4/View.zoom]);
        ctx.save();ctx.strokeStyle='#101820';ctx.lineWidth=8/View.zoom;ctx.lineJoin=ctx.lineCap='round';ctx.stroke();ctx.restore();
      }
      ctx.stroke();ctx.setLineDash([]);
    }
    ctx.restore();
  },
  install(){
    this.el('place').onclick=()=>this.run('place');this.el('trace').onclick=()=>this.run('trace');this.el('via').onclick=()=>this.run('via');
    this.el('locate').onclick=()=>{const d=this.draft;if(d?.kind==='trace')this.locateRoute(d.focus?.pick?d.focus:d.rows.find(r=>r.pick));};
    this.el('apply').onclick=()=>this.apply();this.el('discard').onclick=()=>{if(this.draft)this.activeKind=this.draft.kind;this.clear();this.status('Preview discarded. Nothing applied.');};
    this.el('all').onclick=()=>{if(!this.draft||this.draft.kind==='trace')return;this.draft.rows.forEach(r=>r.pick=true);this.list();this.el('apply').disabled=false;};
    const draw=window.drawWorld;window.drawWorld=function(ctx){const result=draw.call(this,ctx);HCPhoto.draw(ctx);return result;};
  }
};
document.addEventListener('DOMContentLoaded',()=>HCPhoto.install());
