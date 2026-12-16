// Fells trees in the woods. Free to build, so a city can always start.
import { give } from '../engine.js';

export default {
  id: 'lumberjack',
  name: 'Lumberjack',
  icon: '🪓',
  color: '#7a5a32',
  on: 'forest',
  cost: {},
  tick(stock) {
    give(stock, { wood: 3 });
  },
};
