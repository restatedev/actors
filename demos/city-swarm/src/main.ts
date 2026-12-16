/**
 * The swarm: the board and the agents, served on port 9080 (or `PORT`). Kill this process at any point and start it
 * again: Restate retries what was running, every agent carries on from what its database committed, and finds its
 * sandbox again by its key.
 *
 *   node src/main.ts
 */
import * as restate from '@restatedev/actors';
import { coder, integrator, planner, reviewer } from './agents.ts';
import { board } from './board.ts';

await restate.serve(board, planner, coder, reviewer, integrator);
