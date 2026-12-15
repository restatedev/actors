/**
 * docs/actors/long-work.md: work that outlasts Restate's inactivity
 * timeout (`ctx.working`), stopping it with `ctx.invocation.cancelSignal`,
 * and awaiting a `ctx.rpc` outside `ctx.working` so the invocation can suspend.
 *
 *   node docs/long-work.ts
 */
import { setTimeout } from 'node:timers/promises';
import * as restate from '@restatedev/actors';

/** Work of the handler's own that takes 90 seconds, longer than Restate's default inactivity timeout. */
async function slowSummary(text: string, signal?: AbortSignal) {
  await setTimeout(90_000, undefined, { signal });
  return text.slice(0, 100);
}

const shop = restate.service({
  name: 'shop',
  handlers: {
    place: async (_ctx: restate.Context, draft: string) => `placed: ${draft}`,
  },
});

// #region working
async function summarize(ctx: restate.ActorContext, text: string) {
  // Kept alive while it runs, and aborted at a cancellation or when the attempt ends.
  const summary = await ctx.working(() => slowSummary(text, ctx.invocation.cancelSignal));
  await ctx.db.execute('INSERT OR IGNORE INTO summaries (id, text) VALUES (?, ?)', [ctx.invocation.id, summary]);
  return summary;
}
// #endregion

// #region suspend
async function order(ctx: restate.ActorContext, prompt: string) {
  // Work of its own: kept alive in ctx.working, stopped by cancelSignal.
  const draft = await ctx.working(() => slowSummary(prompt, ctx.invocation.cancelSignal));
  // Awaited outside ctx.working: Restate may suspend the invocation while shop.place runs.
  const options = { idempotencyKey: `${ctx.invocation.id}:place` };
  return ctx.rpc(shop, options).place(draft);
}
// #endregion

const assistant = restate.actor({
  name: 'assistant',
  schema: ['CREATE TABLE summaries (id TEXT PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: { summarize, order },
});

await restate.serve(assistant, shop);
