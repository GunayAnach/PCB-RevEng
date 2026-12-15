/* Wheel events do not reliably identify the physical device. Auto handles
   common wheel notches; the explicit modes handle ambiguous devices. */
const HCCanvasInput = {
  mode(){ return localStorage.getItem('pcbreveng.canvasWheel') || 'auto'; },
  wheel(canvas,{pan,zoom,wheelZoom=zoom}){
    let gesture=null;
    const listen=(name,fn)=>canvas.addEventListener(name,fn,{passive:false});
    listen('gesturestart',e=>{e.preventDefault();gesture=1;});
    listen('gesturechange',e=>{
      e.preventDefault();
      if (gesture!==null && e.scale>0){zoom(e,e.scale/gesture);gesture=e.scale;}
    });
    listen('gestureend',e=>{e.preventDefault();gesture=null;});
    listen('wheel',e=>{
      e.preventDefault();
      if(gesture!==null || (!e.deltaX && !e.deltaY)) return;
      if(e.ctrlKey){zoom(e,Math.exp(Math.max(-.3,Math.min(.3,-e.deltaY*.012))));return;}
      const mode=this.mode();
      const notch=e.deltaMode!==0 || (!e.deltaX && (Math.abs(e.deltaY)>=100 && e.deltaY%100===0));
      if(e.deltaY && (e.altKey || mode==='mouse' || (mode==='auto' && notch))){
        const step=1+.15*UI.zoomSens()/100;
        wheelZoom(e,e.deltaY<0?step:1/step);
      } else {
        const unit=e.deltaMode===1?16:e.deltaMode===2?canvas.clientHeight:1;
        pan(-e.deltaX*unit,-e.deltaY*unit);
      }
    });
  },
  wireSetting(){
    const control=document.getElementById('set-canvas-wheel');
    control.value=this.mode();
    control.addEventListener('change',()=>localStorage.setItem('pcbreveng.canvasWheel',control.value));
  }
};
