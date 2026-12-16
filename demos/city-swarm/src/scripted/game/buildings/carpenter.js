// Makes furniture from planks.
import { give, take } from '../engine.js';

export default {
  id: 'carpenter',
  name: 'Carpenter',
  icon: '🪑',
  color: '#9c6b3c',
  on: 'grass',
  cost: { planks: 3 },
  tick(stock) {
    if (take(stock, { planks: 2 })) give(stock, { furniture: 1 });
  },
};
