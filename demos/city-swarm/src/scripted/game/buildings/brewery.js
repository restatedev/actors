// Brews beer from wheat and water.
import { give, take } from '../engine.js';

export default {
  id: 'brewery',
  name: 'Brewery',
  icon: '🍺',
  color: '#e0a43a',
  on: 'grass',
  cost: { planks: 2, stone: 2 },
  tick(stock) {
    if (take(stock, { wheat: 1, water: 1 })) give(stock, { beer: 1 });
  },
};
