# Cancellation

Restate cancels an invocation when called through its admin API or when a handler or view calls
`ctx.cancel(invocationId)`. Cancellation aborts `ctx.invocation.cancelSignal` and rejects pending Restate waits with
`CancelledError`, while `ctx.db` continues to work so the handler can record compensation writes.

## Example

Catch `CancelledError` from `ctx.rpc` to record a cancelled checkout in `ctx.db`:

<!-- from: packages/examples/docs/cancellation.ts#compensate -->

```ts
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
```

Because a view runs beside handlers on the same key, it can implement a Stop button that cancels a running handler:

<!-- from: packages/examples/docs/cancellation.ts#stop -->

```ts
async function stop(ctx: restate.ViewContext, invocationId: string) {
  // Only a checkout of this key that has no receipt yet: not any invocation id a caller names.
  const open = await ctx.db.get('SELECT 1 FROM checkouts WHERE id = ? AND receipt IS NULL', [invocationId]);
  if (open === undefined) throw new restate.TerminalError(`no checkout ${invocationId} without a receipt here`);
  // A view runs beside the handler of the same key, so it can cancel it.
  ctx.cancel(invocationId);
}
```

Long work watches `ctx.invocation.cancelSignal`; returning a value after cancellation answers the
caller with that value:

<!-- from: packages/examples/docs/cancellation.ts#partial -->

```ts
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
```

## How a cancellation reaches the handler

```mermaid
flowchart TD
    C["Restate cancels the invocation"] --> S["ctx.invocation.cancelSignal aborts with CancelledError"]
    S --> P{"ctx.rpc results or signal reads pending, not opted out?"}
    P -- yes --> R["each rejects with CancelledError; pending calls are cancelled"]
    P -- no --> N["next ctx.rpc or signal read not opted out rejects with CancelledError before issuing"]
    R --> E{"function settles"}
    N --> E
    E -- rejects --> X["invocation ends with CancelledError (409), whatever it threw"]
    E -- returns --> V["invocation answers with the value"]
```

- **Signals:** `cancelSignal` aborts once — with `CancelledError` on cancellation, or with the attempt-end error if the
  attempt ends first. Cancellation alone does not abort `abortSignal`, because the attempt keeps running. When an
  attempt ends, `cancelSignal` fires before `abortSignal` so handler calls observe the end first.
- **`ctx.db` never fails on cancellation:** no statement or transaction is refused or rejected because of cancellation
  (SQL errors and calls made after the attempt ends still fail).
- **Waits on Restate:** every pending `ctx.rpc` result and signal read on the attempt rejects with `CancelledError`, and
  those pending calls are cancelled. If none is pending, the next `ctx.rpc` or signal read rejects before issuing
  anything. Subsequent calls work so the handler can run compensation logic. A wait can
  [opt out](#a-wait-that-opts-out).
- **Sends and storage:** cancellation never fails `ctx.send`, `ctx.cancel`, `tx.send`, `ctx.invocation.storage`, or
  signal sends ([signals](signals.md#sending)). A transaction that awaits a rejected `ctx.rpc` rolls back unless it
  catches the error.
- **How the invocation ends:** once cancellation reaches the attempt, a handler that throws or rejects ends the
  invocation with `CancelledError` (409) without retry, regardless of what it threw; a handler that returns answers with
  its value (unless the trailing database save fails).
- **Views:** views run on the same path, so the same cancellation rules hold.
- **No `explicitCancellation`:** defining or binding an actor with `explicitCancellation` is refused.

## A wait that opts out

A call (`ctx.rpc(target, { cancelSignal: false })` or on a literal target) or a
signal read (`readAt(i, { cancelSignal: false })`) that opts out is not rejected by cancellation:

<!-- from: packages/examples/docs/cancellation.ts#opt-out -->

```ts
async function pay(ctx: restate.ActorContext, amount: number) {
  // A cancellation still cancels the charge, but does not reject this call: it settles as the charge ends,
  // with the receipt if the charge went through first, or with the charge's failure.
  const options = { idempotencyKey: `${ctx.invocation.id}:charge`, cancelSignal: false };
  const receipt = await ctx.rpc(payments, options).charge(amount);
  await ctx.db.execute('INSERT OR IGNORE INTO checkouts (id, receipt) VALUES (?, ?)', [ctx.invocation.id, receipt]);
  return receipt;
}
```

- **A pending call** that opted out is still cancelled along with other pending calls, and settles with its callee's
  outcome: a `TerminalError` of code 409 (not `CancelledError`) if the callee ended cancelled, or the callee's return
  value if it handled cancellation and returned. **A pending signal read** that opted out keeps waiting for its signal.
- **The other waits:** cancellation still aborts `cancelSignal` and rejects every pending wait that did not opt out. If
  no non-opted-out wait was pending, the next `ctx.rpc` or signal read that does not opt out rejects before issuing
  anything.
- **Made after the cancellation:** a call that opts out after cancellation (in the same attempt or a
  later attempt) issues normally and is not cancelled, leaving the one-time rejection for the next wait that does not
  opt out.
- **When to use it:** opt out for compensating calls that must run after cancellation, or when the
  caller must await the callee's actual outcome. Sends do not take `cancelSignal` because cancellation never fails them.

## A cancellation of a suspended invocation

- On any retry or resumption of a cancelled invocation, `cancelSignal` starts already aborted with `CancelledError` and
  the first `ctx.rpc` or signal read rejects before issuing; `ctx.db` still succeeds.
- Cancelling a suspended invocation wakes it into a new attempt; known limit: the call it was suspended on is not
  cancelled. If an attempt already knew of the cancellation before suspending, the invocation stays suspended until a
  wait answers.
- Cancellation during retry backoff takes effect when the next retry is due (Restate's behaviour). Admin kill is not a
  cancellation: it terminates the invocation immediately.

## `ctx.cancel`

`ctx.cancel(id)` cancels an invocation immediately and returns nothing in both handlers and views. A malformed id
throws a `TerminalError` (400) and sends nothing.

## Exactly

- [S-12](../semantics.md#keep-alive), [S-14](../semantics.md#keep-alive), [S-15](../semantics.md#the-signals),
  [S-16](../semantics.md#cancellation)–[S-24](../semantics.md#cancellation),
  [S-36](../semantics.md#how-an-attempt-ends), [S-44](../semantics.md#cancellation).
- [A-6](../semantics.md#restate)–[A-8](../semantics.md#restate), [A-13](../semantics.md#restate),
  [Known limits](../semantics.md#7-known-limits-and-open-decisions) (S-24, S-18, S-14, A-13).
