// Dresses stone into building blocks.
import { give, take } from '../engine.js';

export default {
  id: 'mason',
  name: 'Mason',
  icon: '🧱',
  color: '#b5651d',
  on: 'grass',
  cost: { wood: 3, stone: 3 },
  tick(stock) {
    if (take(stock, { stone: 2 })) give(stock, { blocks: 1 });
  },
};
