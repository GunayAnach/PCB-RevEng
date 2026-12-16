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
  // Linked copper islands that need a schematic wire (not power, not already wired by hand).
  islands(comps,geo){
    const wired=new Set();
    for(const info of schConnectivity(comps,geo,true).values())
      for(const grp of info.groups) if(grp.length>1) for(const q of grp) wired.add(q.key);
    const groups=new Map();
    for(const c of comps){
      const g=geo.get(c.id); if(!g || !Number.isFinite(c.schX)) continue;
      c.pins.forEach((pin,i)=>{
        const a=this.result.byPad.get(c.id+':'+i);
        if(a?.state!=='linked' || !g.pins[i]) return;
        const net=getNet(pin.netId); if(!net || schIsPowerNet(net)) return;
        const q=schPinPos(c,i,geo); if(!q) return;
        if(!groups.has(a.group)) groups.set(a.group,{island:a.island,pins:[],net,wired:0});
        const G=groups.get(a.group); G.pins.push({c,i,q}); if(wired.has(c.id+':'+i)) G.wired++;
      });
    }
    return [...groups.values()].filter(G=>G.pins.length>1 && G.wired<G.pins.length);
  },
  // Minimum spanning tree between pins; edges as [pinA,pinB].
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
  // Choose the elbow that crosses fewer symbol bodies and already-drawn wire runs.
  elbow(a,b,boxes,used){
    if(Math.abs(a.x-b.x)<.01 || Math.abs(a.y-b.y)<.01) return [];
    const hit=(p,q)=>boxes.reduce((n,[l,t,r,bt])=>n+Number(Math.max(p.x,q.x)>l+.01&&Math.min(p.x,q.x)<r-.01&&Math.max(p.y,q.y)>t+.01&&Math.min(p.y,q.y)<bt-.01),0)
      +used.reduce((n,[p2,q2])=>n+Number(schSegOverlapLen(p,q,p2,q2)>.1)*2,0);
    const h={x:b.x,y:a.y}, v={x:a.x,y:b.y};
    return hit(a,h)+hit(h,b)<=hit(a,v)+hit(v,b)?[h]:[v];
  },
  boxes(comps,geo){
    return comps.filter(c=>geo.has(c.id)&&Number.isFinite(c.schX)).map(c=>{
      const g=geo.get(c.id), r=schRotOf(c)%180!==0, w=(r?g.bh:g.bw)/2-.3, h=(r?g.bw:g.bh)/2-.3;
      return [c.schX-w,c.schY-h,c.schX+w,c.schY+h];
    });
  },
  drawWires(ctx,comps,geo){
    if(!this.result || !$("#sch-pcb-overlay").checked) return;
    const focus=Sch.hotPin ? {comp:Sch.hotPin.comp,pinIdx:Sch.hotPin.pin} : UI.sel;
    const selected=focus?.comp && focus.pinIdx!=null ? this.result.byPad.get(focus.comp.id+':'+focus.pinIdx)?.group : null;
    const boxes=this.boxes(comps,geo), used=[], S=p=>({x:schX2S(p.x),y:schY2S(p.y)});
    ctx.save();ctx.lineJoin='round';ctx.lineCap='round';
    for(const G of this.islands(comps,geo)){
      const hot=selected!=null && G.pins.some(p=>this.result.byPad.get(p.c.id+':'+p.i).group===selected);
      ctx.strokeStyle=G.net.color||'#5cdda2';
      ctx.lineWidth=hot?2.8:1.7; ctx.globalAlpha=hot||selected==null?1:.45;
      ctx.setLineDash(G.island?[6,4]:[]);
      let longest=null;
      ctx.beginPath();
      for(const [A,B] of this.tree(G.pins)){
        const pts=[A.q,...this.elbow(A.q,B.q,boxes,used),B.q];
        for(let k=1;k<pts.length;k++){
          used.push([pts[k-1],pts[k]]);
          const len=Math.hypot(pts[k].x-pts[k-1].x,pts[k].y-pts[k-1].y);
          if(!longest||len>longest.len) longest={len,x:(pts[k].x+pts[k-1].x)/2,y:(pts[k].y+pts[k-1].y)/2};
        }
        const sp=pts.map(S); ctx.moveTo(sp[0].x,sp[0].y); for(const q of sp.slice(1)) ctx.lineTo(q.x,q.y);
      }
      ctx.stroke(); ctx.setLineDash([]);
      for(const P of G.pins){const q=S(P.q);ctx.fillStyle=ctx.strokeStyle;ctx.beginPath();ctx.arc(q.x,q.y,2,0,Math.PI*2);ctx.fill();}
      if(longest && !Sch.hidden().nets && Sch.zoom>=2.4){
        const text=G.net.name+(G.island?` [${G.island}]`:''), c=S(longest);
        ctx.font=Math.max(9,1.15*Sch.zoom)+'px sans-serif';ctx.textAlign='center';
        const w=ctx.measureText(text).width;
        ctx.globalAlpha=1;ctx.fillStyle='rgba(13,17,23,.85)';ctx.fillRect(c.x-w/2-2,c.y-Math.max(9,1.15*Sch.zoom)-2,w+4,Math.max(9,1.15*Sch.zoom)+3);
        ctx.fillStyle=ctx.strokeStyle;ctx.fillText(text,c.x,c.y-2);
      }
    }
    ctx.restore();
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
        const net=getNet(pn.netId); if(schIsPowerNet(net)) return;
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
  // Turn the PCB-derived wires into normal, draggable schematic wires.
  materialize(){
    if(mpDenied("editSchBom","create schematic wires")) return;
    this.refresh();
    const comps=State.components, geo=Sch.geo(), boxes=this.boxes(comps,geo), used=[];
    const add=[];
    for(const G of this.islands(comps,geo)){
      if(G.island) continue;                         // split nets stay overlays until the copper is fixed
      for(const [A,B] of this.tree(G.pins)){
        const pts=[A.q,...this.elbow(A.q,B.q,boxes,used),B.q].map(q=>({x:schSnap(q.x),y:schSnap(q.y)}));
        for(let k=1;k<pts.length;k++) used.push([pts[k-1],pts[k]]);
        add.push({id:nextId(),netId:A.c.pins[A.i].netId,points:schCleanPoints(pts),a:{comp:A.c.id,pin:A.i},b:{comp:B.c.id,pin:B.i}});
      }
    }
    if(!add.length) return UI.toast("No PCB-derived wires to convert");
    pushUndo("PCB wires → schematic wires");
    State.schWires.push(...add); schFreezeWired(State.components,add);
    markDirty(); Sch.render();
    UI.toast(`${add.length} schematic wires created from PCB copper — drag segments to tidy them (undoable)`);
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
