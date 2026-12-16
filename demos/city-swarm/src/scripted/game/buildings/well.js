// Draws water by the lake.
import { give } from '../engine.js';

export default {
  id: 'well',
  name: 'Well',
  icon: '💧',
  color: '#6fa8dc',
  on: 'shore',
  cost: { stone: 2 },
  tick(stock) {
    give(stock, { water: 2 });
  },
};
