// The contract every building keeps, checked for each module in buildings/ (or only BUILDING, if set).
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { emptyStock, RESOURCES } from '../engine.js';

const dir = new URL('../buildings/', import.meta.url);

const only = process.env.BUILDING;

for (const file of readdirSync(dir).filter((f) => f.endsWith('.js') && (!only || f === `${only}.js`))) {
  const { default: b } = await import(new URL(file, dir));

  test(`${file} has what the engine needs`, () => {
    for (const key of ['id', 'name', 'icon', 'on', 'cost', 'tick']) assert.ok(key in b, `${file} has no ${key}`);
  });

  test(`${b.name} never spends what the city does not have`, () => {
    const stock = emptyStock();
    b.tick(stock);
    for (const r of RESOURCES) {
      assert.ok(
        stock[r] >= 0,
        `${b.name} left ${r} at ${stock[r]}: a building must not spend what the city does not have`,
      );
    }
  });
}
