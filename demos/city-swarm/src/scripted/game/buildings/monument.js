// The city's pride: built of blocks, with tools and people.
import { give, take } from '../engine.js';

export default {
  id: 'monument',
  name: 'Monument',
  icon: '🗿',
  color: '#95a5a6',
  on: 'grass',
  cost: { blocks: 4, tools: 2 },
  tick(stock) {
    if (take(stock, { blocks: 2, tools: 1, people: 1 })) give(stock, { prestige: 1 });
  },
};
