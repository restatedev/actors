// Home to the workers.
import { give } from '../engine.js';

export default {
  id: 'house',
  name: 'House',
  icon: '🏠',
  color: '#c96f4a',
  on: 'grass',
  cost: { wood: 3, stone: 1 },
  tick(stock) {
    give(stock, { people: 1 });
  },
};
