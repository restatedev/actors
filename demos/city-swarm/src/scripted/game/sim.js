// The release check: lists every building in manifest.json, then runs the city for a while, and fails if a resource
// ever goes below zero or the city never makes gold and prestige. Once the land is surveyed, the city is every
// district's buildings, and every district must be built; before, it is one of each building.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { emptyStock, RESOURCES } from './engine.js';

const ticks = Number(process.argv[2] ?? 300);
const fail = (why) => {
  console.error(why);
  process.exit(1);
};

const modules = {};
for (const f of readdirSync(new URL('./buildings/', import.meta.url)).filter((f) => f.endsWith('.js'))) {
  const b = (await import(`./buildings/${f}`)).default;
  modules[b.id] = b;
}
const manifest = { buildings: Object.keys(modules) };

let city = Object.values(modules);
let what = `${city.length} buildings`;
const surveyed = new URL('./plots.json', import.meta.url);
if (existsSync(surveyed)) {
  const { n, seed, plots } = JSON.parse(readFileSync(surveyed, 'utf8'));
  city = [];
  for (const p of plots) {
    const file = new URL(`./districts/${p.id}.json`, import.meta.url);
    if (!existsSync(file)) fail(`district ${p.id} is not built`);
    for (const q of JSON.parse(readFileSync(file, 'utf8')).placements) city.push(modules[q.building]);
  }
  Object.assign(manifest, { land: { n, seed }, districts: plots.map((p) => p.id) });
  what = `${plots.length} districts, ${city.length} buildings`;
}
writeFileSync(new URL('./manifest.json', import.meta.url), JSON.stringify(manifest, null, 2));

const stock = emptyStock();
for (let t = 1; t <= ticks; t++) {
  for (const b of city) b.tick(stock);
  const low = RESOURCES.find((r) => stock[r] < 0);
  if (low) fail(`tick ${t}: ${low} is at ${stock[low]}`);
}
console.log(
  `${what}, ${ticks} ticks: ${RESOURCES.filter((r) => stock[r] > 0)
    .map((r) => `${r} ${stock[r]}`)
    .join(', ')}`,
);
if (!(stock.gold > 0 && stock.prestige > 0)) fail('the city made no gold or no prestige');
console.log('no resource ever went below zero');
