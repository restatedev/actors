// The release check: lists every building in manifest.json, then runs a city with one of each for a while,
// and fails if a resource ever goes below zero or the city never makes gold and prestige.
import { readdirSync, writeFileSync } from 'node:fs';
import { emptyStock, RESOURCES } from './engine.js';

const ticks = Number(process.argv[2] ?? 300);
const files = readdirSync(new URL('./buildings/', import.meta.url)).filter((f) => f.endsWith('.js'));
const buildings = [];
for (const f of files) buildings.push((await import(`./buildings/${f}`)).default);
writeFileSync(
  new URL('./manifest.json', import.meta.url),
  JSON.stringify({ buildings: buildings.map((b) => b.id) }, null, 2),
);

const stock = emptyStock();
for (let t = 1; t <= ticks; t++) {
  for (const b of buildings) b.tick(stock);
  const low = RESOURCES.find((r) => stock[r] < 0);
  if (low) {
    console.error(`tick ${t}: ${low} is at ${stock[low]}`);
    process.exit(1);
  }
}
console.log(
  `${buildings.length} buildings, ${ticks} ticks: ${RESOURCES.filter((r) => stock[r] > 0)
    .map((r) => `${r} ${stock[r]}`)
    .join(', ')}`,
);
if (!(stock.gold > 0 && stock.prestige > 0)) {
  console.error('the city made no gold or no prestige');
  process.exit(1);
}
console.log('no resource ever went below zero');
