/**
 * Chaos, for the demo: crashes a few of a run's agents mid-turn, as if their machines died, while every other agent
 * works on. A crashed turn fails its attempt with an error that asks Restate to retry it in `DOWN_MS`; the retry
 * resumes the agent from its database, as after a crash of the whole process: the model replies it had are not asked
 * for again, its completed tool calls do not run again, and its sandbox is where it was.
 *
 *   curl localhost:8080/chaos/<run>/crash --json '{"count": 10}'
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { turns } from './agents.ts';
import { options } from './board.ts';
import { trace } from './trace.ts';

/** How long a crashed agent stays down before Restate retries it. */
const DOWN_MS = Number(process.env.DOWN_MS ?? 6000);

export const chaos = restate.actor({
  name: 'chaos',
  options,
  handlers: {
    /** Crashes `count` of the run's district agents now at work (builders and inspectors), at random; answers their keys. */
    crash: {
      input: restate.serde.schema(z.object({ count: z.number().int().min(1).max(100).default(10) })),
      handler: async (ctx, { count }) => {
        const working = [...turns.keys()].filter(
          (key) => key.startsWith(`${ctx.key}:`) && /:(district|inspect):/.test(key),
        );
        const crashed = working.sort(() => Math.random() - 0.5).slice(0, count);
        for (const key of crashed) {
          trace('crash', key);
          turns.get(key)?.(Object.assign(new Error('the agent crashed'), { retryAfter: DOWN_MS }));
        }
        return crashed;
      },
    },
  },
});
