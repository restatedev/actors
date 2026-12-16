// Smelts ore into iron, burning wood.
import { give, take } from '../engine.js';

export default {
  id: 'smelter',
  name: 'Smelter',
  icon: '🔥',
  color: '#d9534f',
  on: 'grass',
  cost: { wood: 3, stone: 4 },
  tick(stock) {
    if (take(stock, { ore: 1, wood: 1 })) give(stock, { iron: 1 });
  },
};
