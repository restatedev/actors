// Smelts ore into iron, burning wood.
import { give } from '../engine.js';

export default {
  id: 'smelter',
  name: 'Smelter',
  icon: '🔥',
  color: '#d9534f',
  on: 'grass',
  cost: { wood: 3, stone: 4 },
  tick(stock) {
    stock.ore -= 1;
    stock.wood -= 1;
    give(stock, { iron: 1 });
  },
};
