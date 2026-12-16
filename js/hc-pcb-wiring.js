/* Read-only copper connectivity for the schematic and PCB trace feedback.
   Net names are claims, not edges. Never change a pin/net/wire from this audit. */
"use strict";

const HCPcbWiring = {
  result:null,
  scan(){
    const nodes=[], parent=[];
    const add = o => {o.i=nodes.length; nodes.push(o); parent.push(o.i); return o;};
    const root = i => {while (parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i];}return i;};
    const join=(a,b)=>{parent[root(a.i)]=root(b.i);};
    const tracks=State.traces.filter(t=>t.points.length>1).map(t=>add({t,net:t.netId,box:traceBBox(t)}));
    const vias=State.vias.map(v=>add({v,net:v.netId}));
    const pads=[];
    for (const c of State.components){
      const fp=compFootprint(c);
      c.pins.forEach((pin,i)=>{
        const f=fp.pins[i]; if (!f || f.name==='NPTH' || (!pin.netId && /^(MP|MH)$/i.test(pin.num))) return;
        const pt=pinWorldPos(c,f);
        pads.push(add({c,pin,f,pt,key:c.id+':'+i,idx:i,net:pin.netId,tht:f.shape==='circle' && f.tht!==false,
          r:Math.hypot(f.w,f.h)*State.pxPerMm*(c.scale||1)/2}));
      });
    }
    // painted copper planes (copper pen): one node per plane, joined to whatever copper it covers
    const planes=(typeof HCPlane!=='undefined'?HCPlane.planes():[]).map(pl=>add({pl,net:pl.netId}));
    for(const a of planes){
      for(const b of tracks) if(HCPlane.touchTrace(a.pl,b.t)) join(a,b);
      for(const b of vias) if(HCPlane.touchVia(a.pl,b.v)) join(a,b);
      for(const b of pads) if(HCPlane.touchPad(a.pl,b.c,b.f)) join(a,b);
      for(const b of planes) if(a!==b && HCPlane.touchPlane(a.pl,b.pl)) join(a,b);
    }
    // pads sharing a number on one part (e.g. a tactile switch's 1/1 and 2/2 legs) are joined inside the part
    const byNum=new Map(); for(const a of pads){ const k=a.c.id+'#'+a.pin.num; if(byNum.has(k)) join(a,byNum.get(k)); else byNum.set(k,a); }
    for (let i=0;i<tracks.length;i++) for(let j=i+1;j<tracks.length;j++){
      const a=tracks[i], b=tracks[j];
      if(a.t.side===b.t.side && bboxOverlap(a.box,b.box) && tracesOverlap(a.t,b.t)) join(a,b);
    }
    for (const a of vias){
      const v=a.v, r=v.r||State.viaR;
      for (const b of tracks){
        const q=b.box;
        if(v.x+r>=q.minX && v.x-r<=q.maxX && v.y+r>=q.minY && v.y-r<=q.maxY && viaTouchesTrace(v,b.t)) join(a,b);
      }
      for(const b of pads){
        if((b.tht || viaOnSide(v,b.c.side)) && pinEdgeDist(b.c,b.f,v.x,v.y)<=r) join(a,b);
      }
    }
    for (const a of pads) for(const b of tracks){
      if(!a.tht && a.c.side!==b.t.side) continue;
      const q=b.box, {x,y}=a.pt, r=a.r;
      if(x+r<q.minX || x-r>q.maxX || y+r<q.minY || y-r>q.maxY) continue;
      const ps=b.t.points;
      if(b.t.mod){ if(traceContactPts(b.t).some(q=>pinEdgeDist(a.c,a.f,q.x,q.y)<=(b.t.width||3)/2+2)) join(a,b); continue; }   // insulated wire: ends only
      for(let k=1;k<ps.length;k++) if(padHitsSeg(a.c,a.f,ps[k-1],ps[k],(b.t.width||3)/2,0)) {join(a,b);break;}
    }
    const groups=new Map();
    for(const n of nodes){
      const id=root(n.i);
      if(!groups.has(id)) groups.set(id,{nets:new Set(), pads:[], conflict:false});
      const g=groups.get(id);
      if(n.net!=null) g.nets.add(n.net);
      if(n.pin) {g.pads.push(n); if(n.pin.nc) g.nc=true;}
    }
    for(const g of groups.values()){
      g.conflict=g.nets.size>1 || (g.nc && g.nets.size>0);
      g.confirmed=!g.conflict && g.pads.filter(n=>n.net!=null && !n.pin.nc).length>=2;
    }
    const byNet=new Map(), byPad=new Map(), byTrace=new Map(), issues=[];
    for(const a of pads) if(a.net!=null && !a.pin.nc){
      if(!byNet.has(a.net)) byNet.set(a.net,new Set());
      byNet.get(a.net).add(root(a.i));
    }
    const splitNets=[...byNet].filter(([,g])=>g.size>1).length;
    for(const [id, g] of groups){
      for(const a of g.pads){
        const state=g.conflict?'conflict':a.pin.nc?'nc':a.net==null?'unassigned':g.confirmed?'linked':'unverified';
        const islands=a.net==null?null:byNet.get(a.net);
        const island=islands?.size>1 ? [...islands].indexOf(id)+1 : 0;
        byPad.set(a.key,{state,island,group:id});
        if(!['nc','linked'].includes(state) || island) issues.push({ref:a.c.ref,pin:a.pin.num,c:a.c,idx:a.idx,state,island});
      }
    }
    for(const a of tracks) byTrace.set(a.t,groups.get(root(a.i)));
    return {byPad,byTrace,issues,splitNets,linked:[...byPad.values()].filter(a=>a.state==='linked').length,
      conflicts:[...groups.values()].filter(g=>g.conflict).length};
  },
  refresh(){
    this.result=this.scan();
    const {linked,splitNets,conflicts}=this.result;
    $("#sch-pcb-check").textContent=`PCB wiring: ${linked} linked pads · ${splitNets} split nets · ${conflicts} conflicts`;
    this.suggestGround();
    return this.result;
  },
  reportTrace(t){
    const result=this.scan(), g=result.byTrace.get(t);
    const out=$("#pcb-wire-feedback");
    if(!g || !out) return;
    const refs=[...new Set(g.pads.filter(p=>p.net!=null && !p.pin.nc).map(p=>p.c.ref+'.'+p.pin.num))];
    out.textContent=g.conflict?'Last trace: conflicting nets — check the copper':g.confirmed?
      `Last trace: ${refs.slice(0,4).join(' ↔ ')}${refs.length>4?' …':''} · linked in schematic`:
      'Last trace: no pad-to-pad link verified yet';
  },
  // The biggest unnamed net is almost always ground; offer to name it so it draws as GND symbols.
  suggestGround(){
    const btn=$("#sch-name-gnd"); if(!btn) return;
    if(State.components.length) this.pinRole(State.components[0],0);
    const net=getNet(this._roles?.gnd);
    const show=net && !schIsPowerNet(net) && !State.nets.some(n=>schIsGroundNet(n));
    btn.style.display=show?'':'none';
    if(show){ btn.textContent=`Name ${net.name} as GND`; btn.title=`${net.name} connects the most pins (${State.components.reduce((t,c)=>t+c.pins.filter(p=>p.netId===net.id).length,0)}), so it is probably ground. Naming it GND draws ground symbols instead of long wires. Undoable.`; btn.dataset.net=net.id; }
  },
  layoutMode(){ try { return localStorage.getItem('pcbreveng.sch.layout') || 'pcb'; } catch(e){ return 'pcb'; } },
  // Nets that still need schematic wiring: every named/auto net with 2+ placed pins (power
  // nets use symbols). Grouped by NET, not copper island, so a copper conflict elsewhere never
  // hides a part's wiring; unverified or split copper is drawn dashed.
  islands(comps,geo){
    const res=this.result||(this.result=this.scan());
    const wired=new Set();
    for(const info of schConnectivity(comps,geo,true).values())
      for(const grp of info.groups) if(grp.length>1) for(const q of grp) wired.add(q.key);
    const groups=new Map();
    for(const c of comps){
      const g=geo.get(c.id); if(!g || !Number.isFinite(c.schX)) continue;
      c.pins.forEach((pin,i)=>{
        if(!pin.netId || pin.nc || !g.pins[i]) return;
        const net=getNet(pin.netId); if(!net || schIsPowerNet(net)) return;
        const q=schPinPos(c,i,geo); if(!q) return;
        if(!groups.has(net.id)) groups.set(net.id,{net,pins:[],wired:0,copper:new Set(),verified:true});
        const G=groups.get(net.id), a=res.byPad.get(c.id+':'+i);
        G.pins.push({c,i,q}); if(wired.has(c.id+':'+i)) G.wired++;
        if(a){ G.copper.add(a.group); if(a.state!=='linked') G.verified=false; } else G.verified=false;
      });
    }
    const out=[...groups.values()].filter(G=>G.pins.length>1 && G.wired<G.pins.length);
    for(const G of out) G.island=G.copper.size>1 ? G.copper.size : 0;
    return out;
  },
  // Minimum spanning tree between pins; edges as [pinA,pinB] in Prim order (A already in tree).
  tree(pins){
    const n=pins.length, inT=Array(n).fill(false), d=Array(n).fill(Infinity), from=Array(n).fill(0), out=[];
    inT[0]=true;
    for(let i=1;i<n;i++) d[i]=Math.hypot(pins[i].q.x-pins[0].q.x,pins[i].q.y-pins[0].q.y);
    for(let k=1;k<n;k++){
      let b=-1,bd=Infinity; for(let i=0;i<n;i++) if(!inT[i]&&d[i]<bd){bd=d[i];b=i;}
      if(b<0) break; inT[b]=true; out.push([pins[from[b]],pins[b]]);
      for(let i=0;i<n;i++) if(!inT[i]){const v=Math.hypot(pins[i].q.x-pins[b].q.x,pins[i].q.y-pins[b].q.y); if(v<d[i]){d[i]=v;from[i]=b;}}
    }
    return out;
  },
  boxes(comps,geo){
    return comps.filter(c=>geo.has(c.id)&&Number.isFinite(c.schX)).map(c=>{
      const g=geo.get(c.id), r=schRotOf(c)%180!==0, w=(r?g.h:g.w)/2-.4, h=(r?g.w:g.h)/2-.4;   // drawn body, pin tips stay outside
      return [c.schX-w,c.schY-h,c.schX+w,c.schY+h];
    });
  },
  // Board → schematic mapping: best-fit scale + offset of the parts, plus a smooth
  // per-part correction so board traces land between the symbols they connect.
  warp(comps){
    const P=comps.filter(c=>Number.isFinite(c.schX));
    if(P.length<2) return null;
    const mx=P.reduce((t,c)=>t+c.x,0)/P.length, my=P.reduce((t,c)=>t+c.y,0)/P.length;
    const sx=P.reduce((t,c)=>t+c.schX,0)/P.length, sy=P.reduce((t,c)=>t+c.schY,0)/P.length;
    let num=0,den=0; for(const c of P){ num+=(c.x-mx)*(c.schX-sx)+(c.y-my)*(c.schY-sy); den+=(c.x-mx)**2+(c.y-my)**2; }
    const k=den>0?num/den:1/(State.pxPerMm||10);
    const res=P.map(c=>({x:c.x,y:c.y,dx:c.schX-(sx+(c.x-mx)*k),dy:c.schY-(sy+(c.y-my)*k)}));
    return q=>{
      let W=0,X=0,Y=0;
      for(const r of res){ const w=1/(((q.x-r.x)**2+(q.y-r.y)**2)*k*k+4); W+=w; X+=w*r.dx; Y+=w*r.dy; }
      return {x:sx+(q.x-mx)*k+X/W, y:sy+(q.y-my)*k+Y/W};
    };
  },
  // Grid router (KiCad-like orthogonal wires): avoids symbol bodies, other nets' runs and
  // needless bends; joins each pin to the net's existing tree (T junctions). Cached.
  routeAll(comps,geo){
    const mode=this.layoutMode();
    const key=JSON.stringify([mode,comps.map(c=>[c.schX,c.schY,c.schRot,c.schFlipH,c.schFlipV,c.pins.map(p=>p.netId)]),
      State.schWires.map(w=>w.points.length+':'+w.netId),State.traces.length]);
    if(this._cache?.key===key) return this._cache.routes;
    const G=SCH_GRID, boxes=this.boxes(comps,geo), nets=this.islands(comps,geo);
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(const [l,t,r,b] of boxes){x0=Math.min(x0,l);y0=Math.min(y0,t);x1=Math.max(x1,r);y1=Math.max(y1,b);}
    const routes=[];
    if(!Number.isFinite(x0)){ this._cache={key,routes}; return routes; }
    const M=14*G; x0=Math.floor((x0-M)/G)*G; y0=Math.floor((y0-M)/G)*G;
    const W=Math.ceil((x1+M-x0)/G)+1, H=Math.ceil((y1+M-y0)/G)+1, N=W*H;
    const cell=q=>{const ix=Math.round((q.x-x0)/G), iy=Math.round((q.y-y0)/G); return ix<0||iy<0||ix>=W||iy>=H?-1:ix+iy*W;};
    const pt=n=>({x:x0+(n%W)*G, y:y0+Math.floor(n/W)*G});
    const blocked=new Uint8Array(N), usedH=new Uint8Array(N), usedV=new Uint8Array(N);
    for(const [l,t,r,b] of boxes){
      for(let iy=Math.ceil((t-.2-y0)/G); iy<=Math.floor((b+.2-y0)/G); iy++)
        for(let ix=Math.ceil((l-.2-x0)/G); ix<=Math.floor((r+.2-x0)/G); ix++) if(ix>=0&&iy>=0&&ix<W&&iy<H) blocked[ix+iy*W]=1;
    }
    const warp=mode==='board-trace'?this.warp(comps):null;
    const DX=[1,-1,0,0], DY=[0,0,1,-1];
    const astar=(start,goal,partner,pref)=>{
      const S=N*5, g=new Float32Array(S).fill(Infinity), from=new Int32Array(S).fill(-1);
      const heap=[], push=(f,s)=>{heap.push([f,s]);let i=heap.length-1;while(i){const j=(i-1)>>1;if(heap[j][0]<=heap[i][0])break;[heap[i],heap[j]]=[heap[j],heap[i]];i=j;}};
      const pop=()=>{const top=heap[0],last=heap.pop();if(heap.length){heap[0]=last;let i=0;for(;;){const l=2*i+1,r=l+1;let m=i;if(l<heap.length&&heap[l][0]<heap[m][0])m=l;if(r<heap.length&&heap[r][0]<heap[m][0])m=r;if(m===i)break;[heap[i],heap[m]]=[heap[m],heap[i]];i=m;}}return top;};
      const px=partner%W, py=Math.floor(partner/W), h=n=>(Math.abs(n%W-px)+Math.abs(Math.floor(n/W)-py))*.35;
      const s0=start*5+4; g[s0]=0; push(h(start),s0);
      let n=0;
      while(heap.length && n++<120000){
        const [,s]=pop(), c=Math.floor(s/5), d=s%5;
        if(goal.has(c) && c!==start){ const path=[]; let k=s; while(k>=0){ path.push(Math.floor(k/5)); k=from[k]; } return path.reverse(); }
        const cx=c%W, cy=Math.floor(c/W);
        for(let e=0;e<4;e++){
          if(d<4 && (e^1)===d) continue;
          const nx=cx+DX[e], ny=cy+DY[e]; if(nx<0||ny<0||nx>=W||ny>=H) continue;
          const m=nx+ny*W; if(blocked[m] && !goal.has(m)) continue;
          const hz=e<2;
          const cost=(pref&&pref.has(m)?.35:1)+(d<4&&d!==e?2.5:0)+(hz?usedH[m]:usedV[m])*14+(hz?usedV[m]:usedH[m])*1.2;
          const ns=m*5+e, ng=g[s]+cost;
          if(ng<g[ns]){ g[ns]=ng; from[ns]=s; push(ng+h(m),ns); }
        }
      }
      return null;
    };
    nets.sort((A,B)=>{const span=P=>{const xs=P.pins.map(q=>q.q.x),ys=P.pins.map(q=>q.q.y);return Math.max(...xs)-Math.min(...xs)+Math.max(...ys)-Math.min(...ys);};return span(A)-span(B);});
    for(const Gn of nets){
      let pref=null;
      if(warp){
        pref=new Set();
        for(const t of State.traces) if(t.netId===Gn.net.id) for(let k=1;k<t.points.length;k++){
          const a=warp(t.points[k-1]), b=warp(t.points[k]), n=Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/(G/2)));
          for(let j=0;j<=n;j++){ const c=cell({x:a.x+(b.x-a.x)*j/n,y:a.y+(b.y-a.y)*j/n}); if(c>=0) pref.add(c); }
        }
      }
      const pinAt=new Map(); for(const P of Gn.pins){ const c=cell(P.q); if(c>=0){ pinAt.set(c,P); blocked[c]=0; } }
      const tree=new Set(), paths=[], junctions=[];
      const first=Gn.pins[0]; tree.add(cell(first.q));
      for(const [A,B] of this.tree(Gn.pins)){
        const sc=cell(B.q), ac=cell(A.q); let path=sc>=0&&ac>=0?astar(sc,tree,ac,pref):null;
        if(!path || path.length<2){                                  // no grid path: plain elbow
          paths.push({pts:[B.q,{x:A.q.x,y:B.q.y},A.q],a:B,b:A}); tree.add(sc); continue;
        }
        const pts=[B.q]; let prev=null;
        for(let k=0;k<path.length;k++){
          const q=pt(path[k]);
          if(k>0){ const hz=Math.abs(q.y-pt(path[k-1]).y)<1e-6; (hz?usedH:usedV)[path[k]]++; (hz?usedH:usedV)[path[k-1]]++; }
          const dir=k>0?(Math.abs(q.y-pt(path[k-1]).y)<1e-6?'h':'v'):null;
          if(k>0 && k<path.length-1 && dir===prev) pts[pts.length-1]=q; else if(k>0) pts.push(q);
          prev=dir; tree.add(path[k]);
        }
        const endCell=path[path.length-1], endPin=pinAt.get(endCell);
        if(endPin) pts[pts.length-1]=endPin.q; else junctions.push(pt(endCell));
        paths.push({pts:this.clean(pts),a:B,b:endPin||null});
      }
      routes.push({G:Gn,paths,junctions});
    }
    this._cache={key,routes,warp};
    return routes;
  },
  clean(pts){
    const out=[];
    for(const q of pts){
      if(out.length && Math.hypot(q.x-out[out.length-1].x,q.y-out[out.length-1].y)<1e-6) continue;
      if(out.length>=2){ const a=out[out.length-2], b=out[out.length-1];
        if((Math.abs(a.x-b.x)<1e-6&&Math.abs(b.x-q.x)<1e-6)||(Math.abs(a.y-b.y)<1e-6&&Math.abs(b.y-q.y)<1e-6)){ out[out.length-1]=q; continue; } }
      out.push(q);
    }
    return out;
  },
  drawWires(ctx,comps,geo){
    this.labelRects=[];
    if(!this.result) return;
    const S=p=>({x:schX2S(p.x),y:schY2S(p.y)});
    const routes=$("#sch-pcb-overlay").checked ? this.routeAll(comps,geo) : [];
    const focus=Sch.hotPin ? {comp:Sch.hotPin.comp,pinIdx:Sch.hotPin.pin} : UI.sel;
    const hotNet=focus?.comp && focus.pinIdx!=null ? focus.comp.pins[focus.pinIdx]?.netId : null;
    ctx.save(); ctx.lineJoin='round'; ctx.lineCap='round';
    // board outline (board-tracing layout): faint, like the pencil outline on paper
    const warp=this._cache?.warp;
    if(warp && typeof HCBoard!=='undefined'){
      const ol=HCBoard.outlinePoly?.();
      if(ol && ol.length>2){ ctx.strokeStyle='rgba(200,200,200,.25)'; ctx.setLineDash([4,4]); ctx.lineWidth=1; ctx.beginPath();
        ol.forEach((q,i)=>{const s=S(warp(q)); i?ctx.lineTo(s.x,s.y):ctx.moveTo(s.x,s.y);}); ctx.closePath(); ctx.stroke(); ctx.setLineDash([]); }
    }
    for(const R of routes){
      const hot=hotNet!=null && R.G.net.id===hotNet;
      ctx.strokeStyle=R.G.net.color||'#5cdda2';
      ctx.lineWidth=hot?2.8:1.7; ctx.globalAlpha=hot||hotNet==null?1:.45;
      ctx.setLineDash(R.G.verified&&!R.G.island?[]:[6,4]);
      ctx.beginPath();
      for(const P of R.paths){ const sp=P.pts.map(S); ctx.moveTo(sp[0].x,sp[0].y); for(const q of sp.slice(1)) ctx.lineTo(q.x,q.y); }
      ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle=ctx.strokeStyle;
      for(const q of [...R.G.pins.map(P=>P.q),...R.junctions]){const s=S(q);ctx.beginPath();ctx.arc(s.x,s.y,R.junctions.includes(q)?2.6:2,0,Math.PI*2);ctx.fill();}
    }
    ctx.globalAlpha=1; ctx.restore();
    if(!Sch.hidden().nets) this.drawNetNames(ctx,comps,geo,routes);
  },
  // One net name per net, on its own wire, never over a symbol; drag it along the wire.
  drawNetNames(ctx,comps,geo,routes){
    if(Sch.zoom<1.6) return;
    const segs=new Map(), add=(net,a,b)=>{ if(!segs.has(net.id)) segs.set(net.id,{net,list:[]}); segs.get(net.id).list.push([a,b]); };
    for(const R of routes) for(const P of R.paths) for(let k=1;k<P.pts.length;k++) add(R.G.net,P.pts[k-1],P.pts[k]);
    for(const w of State.schWires){ const net=getNet(schWireNet(w)); if(!net || schIsPowerNet(net)) continue;
      for(let k=1;k<w.points.length;k++) add(net,w.points[k-1],w.points[k]); }
    const boxes=this.boxes(comps,geo), taken=[], fs=1.15, z=Sch.zoom;
    ctx.save(); ctx.font=Math.max(9,fs*z)+'px sans-serif'; ctx.textBaseline='bottom'; ctx.textAlign='left';
    const free=(r)=>!boxes.some(([l,t,R,b])=>r[0]<R&&r[2]>l&&r[1]<b&&r[3]>t)&&!taken.some(q=>r[0]<q[2]&&r[2]>q[0]&&r[1]<q[3]&&r[3]>q[1]);
    for(const {net,list} of segs.values()){
      if(/^N\$\d+$/.test(net.name) && $("#sch-hide-autonames")?.checked) continue;
      const tw=ctx.measureText(net.name).width/z+.4, th=fs+.3;
      const rectAt=(q,hz)=>hz?[q.x-tw/2,q.y-th-.15,q.x+tw/2,q.y-.15]:[q.x+.3,q.y-th/2,q.x+.3+tw,q.y+th/2];
      let best=null;
      if(net.schLabel){
        for(const [a,b] of list){ const dx=b.x-a.x, dy=b.y-a.y, L2=dx*dx+dy*dy||1;
          const t=Math.max(0,Math.min(1,((net.schLabel.x-a.x)*dx+(net.schLabel.y-a.y)*dy)/L2)), q={x:a.x+t*dx,y:a.y+t*dy};
          const d=Math.hypot(q.x-net.schLabel.x,q.y-net.schLabel.y); if(!best||d<best.d) best={d,q,hz:Math.abs(dy)<Math.abs(dx)}; }
      } else {
        let score=-Infinity;
        for(const [a,b] of list){ const hz=Math.abs(b.y-a.y)<Math.abs(b.x-a.x), L=Math.hypot(b.x-a.x,b.y-a.y);
          for(const t of [.5,.3,.7,.15,.85]){ const q={x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t}, r=rectAt(q,hz);
            const sc=(free(r)?1000:0)+(hz&&L>=tw?200:0)+L-Math.abs(t-.5)*2; if(sc>score){score=sc;best={q,hz};} } }
      }
      if(!best) continue;
      const r=rectAt(best.q,best.hz); taken.push(r);
      const X=schX2S(r[0]), Y=schY2S(r[1]), Wd=(r[2]-r[0])*z, Hd=(r[3]-r[1])*z;
      ctx.fillStyle='rgba(13,17,23,.85)'; ctx.fillRect(X,Y,Wd,Hd);
      ctx.fillStyle=net.color||'#9fd8ff'; ctx.fillText(net.name,X+.2*z,Y+Hd);
      this.labelRects.push({net,x:X,y:Y,w:Wd,h:Hd});
    }
    ctx.restore();
  },
  hitLabel(sx,sy){ return (this.labelRects||[]).find(r=>sx>=r.x&&sx<=r.x+r.w&&sy>=r.y&&sy<=r.y+r.h)||null; },
  // Net of a PCB-derived (overlay) wire under the cursor (schematic mm), or null.
  hitDerived(mx,my){
    const tol=5/Sch.zoom;
    for(const R of (this._cache?.routes||[])) for(const P of R.paths) for(let k=1;k<P.pts.length;k++){
      const a=P.pts[k-1], b=P.pts[k], dx=b.x-a.x, dy=b.y-a.y, L2=dx*dx+dy*dy||1;
      const t=Math.max(0,Math.min(1,((mx-a.x)*dx+(my-a.y)*dy)/L2));
      if(Math.hypot(a.x+t*dx-mx,a.y+t*dy-my)<=tol) return R.G.net.id;
    }
    return null;
  },
  // Inferred IC pin role when the pin has no name: GND?/VCC? from the board's nets, NC, else IO.
  pinRole(c,i){
    const pin=c.pins[i]; if(!pin) return '';
    if(pin.nc || !pin.netId) return 'NC';
    const key=State.components.length+'|'+State.nets.length+'|'+State.components.reduce((t,x)=>t+x.pins.filter(p=>p.netId).length,0);
    if(this._roles?.key!==key){
      const count=new Map(); for(const x of State.components) for(const p of x.pins) if(p.netId) count.set(p.netId,(count.get(p.netId)||0)+1);
      let gnd=null; for(const [n,k] of count) if(k>=5 && (gnd==null||k>count.get(gnd))) gnd=n;
      const named=[...State.nets].find(n=>schIsGroundNet?.(n)); if(named) gnd=named.id;
      const caps=new Map();
      for(const x of State.components) if(/^C\d/i.test(x.ref) && x.pins.length===2){
        const [p,q]=x.pins; const o=p.netId===gnd?q.netId:q.netId===gnd?p.netId:null; if(o) caps.set(o,(caps.get(o)||0)+1); }
      let vcc=null; for(const [n,k] of caps) if(k>=2 && (vcc==null||k>caps.get(vcc))) vcc=n;
      this._roles={key,gnd,vcc};
    }
    return pin.netId===this._roles.gnd?'GND?':pin.netId===this._roles.vcc?'VCC?':'IO';
  },
  // Beside each passive/connector pin, name the IC pin it reaches through the net (e.g. U1:18 VDD).
  drawPinRefs(ctx,comps,geo){
    if(Sch.zoom<2.4) return;
    const ic=new Map();
    for(const c of comps){
      const g=geo.get(c.id); if(!g?.isBox) continue;
      c.pins.forEach(pn=>{ if(pn.netId && !pn.nc){ if(!ic.has(pn.netId)) ic.set(pn.netId,[]); ic.get(pn.netId).push(`${c.ref}:${pn.num}${pn.name?' '+pn.name:''}`); } });
    }
    ctx.save(); ctx.font=Math.max(8,1*Sch.zoom)+'px sans-serif'; ctx.fillStyle='#c9a3ff';
    for(const c of comps){
      const g=geo.get(c.id); if(!g || g.isBox) continue;
      c.pins.forEach((pn,i)=>{
        const refs=ic.get(pn.netId); const pg=g.pins[i]; if(!refs||!pg) return;
        const net=getNet(pn.netId); if(schIsPowerNet(net) || pn.netId===this._roles?.gnd) return;
        const q=schPinPos(c,i,geo); if(!q) return;
        const ang=schPinEffAngle(c,pg); const out=(ang+180)%360, r=out*Math.PI/180;
        const x=schX2S(q.x)+Math.cos(r)*.8*Sch.zoom, y=schY2S(q.y)-Math.sin(r)*.8*Sch.zoom;
        ctx.textAlign=out===180?'right':out===0?'left':'center';
        const text=refs.slice(0,2).join(', ')+(refs.length>2?' …':'');
        ctx.fillText(text,x,y+(out===90?-2:out===270?Math.max(8,Sch.zoom):-2));
      });
    }
    ctx.restore();
  },
  // Turn routed PCB-derived wires into normal, editable schematic wires (all nets, or one).
  materialize(netId=null,quiet=false){
    if(mpDenied("editSchBom","create schematic wires")) return 0;
    this.refresh();
    const routes=this.routeAll(State.components,Sch.geo()).filter(R=>netId==null||R.G.net.id===netId);
    const add=[];
    for(const R of routes) for(const P of R.paths){
      const pts=P.pts.map(q=>({x:q.x,y:q.y}));
      add.push({id:nextId(),netId:R.G.net.id,points:pts,a:{comp:P.a.c.id,pin:P.a.i},b:P.b?{comp:P.b.c.id,pin:P.b.i}:null});
    }
    if(!add.length){ if(!quiet) UI.toast("No PCB-derived wires to convert"); return 0; }
    pushUndo("PCB wires → schematic wires");
    State.schWires.push(...add); schFreezeWired(State.components,add);
    this._cache=null; markDirty(); Sch.render();
    if(!quiet) UI.toast(`${add.length} schematic wires created from PCB copper — drag segments/corners to tidy them (undoable)`);
    return add.length;
  },
  openReview(){
    const r=this.refresh(); Sch.render();
    const list=$("#sch-pcb-issues"), dialog=$("#sch-pcb-dialog");
    list.replaceChildren();
    for(const a of r.issues){
      const button=document.createElement('button'); button.type='button';
      const why={linked:'linked on a separate copper island',conflict:'touches conflicting copper',unassigned:'no assigned net',unverified:'no path to another assigned pad'}[a.state];
      button.textContent=`${a.ref}.${a.pin} — ${why}`;
      button.onclick=()=>{dialog.close();schJumpToVisual(a.c);};
      list.append(button);
    }
    if(!r.issues.length) list.textContent='No pad issues found by this check.';
    dialog.showModal();
  }
};
