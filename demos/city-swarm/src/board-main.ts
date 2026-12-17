/**
 * The board, in a process of its own, on port 9081 (or `PORT`): the agents' process can be killed and started again
 * while the board keeps the graph and answers the dashboard. `npm run board`.
 */
import * as restate from '@restatedev/actors';
import { board } from './board.ts';

process.env.PORT ??= '9081';
await restate.serve(board);
