// Grows wheat on open grass.
import { give } from '../engine.js';

export default {
  id: 'farm',
  name: 'Farm',
  icon: '🌾',
  color: '#d8b64a',
  on: 'grass',
  cost: { wood: 2 },
  tick(stock) {
    give(stock, { wheat: 3 });
  },
};
