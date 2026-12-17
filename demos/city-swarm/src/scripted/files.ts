/**
 * The files the scripted coders write: the game in `game/`, read as text. The tests a coder writes for a building
 * are made here from the spec: each runs the building on top of the buildings it takes from.
 */
import { readFileSync } from 'node:fs';
import { building, chain } from '../spec.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The test of a building: with it, the chain it sits on makes something it does not make without it. */
export function chainTest(id: string): string {
  const b = building(id);
  const order = chain(id);
  const below = order.filter((o) => o !== id);
  const on = below.length === 0 ? 'on its own' : `on top of the ${below.map((o) => building(o).name).join(', the ')}`;
  return `// The ${b.name}, ${on}.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyStock, RESOURCES } from '../engine.js';
${order.map((o) => `import ${o} from '../buildings/${o}.js';`).join('\n')}

const run = (buildings) => {
  const stock = emptyStock();
  for (let i = 0; i < 12; i++) for (const b of buildings) b.tick(stock);
  return stock;
};

test('the ${b.name} makes something ${on}', () => {
  const without = run([${below.join(', ')}]);
  const withIt = run([${order.join(', ')}]);
  assert.ok(RESOURCES.some((r) => withIt[r] > without[r]), 'the ${b.name} made nothing');
});
`;
}

/** What the surveyor writes: the survey that zones the land, and the zoning rules the inspectors run. */
export function surveyFiles(): Record<string, string> {
  return { 'survey.js': read('game/survey.js'), 'inspect.js': read('game/inspect.js') };
}

/** What a task's coder writes, by path. */
export function filesFor(task: string): Record<string, string> {
  if (task === 'engine') {
    return Object.fromEntries(
      ['package.json', 'engine.js', 'draw.js', 'index.html', 'sim.js', 'test/conformance.test.js'].map((p) => [
        p,
        read(`game/${p}`),
      ]),
    );
  }
  const [kind, id] = task.split(':') as [string, string];
  const code = read(`game/buildings/${id}.js`);
  if (kind === 'fix') return { [`buildings/${id}.js`]: code };
  // The smelter's first try forgets to check its inputs: the reviewer's run of the contract catches it.
  const first = id === 'smelter' ? read('smelter-first-try.js') : code;
  return { [`buildings/${id}.js`]: first, [`test/${id}.test.js`]: chainTest(id) };
}
