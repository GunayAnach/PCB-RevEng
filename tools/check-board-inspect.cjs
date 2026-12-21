const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tokens, matches, links, knownAtText, namedNetGroups } = require('../js/hc-board-inspect.js');

test('cross-probes exact references and net names rather than matching substrings', () => {
  assert.deepEqual(tokens(' U7100  PPBUS_G3H ./ R1 '), ['U7100', 'PPBUS_G3H', '.', 'R1']);
  assert.equal(matches('U71001 U7100A', 'u7100'), false);
  assert.equal(matches('Power: PPBUS_G3H', 'ppbus_g3h'), true);
  assert.equal(matches('USB-C / VBUS', 'USB-C'), true);
  assert.equal(matches('Rail: +VIN / -VEE', '+VIN'), true);
  assert.equal(matches('Rail: +VIN / -VEE', 'VIN'), false);
  assert.equal(matches('Rail: +VIN / -VEE', '-VEE'), true);
  assert.equal(knownAtText('Pin number 1', new Set(['1'])), '1');
  assert.equal(knownAtText('U7100 PPBUS_G3H', new Set(['U7100', 'PPBUS_G3H'])), null);
});

test('logical lines use only the selected net and never tie unrelated pads together', () => {
  const a = { x: 0, y: 1, net: 'VCC' }, b = { x: 4, y: 5, net: 'VCC' };
  const c = { x: 6, y: 7, net: 'GND' }, d = { x: 8, y: 9, net: '' };
  const pads = [a, b, c, d];
  assert.deepEqual(links(pads, a, 'VCC'), [[a, b]]);
  assert.deepEqual(links(pads, null, 'GND'), []);
  assert.deepEqual(links(pads, d, ''), []);
  assert.deepEqual(links(pads, c, 'VCC'), [[a, b]]);
  const x = { ...a, netId: 3 }, y = { ...b, netId: 3 }, z = { ...b, netId: 4 };
  assert.deepEqual(links([x, y, z], x, 'id:3'), [[x, y]]);
  const u = { ...a, net: null, netId: 7 }, v = { ...b, net: null, netId: 7 };
  assert.deepEqual(links([u, v, z], u, 'id:7'), [[u, v]]);
  assert.deepEqual(namedNetGroups([x, y, z], 'vcc'), [x, z]);
});
