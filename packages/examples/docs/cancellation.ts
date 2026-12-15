/**
 * docs/actors/cancellation.md: a handler that records its cancellation, a
 * view that cancels it (a Stop button), a handler that stops its own work
 * on `ctx.invocation.cancelSignal` and returns a partial result, and a handler
 * whose call a cancellation does not reject: it settles as its callee ends.
 *
 *   node docs/cancellation.ts
 *   curl localhost:8080/shop/alice/checkout/send --json '20'    # Restate answers with the invocation's id
 *   curl localhost:8080/shop/alice/stop --json '"inv_…"'        # that id: the checkout ends cancelled
 */
import { setTimeout } from 'node:timers/promises';
import * as restate from '@restatedev/actors';

const payments = restate.service({
  name: 'payments',
  handlers: {
    charge: async (ctx: restate.Context, amount: number) => {
      await ctx.sleep({ seconds: 30 });
      return `receipt for ${amount}`;
    },
  },
});

async function polish(word: string) {
  await setTimeout(1000);
  return word.trim();
}

// #region compensate
async function checkout(ctx: restate.ActorContext, amount: number) {
  // The checkout's row, under its invocation id: the Stop view cancels only a checkout it finds without a receipt.
  await ctx.db.execute('INSERT OR IGNORE INTO checkouts (id) VALUES (?)', [ctx.invocation.id]);
  try {
    const options = { idempotencyKey: `${ctx.invocation.id}:charge` };
    const receipt = await ctx.rpc(payments, options).charge(amount);
    await ctx.db.execute('UPDATE checkouts SET receipt = ? WHERE id = ?', [receipt, ctx.invocation.id]);
    return receipt;
  } catch (error) {
    if (!(error instanceof restate.CancelledError)) throw error;
    // A cancellation never fails ctx.db, and calls after that one rejection work.
    await ctx.db.execute('INSERT OR IGNORE INTO cancelled (id) VALUES (?)', [ctx.invocation.id]);
    throw error;
  }
}
// #endregion

// #region stop
async function stop(ctx: restate.ViewContext, invocationId: string) {
  // Only a checkout of this key that has no receipt yet: not any invocation id a caller names.
  const open = await ctx.db.get('SELECT 1 FROM checkouts WHERE id = ? AND receipt IS NULL', [invocationId]);
  if (open === undefined) throw new restate.TerminalError(`no checkout ${invocationId} without a receipt here`);
  // A view runs beside the handler of the same key, so it can cancel it.
  ctx.cancel(invocationId);
}
// #endregion

// #region partial
async function draft(ctx: restate.ActorContext, text: string) {
  const words: string[] = [];
  await ctx.working(async () => {
    for (const word of text.split(' ')) {
      if (ctx.invocation.cancelSignal.aborted) break;
      words.push(await polish(word));
    }
  });
  const done = words.join(' ');
  // ctx.db succeeds after a cancellation; returning answers with the partial draft.
  await ctx.db.execute('INSERT OR IGNORE INTO drafts (id, text) VALUES (?, ?)', [ctx.invocation.id, done]);
  return done;
}
// #endregion

// #region opt-out
async function pay(ctx: restate.ActorContext, amount: number) {
  // A cancellation still cancels the charge, but does not reject this call: it settles as the charge ends,
  // with the receipt if the charge went through first, or with the charge's failure.
  const options = { idempotencyKey: `${ctx.invocation.id}:charge`, cancelSignal: false };
  const receipt = await ctx.rpc(payments, options).charge(amount);
  await ctx.db.execute('INSERT OR IGNORE INTO checkouts (id, receipt) VALUES (?, ?)', [ctx.invocation.id, receipt]);
  return receipt;
}
// #endregion

const shop = restate.actor({
  name: 'shop',
  schema: [
    'CREATE TABLE checkouts (id TEXT PRIMARY KEY, receipt TEXT)',
    'CREATE TABLE cancelled (id TEXT PRIMARY KEY)',
    'CREATE TABLE drafts (id TEXT PRIMARY KEY, text TEXT NOT NULL)',
  ],
  handlers: { checkout, draft, pay },
  views: { stop },
});

await restate.serve(shop, payments);
