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
  const geo = new Map([[1,{bw:40,bh:42}],[2,{bw:12,bh:10}],[3,{bw:8,bh:6}],[4,{bw:8,bh:30}]]);
  const pos = schArrange('pcb', geo);
  const u=pos.get(1), l=pos.get(2), y=pos.get(3);
  assert(l.y<u.y && y.x<u.x, 'coil must stay above and crystal left of the IC');
  const scale=(u.y-l.y)/(174+417);
  for (const c of State.components){
    const q=pos.get(c.id);
    assert(Math.abs(q.x-u.x-(c.x-312)*scale)<SCH_GRID*2, c.ref+' must retain board-relative X');
    assert(Math.abs(q.y-u.y-(c.y-174)*scale)<SCH_GRID*2, c.ref+' must retain board-relative Y');
  }
  for (const a of State.components) for (const b of State.components){
    if (a.id>=b.id) continue;
    const g=geo.get(a.id), h=geo.get(b.id), q=pos.get(a.id), v=pos.get(b.id);
    const size=(c,z)=>schRotOf(c)%180 ? [z.bh,z.bw] : [z.bw,z.bh];
    const [aw,ah]=size(a,g), [bw,bh]=size(b,h);
    assert(Math.abs(q.x-v.x)>=(aw+bw)/2 || Math.abs(q.y-v.y)>=(ah+bh)/2, 'rotated bodies overlap');
  }
  State.components=[{id:1,ref:'U1',x:0,y:0,side:'front'},{id:2,ref:'L1',x:0,y:0,side:'back'}];
  const stacked=schArrange('pcb',geo);
  assert(Math.abs(stacked.get(1).y-stacked.get(2).y)>=26, 'stacked parts must get separate readable positions');
`);
console.log('PASS: PCB-relative directions and scale, rotated clearance, stacked parts');
