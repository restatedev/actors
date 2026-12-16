/**
 * The swarm: every actor of the demo, served on port 9080 (or `PORT`). Kill this process at any point and start it
 * again: Restate retries what was running, and each agent carries on from what its database committed.
 *
 *   node src/main.ts
 */
import * as restate from '@restatedev/actors';
import { attendee } from './attendee.ts';
import { coordinator } from './coordinator.ts';
import { approvals, board, budget, inventory } from './world.ts';

await restate.serve(coordinator, attendee, inventory, budget, approvals, board);
