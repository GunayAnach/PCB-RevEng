/* ===== gerber.js — RS-274X copper Gerber export, one file per copper layer =====
   Emits a Gerber (extended, X2 attributes) per copper side: front→.GTL, back→.GBL,
   inner1→.G1, inner2→.G2, … and bundles them in a stored ZIP.

   Coordinate system: all layers are output in the app's top-view world frame (world px
   → mm via State.pxPerMm, Y flipped because world Y points down while Gerber Y points
   up). So the bottom copper is written "as seen from the top", the usual CAM convention.

   Geometry mapping:
     · round pads / vias → flashed circle apertures (D03)
     · rectangular pads  → filled regions (G36/G37) built from the pad's rotated corners,
                           so any rotation/scale/back-mirror is exact
     · traces            → round-aperture draws (D02 move, D01 line) of the trace width
   Only copper is written (no drill file). */
"use strict";

/* CRC-32 (for the ZIP central directory) */
function _crc32(bytes){
  if (!_crc32.table){
    const t = _crc32.table = new Uint32Array(256);
    for (let n=0; n<256; n++){ let c=n; for (let k=0;k<8;k++) c = (c&1) ? (0xEDB88320 ^ (c>>>1)) : (c>>>1); t[n]=c>>>0; }
  }
  const t = _crc32.table;
  let crc = 0xFFFFFFFF;
  for (let i=0; i<bytes.length; i++) crc = t[(crc ^ bytes[i]) & 0xFF] ^ (crc>>>8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/* build a minimal STORED (uncompressed) zip Blob from [{name,text}] */
function makeZipBlob(files){
  const enc = new TextEncoder();
  const parts = [];
  let offset = 0;
  const push = (u8) => { parts.push(u8); offset += u8.length; };
  const u16 = (n) => new Uint8Array([n & 255, (n>>8) & 255]);
  const u32 = (n) => new Uint8Array([n & 255, (n>>8) & 255, (n>>16) & 255, (n>>>24) & 255]);
  const records = [];
  for (const f of files){
    const nameBytes = enc.encode(f.name);
    const data = enc.encode(f.text);
    const crc = _crc32(data);
    const localOffset = offset;
    push(u32(0x04034b50));                      // local file header signature
    push(u16(20)); push(u16(0)); push(u16(0));  // version, flags, method(0=store)
    push(u16(0)); push(u16(0));                 // mod time, mod date
    push(u32(crc)); push(u32(data.length)); push(u32(data.length));
    push(u16(nameBytes.length)); push(u16(0));  // name len, extra len
    push(nameBytes); push(data);
    records.push({ nameBytes, crc, size: data.length, localOffset });
  }
  const centralStart = offset;
  for (const r of records){
    push(u32(0x02014b50));                      // central directory header signature
    push(u16(20)); push(u16(20)); push(u16(0)); push(u16(0));
    push(u16(0)); push(u16(0));                 // time, date
    push(u32(r.crc)); push(u32(r.size)); push(u32(r.size));
    push(u16(r.nameBytes.length)); push(u16(0)); push(u16(0));   // name, extra, comment len
    push(u16(0)); push(u16(0)); push(u32(0));   // disk, int attrs, ext attrs
    push(u32(r.localOffset));
    push(r.nameBytes);
  }
  const centralSize = offset - centralStart;
  push(u32(0x06054b50));                        // end of central directory
  push(u16(0)); push(u16(0));
  push(u16(records.length)); push(u16(records.length));
  push(u32(centralSize)); push(u32(centralStart));
  push(u16(0));                                 // comment len
  return new Blob(parts, { type: "application/zip" });
}

/* file extension per copper side */
function gerberExt(side){
  if (side === "front") return "GTL";
  if (side === "back")  return "GBL";
  const m = /^inner(\d+)$/.exec(side);
  if (m) return "G" + m[1];
  return "GBR";
}

function gerberBaseName(){ return "pcbreveng"; }

/* Gerber text for one copper side */
function exportGerberLayer(side){
  const pxPerMm = State.pxPerMm || 10;
  const CX = (wx) => Math.round(wx / pxPerMm * 1e6);      // world px → mm → 4.6 int
  const CY = (wy) => Math.round(-wy / pxPerMm * 1e6);     // Y flip (world down → gerber up)

  const flashes = [];   // { dia(mm), x, y }  round pads / vias   (x,y world px)
  const regions = [];   // [ [{x,y}...] ]     rectangular pad polygons (world px)
  const tracks  = [];   // { width(mm), pts:[{x,y}...] }

  // pads
  for (const c of State.components){
    const fp = compFootprint(c), scale = c.scale || 1;
    for (let pi=0; pi<c.pins.length; pi++){
      const fpin = fp.pins[pi]; if (!fpin) continue;
      const reachesAll = fpin.shape === "circle" && fpin.tht !== false;   // THT reaches every side
      if (!(reachesAll || c.side === side)) continue;                     // SMD pad: own side only
      if (fpin.copperShape === "oval"){
        const w=fpin.w/2,h=fpin.h/2,r=Math.min(w,h);
        const pts=[];
        for(let quadrant=0;quadrant<4;quadrant++){
          const a=quadrant*Math.PI/2;
          const x=(quadrant===0||quadrant===3?1:-1)*(w-r);
          const y=(quadrant<2?1:-1)*(h-r);
          for(let j=0;j<=12;j++){
            const t=a + j*Math.PI/24;
            pts.push(compMmToWorld(c,fpin.xmm+x+r*Math.cos(t),fpin.ymm+y+r*Math.sin(t)));
          }
        }
        regions.push(pts);
      } else if ((fpin.copperShape || fpin.shape) === "circle"){
        const dia = fpin.w * scale;
        if (dia > 0){ const wp = pinWorldPos(c, fpin); flashes.push({ dia, x:wp.x, y:wp.y }); }
      } else {
        regions.push(padCornersWorld(c, fpin));
      }
    }
  }
  // vias (through / blind reaching this side)
  for (const v of State.vias){
    if (!viaOnSide(v, side)) continue;
    const dia = 2 * (v.r || State.viaR) / pxPerMm;
    if (dia > 0) flashes.push({ dia, x:v.x, y:v.y });
  }
  // HC fork: copper pours on this side as filled regions
  if (typeof HCBoard !== "undefined") for (const pr of (State.hcPours || [])){
    if (pr.side === side && pr.pts.length >= 3) regions.push(HCBoard.flatten(pr, 12));
  }
  // traces on this side
  for (const t of State.traces){
    if (t.side !== side || !t.points || t.points.length < 2) continue;
    tracks.push({ width: (t.width || 3) / pxPerMm, pts: t.points });
  }
  // HC fork: painted copper planes (copper pen). Emitted FIRST, as dark strokes / regions,
  // then cleared (LPC) where erased and around other nets' copper (0.2 mm clearance, as the
  // app draws it); pads, vias and traces are drawn dark on top afterwards.
  const planeOps = [];   // { clear, kind:"track"|"region"|"flash", width|dia, pts|x,y }
  if (typeof HCPlane !== "undefined"){
    const planes = HCPlane.planes(side).filter(pl => pl.shapes.length);
    for (const pl of planes) for (const sh of pl.shapes){
      if (sh[0] === "s" || sh[0] === "e") planeOps.push({ clear: sh[0] === "e", kind: "track", width: sh[1] / pxPerMm, pts: sh[2].length > 1 ? sh[2] : [sh[2][0], { x: sh[2][0].x + 0.01, y: sh[2][0].y }] });
      else if (sh[1].length >= 3) planeOps.push({ clear: sh[0] === "x", kind: "region", pts: sh[1] });
    }
    const cl = HCPlane.clearance();
    // planes of different nets (e.g. a fill inside another): each one is cut out of the
    // others with clearance and redrawn, so they never touch in the copper
    if (new Set(planes.map(pl => pl.netId)).size > 1) for (const pl of planes){
      const shapeOps = (grow, clear) => { for (const sh of pl.shapes){
        if (sh[0] === "s") planeOps.push({ clear, kind: "track", width: (sh[1] + 2 * grow) / pxPerMm, pts: sh[2].length > 1 ? sh[2] : [sh[2][0], { x: sh[2][0].x + 0.01, y: sh[2][0].y }] });
        else if (sh[0] === "p" && sh[1].length >= 3){ planeOps.push({ clear, kind: "region", pts: sh[1] });
          if (grow) planeOps.push({ clear, kind: "track", width: 2 * grow / pxPerMm, pts: sh[1].concat([sh[1][0]]) }); } } };
      shapeOps(cl, true); shapeOps(0, false);
      for (const sh of pl.shapes){
        if (sh[0] === "e") planeOps.push({ clear: true, kind: "track", width: sh[1] / pxPerMm, pts: sh[2].length > 1 ? sh[2] : [sh[2][0], { x: sh[2][0].x + 0.01, y: sh[2][0].y }] });
        else if (sh[0] === "x" && sh[1].length >= 3) planeOps.push({ clear: true, kind: "region", pts: sh[1] });
      }
    }
    const foreign = (net) => net != null && planes.some(pl => pl.netId !== net);
    for (const t of State.traces){
      if (t.side !== side || t.points.length < 2 || !foreign(t.netId)) continue;
      if (planes.some(pl => pl.netId !== t.netId && HCPlane.rawTrace(pl, { ...t, width: (t.width || 3) + 2 * cl })))
        planeOps.push({ clear: true, kind: "track", width: ((t.width || 3) + 2 * cl) / pxPerMm, pts: t.points });
    }
    for (const v of State.vias){
      if (!viaOnSide(v, side) || !foreign(v.netId)) continue;
      const r = (v.r || State.viaR) + cl;
      if (planes.some(pl => pl.netId !== v.netId && HCPlane.coversPt(pl, v.x, v.y, r)))
        planeOps.push({ clear: true, kind: "flash", dia: 2 * r / pxPerMm, x: v.x, y: v.y });
    }
    // painted copper keeps HCPlane.edge() inside the board outline: clear the edge band and
    // everything outside (region = big frame with the outline as a cut-in)
    const o = planes.length && HCPlane.outline ? HCPlane.outline() : null;
    if (o){
      const B = 2000 * pxPerMm, fr = [{ x: -B, y: -B }, { x: B, y: -B }, { x: B, y: B }, { x: -B, y: B }, { x: -B, y: -B }];
      planeOps.push({ clear: true, kind: "region", pts: fr.concat(o, [o[0], { x: -B, y: -B }]) });
      planeOps.push({ clear: true, kind: "track", width: 2 * HCPlane.edge() / pxPerMm, pts: o.concat([o[0]]) });
    }
    for (const c of State.components){
      const fp = compFootprint(c), s = c.scale || 1;
      c.pins.forEach((p, i) => { const f = fp.pins[i]; if (!f || !foreign(p.netId)) return;
        const tht = f.shape === "circle" && f.tht !== false; if (!tht && c.side !== side) return;
        const q = pinWorldPos(c, f), d = Math.hypot(f.w, f.h) * s * pxPerMm + 2 * cl;
        if (planes.some(pl => pl.netId !== p.netId && HCPlane.coversPt(pl, q.x, q.y, d / 2)))
          planeOps.push({ clear: true, kind: "flash", dia: d / pxPerMm, x: q.x, y: q.y });
      });
    }
  }

  // ---- aperture table (D10 kept as a default for region mode) ----
  const apDefs = ["%ADD10C,0.100*%"];
  const apMap = new Map();
  let dcode = 11;
  const roundAp = (diaMm) => {
    const key = diaMm.toFixed(4);
    let code = apMap.get(key);
    if (code == null){ code = dcode++; apMap.set(key, code); apDefs.push("%ADD" + code + "C," + diaMm.toFixed(4) + "*%"); }
    return code;
  };
  for (const o of planeOps) if (o.kind !== "region") o.code = roundAp(o.kind === "flash" ? o.dia : o.width);
  for (const f of flashes) f.code = roundAp(f.dia);
  for (const t of tracks)  t.code = roundAp(t.width);

  // ---- emit ----
  const sides = availableSides();
  const idx = sides.indexOf(side) + 1;
  const posTag = side === "front" ? "Top" : side === "back" ? "Bot" : "Inr";
  const L = [];
  L.push("G04 PCB RevEng - " + (SIDE_LABELS[side] || side) + " copper *");
  L.push("%TF.GenerationSoftware,PCB RevEng*%");
  L.push("%TF.FileFunction,Copper,L" + idx + "," + posTag + "*%");
  L.push("%TF.FilePolarity,Positive*%");
  L.push("%FSLAX46Y46*%");
  L.push("%MOMM*%");
  L.push("%LPD*%");
  for (const d of apDefs) L.push(d);
  L.push("G01*");
  // painted planes (dark), their erasures and clearances (clear), then back to dark
  if (planeOps.length){
    let pol = "D", ap = null;
    for (const o of planeOps){
      const want = o.clear ? "C" : "D";
      if (want !== pol){ L.push("%LP" + want + "*%"); pol = want; }
      if (o.kind === "region"){
        if (ap !== 10){ L.push("D10*"); ap = 10; }
        L.push("G36*"); L.push("X" + CX(o.pts[0].x) + "Y" + CY(o.pts[0].y) + "D02*");
        for (let i = 1; i < o.pts.length; i++) L.push("X" + CX(o.pts[i].x) + "Y" + CY(o.pts[i].y) + "D01*");
        L.push("X" + CX(o.pts[0].x) + "Y" + CY(o.pts[0].y) + "D01*"); L.push("G37*");
      } else {
        if (ap !== o.code){ L.push("D" + o.code + "*"); ap = o.code; }
        if (o.kind === "flash") L.push("X" + CX(o.x) + "Y" + CY(o.y) + "D03*");
        else o.pts.forEach((q, i) => L.push("X" + CX(q.x) + "Y" + CY(q.y) + (i === 0 ? "D02" : "D01") + "*"));
      }
    }
    if (pol !== "D") L.push("%LPD*%");
  }
  // rectangular pads as filled regions
  if (regions.length){
    L.push("D10*");
    for (const poly of regions){
      if (!poly || poly.length < 3) continue;
      L.push("G36*");
      L.push("X" + CX(poly[0].x) + "Y" + CY(poly[0].y) + "D02*");
      for (let i=1; i<poly.length; i++) L.push("X" + CX(poly[i].x) + "Y" + CY(poly[i].y) + "D01*");
      L.push("X" + CX(poly[0].x) + "Y" + CY(poly[0].y) + "D01*");   // close contour
      L.push("G37*");
    }
  }
  // round pads / vias
  let cur = null;
  for (const f of flashes){
    if (f.code !== cur){ L.push("D" + f.code + "*"); cur = f.code; }
    L.push("X" + CX(f.x) + "Y" + CY(f.y) + "D03*");
  }
  // traces
  cur = null;
  for (const t of tracks){
    if (t.code !== cur){ L.push("D" + t.code + "*"); cur = t.code; }
    t.pts.forEach((p,i) => L.push("X" + CX(p.x) + "Y" + CY(p.y) + (i === 0 ? "D02" : "D01") + "*"));
  }
  L.push("M02*");
  return L.join("\n") + "\n";
}

/* every copper layer as [{name,text}] */
function exportGerbers(){
  const base = gerberBaseName();
  const files = availableSides().map(side => ({ name: base + "." + gerberExt(side), text: exportGerberLayer(side) }));
  // HC fork: board outline → Edge.Cuts (GKO)
  const o = (typeof HCBoard !== "undefined") ? HCBoard.outlinePoly() : null;
  if (o){
    const k = State.pxPerMm || 10, CX = (x) => Math.round(x / k * 1e6), CY = (y) => Math.round(-y / k * 1e6);
    const L = ["G04 PCB RevEng - board outline *", "%TF.GenerationSoftware,PCB RevEng*%", "%TF.FileFunction,Profile,NP*%",
               "%FSLAX46Y46*%", "%MOMM*%", "%LPD*%", "%ADD10C,0.100*%", "G01*", "D10*"];
    o.concat([o[0]]).forEach((p, i) => L.push("X" + CX(p.x) + "Y" + CY(p.y) + (i ? "D01" : "D02") + "*"));
    L.push("M02*");
    files.push({ name: base + ".GKO", text: L.join("\n") + "\n" });
  }
  return files;
}

/* human-readable summary + first-layer sample, shown in the export dialog preview */
function gerberPreviewText(){
  const files = exportGerbers();
  let s = "Gerber (RS-274X) — " + files.length + " copper layer file" + (files.length>1?"s":"") + ", downloads as "
        + gerberBaseName() + "-gerbers.zip:\n";
  for (const f of files) s += "  • " + f.name + "   (" + f.text.length + " bytes)\n";
  s += "\nCoordinates in mm (calibrate the board for real-world scale). No drill file is included.\n";
  s += "\n----- preview: " + files[0].name + " -----\n" + files[0].text;
  return s;
}

/* bundle + download the zip */
function downloadGerbers(){
  const files = exportGerbers();
  const blob = makeZipBlob(files);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = gerberBaseName() + "-gerbers.zip";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  UI.toast("Exported " + files.length + " Gerber layer" + (files.length>1?"s":"") + " → " + a.download);
}
