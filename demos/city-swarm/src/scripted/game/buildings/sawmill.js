// Saws logs into planks.
import { give, take } from '../engine.js';

export default {
  id: 'sawmill',
  name: 'Sawmill',
  icon: '🪚',
  color: '#b08850',
  on: 'grass',
  cost: { wood: 3, stone: 2 },
  tick(stock) {
    if (take(stock, { wood: 2 })) give(stock, { planks: 1 });
  },
};
