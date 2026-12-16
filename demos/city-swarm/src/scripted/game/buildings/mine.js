// Digs ore out of the rocks.
import { give } from '../engine.js';

export default {
  id: 'mine',
  name: 'Mine',
  icon: '⛏️',
  color: '#5d5a66',
  on: 'rock',
  cost: { wood: 3 },
  tick(stock) {
    give(stock, { ore: 1 });
  },
};
