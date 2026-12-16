// The survey: splits the land into districts and zones each one by what its ground is good for. Rock makes a quarry
// or a mine, shore a riverside, woods a forestry district, open grass farmland; the plots in the middle of the land
// are the town center.
//
//   node survey.js 200          # writes plots.json and zones.txt, and says how many districts of each zone
//   node survey.js --plot d17   # one district, with its ground: g grass, s shore, f forest, r rock, w water
import { readFileSync, writeFileSync } from 'node:fs';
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

const SEED = 11;
const FILE = new URL('./plots.json', import.meta.url);

const tiles = (land, p) => land.terrain.slice(p.y, p.y + p.h).flatMap((row) => row.slice(p.x, p.x + p.w));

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
    const ground = tiles(land, p);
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
    return { ...p, zone, buildings: ZONES[zone] };
  });
  return { n, seed: SEED, w: land.w, h: land.h, plots };
}

if (process.argv[2] === '--plot') {
  const { n, seed, plots } = JSON.parse(readFileSync(FILE, 'utf8'));
  const plot = plots.find((p) => p.id === process.argv[3]);
  if (plot === undefined) throw new Error(`no district ${process.argv[3]}`);
  const land = newLand({ n, seed });
  const letter = { grass: 'g', shore: 's', forest: 'f', rock: 'r', water: 'w' };
  const ground = land.terrain.slice(plot.y, plot.y + plot.h).map((row) =>
    row
      .slice(plot.x, plot.x + plot.w)
      .map((t) => letter[t])
      .join(''),
  );
  // The ground each of its buildings stands on, from the buildings' own code.
  const on = {};
  for (const id of new Set(plot.buildings)) on[id] = (await import(`./buildings/${id}.js`)).default.on;
  console.log(JSON.stringify({ ...plot, on, ground }));
} else {
  const result = survey(Number(process.argv[2] ?? 200));
  writeFileSync(FILE, JSON.stringify(result));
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
}
