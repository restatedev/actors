// The city's engine: the map, the stock of resources, and the tick that runs every building once.
// Runs in the browser and in Node, so that each building can be tested on its own.

export const RESOURCES = [
  'wood', 'stone', 'wheat', 'ore', 'water', 'people',
  'flour', 'planks', 'blocks', 'iron',
  'bread', 'furniture', 'tools', 'beer',
  'gold', 'prestige',
]; // prettier-ignore

export function emptyStock() {
  return Object.fromEntries(RESOURCES.map((r) => [r, 0]));
}

/** Takes `needs` from the stock if all of it is there, and says whether it did. Never takes part of it. */
export function take(stock, needs) {
  for (const [r, n] of Object.entries(needs)) if ((stock[r] ?? 0) < n) return false;
  for (const [r, n] of Object.entries(needs)) stock[r] -= n;
  return true;
}

export function give(stock, outputs) {
  for (const [r, n] of Object.entries(outputs)) stock[r] = (stock[r] ?? 0) + n;
}

// A small seeded random, so every city has the same map.
function random(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

export const TERRAIN = { grass: '#5b8c3a', forest: '#2f5d2a', rock: '#7d7a72', water: '#3b6ea8', shore: '#8fae5a' };

// Grass next to water is shore, where a well can dig.
function shore(terrain) {
  for (let y = 0; y < terrain.length; y++)
    for (let x = 0; x < terrain[y].length; x++) {
      const near = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => terrain[y + dy]?.[x + dx] === 'water');
      if (terrain[y][x] === 'grass' && near) terrain[y][x] = 'shore';
    } // prettier-ignore
}

/** A new city: grass, a lake, woods and rocks; a little wood and stone to start with. */
export function newCity({ w = 22, h = 13, seed = 7 } = {}) {
  const rand = random(seed);
  const terrain = Array.from({ length: h }, () => Array(w).fill('grass'));
  const blob = (kind, cx, cy, r) => {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - cx, (y - cy) * 1.3) + rand() * 1.6;
        if (d < r) terrain[y][x] = kind;
      }
  };
  blob('water', w - 4, 3, 3.6);
  blob('forest', 3, 3, 3.4);
  blob('forest', 6, h - 2, 2.6);
  blob('rock', w - 5, h - 3, 3);
  blob('rock', 11, 1, 1.8);
  shore(terrain);
  const stock = emptyStock();
  give(stock, { wood: 12, stone: 8 });
  return { w, h, terrain, placed: [], stock, ticks: 0 };
}

/** Whether ground `t` suits building `b`: `on: 'grass'` takes grass or shore, the others their own ground. */
export const suits = (b, t) => (b.on === 'grass' ? t === 'grass' || t === 'shore' : t === b.on);

const fits = (city, b, x, y) => !city.placed.some((p) => p.x === x && p.y === y) && suits(b, city.terrain[y][x]);

/** The free tile that suits `b` closest to the middle of the map, or undefined. */
export function findSpot(city, b) {
  let best;
  for (let y = 0; y < city.h; y++)
    for (let x = 0; x < city.w; x++) {
      if (!fits(city, b, x, y)) continue;
      const d = Math.hypot(x - city.w / 2, (y - city.h / 2) * 1.4);
      if (best === undefined || d < best.d) best = { x, y, d };
    }
  return best;
}

/** Places `b` if the city can pay for it and has a tile for it, and says whether it did. */
export function place(city, b, spot = findSpot(city, b)) {
  if (spot === undefined || !take(city.stock, b.cost ?? {})) return false;
  city.placed.push({ id: b.id, b, x: spot.x, y: spot.y, at: city.ticks });
  return true;
}

/** One turn of the city: every building, in the order it was placed. */
export function tick(city) {
  for (const p of city.placed) p.b.tick(city.stock);
  city.ticks++;
}

/** The size of a district's plot, in tiles. */
export const PLOT = { w: 5, h: 5 };

// The grid of plots for `n` districts: as few empty plots as can be, about twice as wide as high.
function grid(n) {
  let best;
  for (let cols = Math.ceil(Math.sqrt(n)); cols <= Math.ceil(Math.sqrt(n * 3)); cols++) {
    const rows = Math.ceil(n / cols);
    const score = (cols * rows - n) * 4 + Math.abs(cols / rows - 2);
    if (best === undefined || score < best.score) best = { cols, rows, score };
  }
  return best;
}

/**
 * The land for `n` districts: a grid of plots of `PLOT` tiles, with woods, rocks and ponds across it. Each plot
 * keeps open grass in its middle, so that every district has room to build. The same `n` and `seed` make the same
 * land, in the browser and in Node.
 */
export function newLand({ n = 200, seed = 11 } = {}) {
  const { cols, rows } = grid(n);
  const w = cols * PLOT.w;
  const h = rows * PLOT.h;
  const rand = random(seed);
  const terrain = Array.from({ length: h }, () => Array(w).fill('grass'));
  const blob = (kind, cx, cy, r) => {
    for (let y = Math.max(0, Math.floor(cy - r - 1)); y < Math.min(h, cy + r + 1); y++)
      for (let x = Math.max(0, Math.floor(cx - r - 1)); x < Math.min(w, cx + r + 1); x++)
        if (Math.hypot(x - cx, y - cy) + rand() * 1.2 < r) terrain[y][x] = kind;
  };
  const area = w * h;
  for (let i = 0; i < area / 85; i++) blob('forest', rand() * w, rand() * h, 1.4 + rand() * 2);
  for (let i = 0; i < area / 100; i++) blob('rock', rand() * w, rand() * h, 1.2 + rand() * 1.4);
  for (let i = 0; i < area / 150; i++) blob('water', rand() * w, rand() * h, 1.4 + rand() * 2);
  const plots = [];
  for (let i = 0; i < n; i++) {
    const x = (i % cols) * PLOT.w;
    const y = Math.floor(i / cols) * PLOT.h;
    plots.push({ id: `d${i + 1}`, x, y, w: PLOT.w, h: PLOT.h });
    for (let dy = 1; dy <= 2; dy++) for (let dx = 1; dx <= 3; dx++) terrain[y + dy][x + dx] = 'grass';
  }
  shore(terrain);
  return { w, h, terrain, plots, placed: [], stock: emptyStock(), ticks: 0 };
}
