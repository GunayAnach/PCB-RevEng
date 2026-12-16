// node tools/check-schematic-pcb-position.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../js/netlist.js'), 'utf8');
const run = code => vm.runInNewContext(source + '\n' + code, { assert });

run(`
  // Relative positions from the reported board, with a nearby large symbol
  // that must not push the crystal to the wrong side of the IC.
  const State = { pxPerMm: 46, components: [
    {id:1, ref:'U1', x:312, y:174}, {id:2, ref:'L1', x:75, y:-417},
    {id:3, ref:'Y1', x:132, y:448}, {id:4, ref:'J1', x:55, y:440, schRot:90}
  ] };
  const geo = new Map([[1,{w:40,h:42,isBox:true}],[2,{w:12,h:10}],[3,{w:8,h:6}],[4,{w:8,h:30}]]);
  const pos = schArrange('pcb', geo);
  const u=pos.get(1), l=pos.get(2), y=pos.get(3);
  assert(l.y<u.y && y.x<u.x, 'coil must stay above and crystal left of the IC');
  assert(Math.abs(y.x-u.x)<Math.abs(u.x-l.x)+200,'layout stays compact');
  for (const a of State.components) for (const b of State.components){
    if (a.id>=b.id) continue;
    const g=geo.get(a.id), h=geo.get(b.id), q=pos.get(a.id), v=pos.get(b.id);
    const size=(c,z)=>schRotOf(c)%180 ? [z.h,z.w] : [z.w,z.h];
    const [aw,ah]=size(a,g), [bw,bh]=size(b,h);
    assert(Math.abs(q.x-v.x)>=(aw+bw)/2 || Math.abs(q.y-v.y)>=(ah+bh)/2, 'rotated bodies overlap');
  }
  State.components=[{id:1,ref:'U1',x:0,y:0,side:'front'},{id:2,ref:'L1',x:0,y:0,side:'back'}];
  const stacked=schArrange('pcb',geo);
  const q1=stacked.get(1),q2=stacked.get(2);
  assert(Math.abs(q1.x-q2.x)>=(40+12)/2 || Math.abs(q1.y-q2.y)>=(42+10)/2, 'stacked parts must get separate readable positions');
  // a hand-placed symbol stays exactly where the user put it
  State.components=[{id:1,ref:'U1',x:0,y:0,schManual:true,schX:100,schY:80},{id:2,ref:'C7',x:40,y:0}];
  const kept=schArrange('pcb',geo);
  assert(Math.abs(kept.get(1).x-100)<SCH_GRID && Math.abs(kept.get(1).y-80)<SCH_GRID, 'manual position kept');
  assert(kept.get(2).x>kept.get(1).x, 'unmoved part follows board direction from the fixed anchor');
  State.components=[{id:1,ref:'U1',x:0,y:0,schX:0,schY:0},{id:2,ref:'L1',x:0,y:0,schX:0,schY:-300},{id:3,ref:'Y1',x:0,y:0,schX:-300,schY:0}];
  const cp=schArrange('compact',geo);
  assert(cp.get(2).y<cp.get(1).y && cp.get(3).x<cp.get(1).x, 'compact keeps the current relative positions');
  assert(Math.hypot(cp.get(2).x-cp.get(1).x,cp.get(2).y-cp.get(1).y)<100, 'compact pulls parts together');
`);
console.log('PASS: PCB-relative directions, compact scale, manual anchors, rotated clearance, stacked parts, compact keeps layout');
