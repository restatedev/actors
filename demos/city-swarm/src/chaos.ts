/**
 * Chaos, for the demo: crashes a few of a run's agents mid-turn, as if their machines died, while every other agent
 * works on. A crashed turn fails its attempt with an error that asks Restate to retry it in a few seconds; the retry
 * resumes the agent from its database, as after a crash of the whole process: the model replies it had are not asked
 * for again, its completed tool calls do not run again, and its sandbox is where it was.
 *
 *   curl localhost:8080/chaos/<run>/crash --json '{"count": 10}'
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { options } from './options.ts';
import { trace } from './trace.ts';

/** How long a crashed agent stays down before Restate retries it: `DOWN_MS` to twice that, so not all at once. */
const DOWN_MS = Number(process.env.DOWN_MS ?? 8000);

/**
 * The turns under way in this process, by agent key: the way to crash each (it fails the turn's attempt, as the death
 * of the agent's machine would), and, for a builder, how many buildings it has placed in this turn.
 */
export const turns = new Map<string, { crash: (error: Error) => void; placed: number }>();

export const chaos = restate.actor({
  name: 'chaos',
  options,
  handlers: {
    /**
     * Crashes `count` of the run's district agents now at work: builders first, those two or three buildings into the
     * four or five of their district before the rest, so that a crash keeps some and leaves some; then inspectors.
     * Answers their keys.
     */
    crash: {
      input: restate.serde.schema(z.object({ count: z.number().int().min(1).max(100).default(10) })),
      handler: async (ctx, { count }) => {
        const mine = [...turns.keys()].filter((key) => key.startsWith(`${ctx.key}:`));
        const shuffled = (keys: string[]) => keys.sort(() => Math.random() - 0.5);
        const halfway = (key: string) => Math.abs(turns.get(key)!.placed - 2.5);
        const builders = shuffled(mine.filter((key) => key.includes(':district:'))).sort(
          (a, b) => halfway(a) - halfway(b),
        );
        const inspectors = shuffled(mine.filter((key) => key.includes(':inspect:')));
        const crashed = [...builders, ...inspectors].slice(0, count);
        for (const key of crashed) {
          const retryAfter = Math.round(DOWN_MS * (1 + Math.random()));
          trace('crash', key, retryAfter);
          // No stack: what failed is the agent's machine, not a line of its code.
          turns.get(key)?.crash(Object.assign(new Error('the agent crashed'), { retryAfter, stack: '' }));
        }
        return crashed;
      },
    },
  },
});
