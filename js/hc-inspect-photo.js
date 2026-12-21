/* Read-only photo registration for the board inspector. No DOM or board state. */
(() => {
  'use strict';

  const EPS = 1e-9;
  const isPoint = p => Array.isArray(p) && p.length === 2
    && Number.isFinite(p[0]) && Number.isFinite(p[1]);

  function normalized(quad) {
    if (!Array.isArray(quad) || quad.length !== 4) return null;
    for (const p of quad) if (!isPoint(p)) return null;
    let x = 0, y = 0;
    for (const p of quad) { x += p[0] / 4; y += p[1] / 4; }
    const span = Math.max(...quad.map(p => Math.hypot(p[0] - x, p[1] - y)));
    if (!(span > 0) || !Number.isFinite(span)) return null;
    const points = quad.map(p => [(p[0] - x) / span, (p[1] - y) / span]);
    let winding = 0;
    for (let i = 0; i < 4; i++) {
      const a = points[i], b = points[(i + 1) % 4], c = points[(i + 2) % 4];
      const turn = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(turn) < EPS || (winding && Math.sign(turn) !== winding)) return null;
      winding = Math.sign(turn);
    }
    return { points, winding, x, y, span };
  }

  function multiply(a, b) {
    return a.map((_, i) => {
      const r = i - i % 3, c = i % 3;
      return a[r] * b[c] + a[r + 1] * b[c + 3] + a[r + 2] * b[c + 6];
    });
  }

  // [x,y] pairs must follow their respective convex perimeters in the same
  // winding and at matching indices. Returns a flat row-major photo-pixel ->
  // board-space matrix, or null. The viewer applies bottom-side presentation.
  function solve(photoPoints, boardPoints) {
    const from = normalized(photoPoints), to = normalized(boardPoints);
    // Opposite windings are allowed: a bottom-side photo is a mirror image of the board frame.
    if (!from || !to) return null;
    const rows = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = from.points[i], [u, v] = to.points[i];
      rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u],
        [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    // Set h22=1 in normalized space: the source origin is inside the quad.
    // Partial pivoting keeps the small linear system stable across units.
    for (let c = 0; c < 8; c++) {
      let pivot = c;
      for (let r = c + 1; r < 8; r++) if (Math.abs(rows[r][c]) > Math.abs(rows[pivot][c])) pivot = r;
      if (Math.abs(rows[pivot][c]) < EPS) return null;
      [rows[c], rows[pivot]] = [rows[pivot], rows[c]];
      const divisor = rows[c][c];
      for (let j = c; j < 9; j++) rows[c][j] /= divisor;
      for (let r = 0; r < 8; r++) {
        if (r === c) continue;
        const factor = rows[r][c];
        for (let j = c; j < 9; j++) rows[r][j] -= factor * rows[c][j];
      }
    }
    const h = [...rows.map(row => row[8]), 1];
    if (from.points.some(([x, y]) => denominator(h, x, y) <= EPS)) return null;
    const s = 1 / from.span, t = to.span;
    const H = multiply([t, 0, to.x, 0, t, to.y, 0, 0, 1],
      multiply(h, [s, 0, -from.x * s, 0, s, -from.y * s, 0, 0, 1]));
    return H.every(Number.isFinite) ? H : null;
  }

  const denominator = (H, x, y) => H[6] * x + H[7] * y + H[8];

  // Returns [boardX, boardY], or null at a pole/invalid point.
  function transform(H, x, y) {
    if (!H || H.length !== 9 || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    const w = denominator(H, x, y);
    const scale = Math.abs(H[6] * x) + Math.abs(H[7] * y) + Math.abs(H[8]);
    if (!Number.isFinite(w) || Math.abs(w) <= 16 * Number.EPSILON * scale) return null;
    const u = (H[0] * x + H[1] * y + H[2]) / w;
    const v = (H[3] * x + H[4] * y + H[5]) / w;
    return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : null;
  }

  // The affine-vs-projective error is a sum of three pairwise barycentric
  // terms: lambda_i*lambda_j*(w_i-w_j)*(p_i-p_j) / sum(lambda_i*w_i).
  // Their weights sum to at most 1/3, giving a conservative screen-space bound.
  function errorBound(a, b, c) {
    const range = Math.max(a.w, b.w, c.w) - Math.min(a.w, b.w, c.w);
    if (!range) return 0;
    const dist = (p, q) => Math.hypot(p.u - q.u, p.v - q.v);
    return range / Math.min(a.w, b.w, c.w) * Math.max(dist(a, b), dist(b, c), dist(c, a)) / 3;
  }

  function eachCell(grid, n, visit) {
    const stride = n + 1;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * stride + i;
        if (visit(grid[k], grid[k + 1], grid[k + stride], grid[k + stride + 1]) === false) return false;
      }
    }
    return true;
  }

  function drawAffine(ctx, image, a, b, c, clip) {
    // b shares a's source Y and c shares its X, so each column of the affine
    // map comes directly from one of the two edges of this source triangle.
    const xx = (b.u - a.u) / (b.x - a.x), yx = (b.v - a.v) / (b.x - a.x);
    const xy = (c.u - a.u) / (c.y - a.y), yy = (c.v - a.v) / (c.y - a.y);
    const tx = a.u - xx * a.x - xy * a.y, ty = a.v - yx * a.x - yy * a.y;
    ctx.save();
    try {
      if (clip) {
        const path = new Path2D();
        path.moveTo(a.u, a.v);
        path.lineTo(b.u, b.v);
        path.lineTo(c.u, c.v);
        path.closePath();
        ctx.clip(path);
      }
      ctx.transform(xx, yx, xy, yy, tx, ty);
      ctx.drawImage(image, 0, 0);
    } finally {
      ctx.restore();
    }
  }

  function canRender(image,H){
    const w=image?.naturalWidth??image?.width,h=image?.naturalHeight??image?.height;
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0||!H||H.length!==9)return false;
    const sign=Math.sign(H[8]);
    return [[0,0],[w,0],[w,h],[0,h]].every(([x,y])=>sign*denominator(H,x,y)>0&&Boolean(transform(H,x,y)));
  }

  // project is the viewer's affine board -> screen map (translation, zoom,
  // and optionally reflection), in the context's current drawing units.
  // Honors the caller's transform, clip and opacity; never resamples the source
  // into a replacement bitmap. Returns false if no finite overlay can be drawn.
  function render(ctx, image, H, project) {
    const width = image?.naturalWidth ?? image?.width, height = image?.naturalHeight ?? image?.height;
    if (!canRender(image,H) || typeof project !== 'function') return false;
    const sign = Math.sign(H[8]);
    const vertex = (x, y) => {
      const p = transform(H, x, y), w = sign * denominator(H, x, y);
      if (!p || !(w > 0)) return null;
      const screen = project(p[0], p[1]);
      return isPoint(screen) ? { x, y, u: screen[0], v: screen[1], w } : null;
    };
    // An affine denominator of one sign at every image corner implies no
    // horizon crosses the bitmap (even when extrapolating past the landmarks).
    // Refine a shared grid to target half a screen pixel without runaway work.
    let grid, n = 1;
    for (;;) {
      grid = [];
      for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) {
          const p = vertex(width * (i / n), height * (j / n));
          if (!p) return false;
          grid.push(p);
        }
      }
      if (n === 1 && errorBound(grid[0], grid[1], grid[2]) <= 1e-7
        && errorBound(grid[3], grid[2], grid[1]) <= 1e-7) {
        drawAffine(ctx, image, grid[0], grid[1], grid[2], false);
        return true;
      }
      if (n === 32 || eachCell(grid, n, (a, b, c, d) =>
        errorBound(a, b, c) <= 0.5 && errorBound(d, c, b) <= 0.5)) break;
      n *= 2;
    }
    eachCell(grid, n, (a, b, c, d) => {
      drawAffine(ctx, image, a, b, c, true);
      drawAffine(ctx, image, d, c, b, true);
    });
    return true;
  }

  const api = { solve, transform, canRender, render };
  if (typeof window !== 'undefined') window.HCInspectPhoto = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
