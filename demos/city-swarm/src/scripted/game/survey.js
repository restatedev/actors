// The survey: splits the land into districts and zones each one by what its ground is good for. Rock makes a quarry
// or a mine, shore a riverside, woods a forestry district, open grass farmland; the plots in the middle of the land
// are the town center.
//
//   node survey.js 200   # writes plots.json, zones.txt and a file per district, and says how many of each zone
//
// A district's file, plots/d17.json, is what its builder reads: the buildings of its zone, the ground each one
// stands on, and the district's own ground, a row of letters per row of tiles (g grass, s shore, f forest, r rock,
// w water).
import { mkdirSync, writeFileSync } from 'node:fs';
import { newLand } from './engine.js';

/** What each zone builds, one entry per building. */
export const ZONES = {
  forestry: ['lumberjack', 'lumberjack', 'sawmill', 'carpenter', 'house'],
  quarry: ['quarry', 'quarry', 'mason', 'house'],
  mining: ['mine', 'mine', 'smelter', 'blacksmith', 'house'],
  riverside: ['well', 'well', 'brewery', 'farm', 'house'],
  farmland: ['farm', 'farm', 'mill', 'bakery', 'house'],
  center: ['market', 'monument', 'house', 'house'],
};

/** The ground a building stands on, as the zoning rules have it: the others stand on grass (or shore). */
const ON = { lumberjack: 'forest', quarry: 'rock', mine: 'rock', well: 'shore' };

const SEED = 11;
const FILE = new URL('./plots.json', import.meta.url);

const rowsOf = (land, p) => land.terrain.slice(p.y, p.y + p.h).map((row) => row.slice(p.x, p.x + p.w));
const LETTER = { grass: 'g', shore: 's', forest: 'f', rock: 'r', water: 'w' };

function survey(n) {
  const land = newLand({ n, seed: SEED });
  const middle = (p) => Math.hypot(p.x + p.w / 2 - land.w / 2, (p.y + p.h / 2 - land.h / 2) * 1.5);
  const centers = new Set(
    [...land.plots]
      .sort((a, b) => middle(a) - middle(b))
      .slice(0, Math.max(1, Math.round(n / 25)))
      .map((p) => p.id),
  );
  let rocky = 0;
  const plots = land.plots.map((p) => {
    const ground = rowsOf(land, p).flat();
    const has = (kind, least) => ground.filter((t) => t === kind).length >= least;
    const zone = centers.has(p.id)
      ? 'center'
      : has('rock', 2)
        ? rocky++ % 2 === 0
          ? 'quarry'
          : 'mining'
        : has('shore', 3)
          ? 'riverside'
          : has('forest', 3)
            ? 'forestry'
            : 'farmland';
    const buildings = ZONES[zone];
    const on = Object.fromEntries(buildings.map((b) => [b, ON[b] ?? 'grass']));
    const rows = rowsOf(land, p).map((row) => row.map((t) => LETTER[t]).join(''));
    return { ...p, zone, buildings, on, ground: rows };
  });
  return { n, seed: SEED, w: land.w, h: land.h, plots };
}

const result = survey(Number(process.argv[2] ?? 200));
// The whole land for the inspectors and the release check, without each district's ground; and a file per district.
writeFileSync(FILE, JSON.stringify({ ...result, plots: result.plots.map(({ on, ground, ...p }) => p) }));
mkdirSync(new URL('./plots/', import.meta.url), { recursive: true });
for (const p of result.plots) writeFileSync(new URL(`./plots/${p.id}.json`, import.meta.url), JSON.stringify(p));
// The districts of each zone, short enough to read whole at any size of land.
const lines = Object.entries(ZONES).map(
  ([zone, buildings]) =>
    `${zone} (${buildings.join(', ')}): ${result.plots
      .filter((p) => p.zone === zone)
      .map((p) => p.id)
      .join(' ')}`,
);
writeFileSync(new URL('./zones.txt', import.meta.url), `${lines.join('\n')}\n`);
const zones = {};
for (const p of result.plots) zones[p.zone] = (zones[p.zone] ?? 0) + 1;
console.log(
  `${result.plots.length} districts on a ${result.w}×${result.h} land: ` +
    Object.entries(zones)
      .map(([z, c]) => `${c} ${z}`)
      .join(', '),
);
