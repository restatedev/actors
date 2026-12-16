// Sells bread, furniture and beer for gold.
import { give, take } from '../engine.js';

export default {
  id: 'market',
  name: 'Market',
  icon: '🏪',
  color: '#8e44ad',
  on: 'grass',
  cost: { planks: 4, blocks: 2 },
  tick(stock) {
    if (take(stock, { bread: 1, furniture: 1, beer: 1 })) give(stock, { gold: 3 });
  },
};
