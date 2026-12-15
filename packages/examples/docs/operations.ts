/**
 * docs/applications/operations.md: a program that serves an actor and a
 * service, with `restate.serve`.
 *
 *   node docs/operations.ts
 *   RESTATE_SERVE_ONLY=counter node docs/operations.ts   # the actor alone
 */
import * as restate from '@restatedev/actors';

const counter = restate.actor({
  name: 'counter',
  schema: ['CREATE TABLE adds (id TEXT PRIMARY KEY, n INTEGER NOT NULL)'],
  handlers: {
    add: async (ctx, by: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO adds (id, n) VALUES (?, ?)', [ctx.invocation.id, by]);
    },
  },
});

const clock = restate.service({
  name: 'clock',
  handlers: {
    now: async (ctx: restate.Context) => ctx.date.now(),
  },
});

// #region serve
// On PORT, 9080 by default. RESTATE_SERVE_ONLY=counter serves only the services it names.
await restate.serve(counter, clock);
// #endregion
