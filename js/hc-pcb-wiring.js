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
  drawWires(ctx,comps,geo){
    if(!this.result || !$("#sch-pcb-overlay").checked) return;
    const focus=Sch.hotPin ? {comp:Sch.hotPin.comp,pinIdx:Sch.hotPin.pin} : UI.sel;
    const selected=focus?.comp && focus.pinIdx!=null ? this.result.byPad.get(focus.comp.id+':'+focus.pinIdx) : null;
    const groups=new Map(), boxes=[];
    for(const c of comps){
      const g=geo.get(c.id); if(!g) continue;
      const swap=schRotOf(c)%180!==0, w=(swap?g.bh:g.bw)/2, h=(swap?g.bw:g.bh)/2;
      boxes.push([schX2S(c.schX-w),schY2S(c.schY-h),schX2S(c.schX+w),schY2S(c.schY+h)]);
      c.pins.forEach((pin,i)=>{
        const a=this.result.byPad.get(c.id+':'+i), pg=g.pins[i];
        if(a?.state!=='linked'||!pg) return;
        const q=schPinPos(c,i,geo); if(!q) return;
        if(!groups.has(a.group)) groups.set(a.group,{island:a.island,pins:[],net:getNet(pin.netId)});
        groups.get(a.group).pins.push([{x:schX2S(q.x),y:schY2S(q.y)}]);
      });
    }
    // Draw a short tree per verified copper island, not one per net name.
    // Try both 90° elbows and use the one that crosses fewer symbol bodies.
    const cost=(x,y,u,v)=>boxes.reduce((n,[l,t,r,b])=>n+Number(
      Math.max(x,u)>l+.01 && Math.min(x,u)<r-.01 &&
      Math.max(y,v)>t+.01 && Math.min(y,v)<b-.01),0);
    let x0,y0,longest;
    const segment=(x,y)=>{const len=Math.hypot(x-x0,y-y0);if(!longest || len>longest.len) longest={len,x:(x+x0)/2,y:(y+y0)/2};ctx.lineTo(x,y);x0=x;y0=y;};
    const route={moveTo(x,y){x0=x;y0=y;ctx.moveTo(x,y);},lineTo(x,y){
      if(Math.abs(x-x0)>.01 && Math.abs(y-y0)>.01){
        if(cost(x0,y0,x,y0)+cost(x,y0,x,y)<=cost(x0,y0,x0,y)+cost(x0,y,x,y)) segment(x,y0);
        else segment(x0,y);
      }
      segment(x,y);
    }};
    ctx.save();ctx.lineJoin='round';
    for(const [id,g] of groups){
      const hot=selected?.state==='linked' && selected.group===id;
      ctx.strokeStyle=g.island?'#e9b854':'#5cdda2';
      ctx.lineWidth=hot ? 2.6 : 1.5;
      ctx.globalAlpha=hot ? 1 : (selected?.state==='linked' ? .56 : .86);
      longest=null;ctx.beginPath();schPathGroups(route,g.pins);ctx.stroke();
      if(longest?.len>16 && g.net && !g.net.auto && !/^N\$\d+$/.test(g.net.name) && !schIsPowerNet(g.net) && schAutoLabelsOn()){
        const text=g.net.name+(g.island?` [${g.island}]`:'');
        ctx.font=Math.max(9,1.12*Sch.zoom)+'px sans-serif';ctx.textAlign='center';
        const w=ctx.measureText(text).width;
        ctx.fillStyle='#17202b';ctx.fillRect(longest.x-w/2-2,longest.y-12,w+4,11);
        ctx.fillStyle=ctx.strokeStyle;ctx.fillText(text,longest.x,longest.y-3);
      }
    }
    ctx.restore();
  },
  draw(ctx,comps,geo){
    if(!this.result || !$("#sch-pcb-overlay").checked) return;
    ctx.save();
    for(const c of comps){
      const g=geo.get(c.id);
      c.pins.forEach((pin,i)=>{
        const a=this.result.byPad.get(c.id+':'+i), pg=g?.pins[i];
        if(!a || !pg || a.state==='nc') return;
        const q=schPinPos(c,i,geo); if(!q) return;
        const x=schX2S(q.x),y=schY2S(q.y);
        const ang=schPinEffAngle(c,pg)*Math.PI/180;
        const len=Math.max(3,Math.min(8,1.55*Sch.zoom));
        const xx=x-Math.cos(ang)*len, yy=y+Math.sin(ang)*len;
        ctx.strokeStyle=ctx.fillStyle=a.state==='linked'?(a.island?'#e9b854':'#5cdda2'):a.state==='conflict'?'#ff7773':'#e9b854';
        ctx.lineWidth=1.5;
        ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(xx,yy);ctx.stroke();
        if(a.state==='linked' && !a.island){ctx.beginPath();ctx.arc(xx,yy,2,0,Math.PI*2);ctx.fill();}
        else {ctx.strokeRect(xx-2,yy-2,4,4);}
      });
    }
    ctx.restore();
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
