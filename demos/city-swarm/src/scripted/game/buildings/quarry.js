// Cuts stone from the rocks.
import { give } from '../engine.js';

export default {
  id: 'quarry',
  name: 'Quarry',
  icon: '🪨',
  color: '#a39d8f',
  on: 'rock',
  cost: { wood: 2 },
  tick(stock) {
    give(stock, { stone: 2 });
  },
};
