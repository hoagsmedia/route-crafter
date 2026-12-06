// Builds the Mt. Whitney mesh off the main thread. Adapted from the landing page's terrain worker.
// Each vertex carries two surfaces: the detailed one (the real 200 x 200 elevation grid) and a coarse one
// (the same grid averaged down), plus the moment its tile sharpens. The shader blends between them.
const EXAGGERATION = 1.4, COARSE = 15, TILES = 5;

function build(tile) {
  const n = tile.G, metres = tile.half * 1000 / EXAGGERATION, step = 2 / (n - 1);
  const raw = atob(tile.dem);
  let fine = new Float32Array(n * n), scratch = new Float32Array(n * n);
  for (let i = 0; i < fine.length; i++) {
    const h = raw.charCodeAt(i * 2) | raw.charCodeAt(i * 2 + 1) << 8;
    fine[i] = .05 + h / 65535 * (tile.hi - tile.lo) / metres;
  }
  for (let pass = 0; pass < 1; pass++) {
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let sum = 0, count = 0;
      for (let y = Math.max(0, j - 1); y <= Math.min(n - 1, j + 1); y++)
        for (let x = Math.max(0, i - 1); x <= Math.min(n - 1, i + 1); x++) { sum += fine[y * n + x]; count++; }
      scratch[j * n + i] = sum / count;
    }
    [fine, scratch] = [scratch, fine];
  }
  // Coarse surface: block averages on a COARSE x COARSE grid, read back with straight-line interpolation.
  const m = COARSE, cell = (n - 1) / (m - 1), low = new Float32Array(m * m);
  for (let b = 0; b < m; b++) for (let a = 0; a < m; a++) {
    let sum = 0, count = 0;
    for (let j = Math.max(0, Math.round((b - .5) * cell)); j <= Math.min(n - 1, Math.round((b + .5) * cell)); j++)
      for (let i = Math.max(0, Math.round((a - .5) * cell)); i <= Math.min(n - 1, Math.round((a + .5) * cell)); i++) { sum += fine[j * n + i]; count++; }
    low[b * m + a] = sum / count;
  }
  const bilinear = (grid, size, u, v) => {
    const x = Math.min(size - 1.0001, Math.max(0, u)), y = Math.min(size - 1.0001, Math.max(0, v));
    const i = Math.floor(x), j = Math.floor(y), a = j * size + i, f = x - i, g = y - j;
    return (1 - g) * (grid[a] * (1 - f) + grid[a + 1] * f) + g * (grid[a + size] * (1 - f) + grid[a + size + 1] * f);
  };
  const coarse = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) coarse[j * n + i] = bilinear(low, m, i / cell, j / cell);
  // When each tile sharpens: nearest the camera (east) first, with some shuffle. Fixed seed, so every visit matches.
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const order = new Float32Array(TILES * TILES);
  for (let b = 0; b < TILES; b++) for (let a = 0; a < TILES; a++) order[b * TILES + a] = .55 * (1 - a / (TILES - 1)) + .45 * random();
  const tileAt = (i, j) => order[Math.min(TILES - 1, Math.floor(j / n * TILES)) * TILES + Math.min(TILES - 1, Math.floor(i / n * TILES))];

  const vertices = new Float32Array(n * n * 9), indices = new Uint16Array((n - 1) * (n - 1) * 6);
  let v = 0, k = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * n + i, l = j * n + Math.max(0, i - 1), r = j * n + Math.min(n - 1, i + 1);
    const u = Math.max(0, j - 1) * n + i, d = Math.min(n - 1, j + 1) * n + i;
    vertices.set([i * step - 1, j * step - 1, fine[a], coarse[a], fine[l] - fine[r], fine[u] - fine[d],
      coarse[l] - coarse[r], coarse[u] - coarse[d], tileAt(i, j)], v);
    v += 9;
    if (i < n - 1 && j < n - 1) { indices.set([a, a + n, a + 1, a + 1, a + n, a + n + 1], k); k += 6; }
  }
  // The trail, draped on the detailed surface. Each centreline point is doubled; the shader widens it in pixels.
  const trail = tile.trail.map(([x, z, h]) => {
    const y = bilinear(fine, n, (x + 1) / step, (z + 1) / step);
    return [x, y + .004, z, h ?? tile.lo + (y - .05) * metres, 0];
  });
  for (let i = 1; i < trail.length; i++) trail[i][4] = trail[i - 1][4] + Math.hypot(trail[i][0] - trail[i - 1][0], trail[i][2] - trail[i - 1][2]);
  const length = trail.at(-1)[4];
  const strip = new Float32Array(trail.length * 16);
  trail.forEach((p, i) => {
    p[4] /= length;
    const a = trail[Math.max(0, i - 1)], b = trail[Math.min(i + 1, trail.length - 1)];
    for (let side = 0; side < 2; side++)
      strip.set([p[0], p[1], p[2], b[0] - a[0], b[1] - a[1], b[2] - a[2], p[4], 2 * side - 1], (2 * i + side) * 8);
  });
  return { vertices, indices, strip, trail, metres, step, size: n, fine };
}

self.onmessage = async () => {
  try {
    const response = await fetch('./whitney.json');
    if (!response.ok) throw Error(response.statusText);
    const mesh = build(await response.json());
    self.postMessage({ mesh }, [mesh.vertices.buffer, mesh.indices.buffer, mesh.strip.buffer, mesh.fine.buffer]);
  } catch (error) { self.postMessage({ error: String(error) }); }
};
