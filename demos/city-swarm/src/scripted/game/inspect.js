// The zoning rules, for one district: `node inspect.js d17`. Every building of its zone, each inside the district,
// one to a tile, on ground that suits it. Exits 1 with the first rule the district breaks.
import { existsSync, readFileSync } from 'node:fs';
import { newLand, suits } from './engine.js';

const id = process.argv[2];
const { n, seed, plots } = JSON.parse(readFileSync(new URL('./plots.json', import.meta.url), 'utf8'));
const plot = plots.find((p) => p.id === id);
const file = new URL(`./districts/${id}.json`, import.meta.url);

const fail = (why) => {
  console.error(`FAIL: ${why}`);
  process.exit(1);
};

if (plot === undefined) fail(`there is no district ${id}`);
if (!existsSync(file)) fail(`districts/${id}.json is missing`);
const { placements } = JSON.parse(readFileSync(file, 'utf8'));
const land = newLand({ n, seed });
const taken = new Set();
const left = [...plot.buildings];

for (const p of placements) {
  const b = (await import(`./buildings/${p.building}.js`)).default;
  const at = `the ${b.name} at (${p.x}, ${p.y})`;
  const inside = p.x >= plot.x && p.x < plot.x + plot.w && p.y >= plot.y && p.y < plot.y + plot.h;
  if (!inside) fail(`${at} is outside ${id}`);
  if (taken.has(`${p.x},${p.y}`)) fail(`${at} shares its tile with another building`);
  taken.add(`${p.x},${p.y}`);
  const ground = land.terrain[p.y][p.x];
  if (!suits(b, ground)) fail(`${at} stands on ${ground}: a ${b.name.toLowerCase()} must stand on ${b.on}`);
  const i = left.indexOf(p.building);
  if (i === -1) fail(`${id} is ${plot.zone}: it has no place for another ${b.name.toLowerCase()}`);
  left.splice(i, 1);
}
if (left.length > 0) fail(`${id} is ${plot.zone}, and still needs: ${left.join(', ')}`);
console.log(`${id}: ${placements.length} buildings of a ${plot.zone} district, each on ground that suits it`);
