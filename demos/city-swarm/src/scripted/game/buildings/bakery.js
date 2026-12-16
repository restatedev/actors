// Bakes bread from flour and water.
import { give, take } from '../engine.js';

export default {
  id: 'bakery',
  name: 'Bakery',
  icon: '🥖',
  color: '#f0c27b',
  on: 'grass',
  cost: { planks: 2, stone: 2 },
  tick(stock) {
    if (take(stock, { flour: 1, water: 1 })) give(stock, { bread: 2 });
  },
};
