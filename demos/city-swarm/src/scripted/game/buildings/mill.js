// Grinds the farm's wheat into flour.
import { give, take } from '../engine.js';

export default {
  id: 'mill',
  name: 'Mill',
  icon: '🌀',
  color: '#e8d9a8',
  on: 'grass',
  cost: { wood: 4, stone: 2 },
  tick(stock) {
    if (take(stock, { wheat: 2 })) give(stock, { flour: 1 });
  },
};
