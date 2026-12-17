/**
 * The swarm: the agents, served on port 9080 (or `PORT`); the board has a process of its own (`board-main.ts`). Kill
 * this process at any point and start it again: Restate retries what was running, every agent carries on from what its
 * database committed, and finds its sandbox again by its key.
 *
 *   node src/main.ts
 */
import * as restate from '@restatedev/actors';
import { builder, coder, inspector, integrator, planner, reviewer, surveyor } from './agents.ts';
import { chaos } from './chaos.ts';

await restate.serve(planner, coder, reviewer, surveyor, builder, inspector, integrator, chaos);
