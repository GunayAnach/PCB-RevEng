const { test } = require('node:test');
const assert = require('node:assert/strict');
const { solve, transform, canRender, render } = require('../js/hc-inspect-photo.js');

// Four matched through-hole positions, ordered around the board, not from an
// axis-aligned box. The reference includes a real projective component.
const photo = [[13, 17], [168, 24], [151, 128], [27, 114]].map(p => Object.freeze(p));
Object.freeze(photo);
const expected = (x, y) => {
  const w = 1 + 0.003 * x - 0.001 * y;
  return [(0.55 * x + 0.17 * y - 12) / w, (-0.06 * x + 0.62 * y + 8) / w];
};
const board = Object.freeze(photo.map(p => Object.freeze(expected(...p))));
function close(actual, target, tolerance = 1e-9) {
  assert.ok(actual, 'expected a finite point');
  assert.equal(actual.length, 2);
  assert.ok(Math.hypot(actual[0] - target[0], actual[1] - target[1]) < tolerance,
    `${actual} should be within ${tolerance} of ${target}`);
}

test('maps asymmetric landmarks and independent interior/exterior photo points', () => {
  for (const reverse of [false, true]) {
    const H = solve(reverse ? [...photo].reverse() : photo, reverse ? [...board].reverse() : board);
    assert.equal(H.length, 9);
    for (const p of [...photo, [65, 91], [0, 0], [192, 143]]) close(transform(H, ...p), expected(...p));
  }
});

test('normalizes translated and differently scaled coordinates', () => {
  const src = (x, y) => [8e6 + 17 * x, 3e6 + 17 * y];
  const dst = (x, y) => [-500 + 0.002 * x, 125 + 0.002 * y];
  const H = solve(photo.map(p => src(...p)), board.map(p => dst(...p)));
  close(transform(H, ...src(71, 46)), dst(...expected(71, 46)), 1e-6);
});

test('rejects malformed, degenerate, nonconvex or crossed matches', () => {
  const invalid = [photo.slice(0, 3), [[0, 0], [8, 0], [8, 4], [8, 4]],
    [[0, 0], [8, 0], [12, 0], [2, 4]], [[0, 0], [8, 0], [2, 1], [0, 4]],
    [[0, 0], [8, 1e-12], [12, 2e-12], [2, 3e-12]],
    [[0, 0], [Infinity, 0], [8, 4], [0, 4]], Array(4)];
  for (const quad of invalid) {
    assert.equal(solve(quad, board), null);
    assert.equal(solve(photo, quad), null);
  }
  assert.equal(solve(photo, [board[0], board[2], board[1], board[3]]), null);
  // a mirrored match (bottom-side photo) is allowed and maps each corner exactly
  const M = solve(photo, [board[0], board[3], board[2], board[1]]);
  assert.ok(M);
  photo.forEach((p, i) => { const q = transform(M, ...p), b = [board[0], board[3], board[2], board[1]][i]; assert.ok(Math.hypot(q[0] - b[0], q[1] - b[1]) < 1e-6); });
  assert.equal(transform([1, 0, 0, 0, 1, 0, 1, 0, -3], 3, 2), null);
});

function recordCanvas(t) {
  const previous = globalThis.Path2D;
  globalThis.Path2D = class {
    points = [];
    moveTo(...p) { this.points.push(p); }
    lineTo(...p) { this.points.push(p); }
    closePath() {}
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.Path2D;
    else globalThis.Path2D = previous;
  });
  const draws = [], stack = [];
  return {
    draws, stack,
    globalAlpha: 0.4,
    save() { stack.push([this.path, this.matrix]); },
    restore() { [this.path, this.matrix] = stack.pop(); },
    clip(path) { this.path = path; },
    transform(...matrix) { this.matrix = matrix; },
    drawImage(image, ...args) {
      assert.equal(this.globalAlpha, 0.4);
      draws.push({ image, args, points: this.path?.points, matrix: this.matrix });
    },
  };
}

test('warps the original image using bounded screen-space triangles, including a bottom-view flip', t => {
  const ctx = recordCanvas(t), image = Object.freeze({ naturalWidth: 192, naturalHeight: 143 });
  const project = (x, y) => [700 - 7 * x, 15 + 7 * y];
  const H = solve(photo, board);
  assert.equal(render(ctx, image, H, project), true);
  assert.ok(ctx.draws.length > 2 && ctx.draws.length <= 2048);
  assert.equal(ctx.stack.length, 0);
  let area = 0;
  for (const draw of ctx.draws) {
    assert.equal(draw.image, image);
    const [a, b, c, d, e, f] = draw.matrix, det = a * d - b * c;
    assert.ok(det < 0, 'presentation, not registration, flips the overlay');
    const source = draw.points.map(([u, v]) => [((u - e) * d - (v - f) * c) / det,
      ((v - f) * a - (u - e) * b) / det]);
    const [p, q, r] = source;
    area += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) / 2;
    for (const [i, [x, y]] of source.entries()) close(draw.points[i], project(...expected(x, y)));
    const x = (p[0] + q[0] + r[0]) / 3, y = (p[1] + q[1] + r[1]) / 3;
    close([a * x + c * y + e, b * x + d * y + f], project(...expected(x, y)), 0.75);
  }
  assert.ok(Math.abs(area - 192 * 143) < 1e-7, 'covers the entire source rectangle');
});

test('renders an affine transform and skips a photo crossed by a projective horizon', t => {
  const ctx = recordCanvas(t), image = { width: 30, height: 20 };
  const project = (x, y) => [x, y];
  assert.equal(render(ctx, image, [1, 0, 0, 0, 1, 0, 0, 0, 1], project), true);
  assert.equal(ctx.draws.length, 1, 'an affine rendering needs no triangle seam');
  assert.equal(ctx.draws[0].points, undefined);
  const count = ctx.draws.length;
  assert.equal(canRender(image, [1, 0, 0, 0, 1, 0, 1, 0, -12]), false);
  assert.equal(canRender(image, [1, 0, 0, 0, 1, 0, 0, 0, 1]), true);
  assert.equal(render(ctx, image, [1, 0, 0, 0, 1, 0, 1, 0, -12], project), false);
  assert.equal(render(ctx, { naturalWidth: 0, naturalHeight: 0, width: 30, height: 20 },
    [1, 0, 0, 0, 1, 0, 0, 0, 1], project), false);
  assert.equal(ctx.draws.length, count);
});
