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
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const near = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => terrain[y + dy]?.[x + dx] === 'water');
      if (terrain[y][x] === 'grass' && near) terrain[y][x] = 'shore';
    } // prettier-ignore
  const stock = emptyStock();
  give(stock, { wood: 12, stone: 8 });
  return { w, h, terrain, placed: [], stock, ticks: 0 };
}

const fits = (city, b, x, y) => {
  const t = city.terrain[y][x];
  if (city.placed.some((p) => p.x === x && p.y === y)) return false;
  if (b.on === 'grass') return t === 'grass' || t === 'shore';
  return t === b.on;
};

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
