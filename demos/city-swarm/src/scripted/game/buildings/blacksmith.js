// Forges iron into tools.
import { give, take } from '../engine.js';

export default {
  id: 'blacksmith',
  name: 'Blacksmith',
  icon: '⚒️',
  color: '#4a4e5a',
  on: 'grass',
  cost: { planks: 2, blocks: 1 },
  tick(stock) {
    if (take(stock, { iron: 1 })) give(stock, { tools: 1 });
  },
};
