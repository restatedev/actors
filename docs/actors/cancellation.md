# Cancellation

Restate cancels an invocation through its admin API, or when a handler or view calls `ctx.cancel(invocationId)`.

## Example

Cancellation aborts `ctx.invocation.cancelSignal` and rejects pending `ctx.rpc` results with `CancelledError`. It never
fails `ctx.db`, so compensation writes work directly:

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

A view runs beside handlers, so it can cancel a handler of the same key (a Stop button):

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

Long work watches `ctx.invocation.cancelSignal`; returning after a cancellation answers with the value:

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

- **Signals:** `cancelSignal` aborts once — with `CancelledError` on cancellation, or with what ended the attempt if
  that comes first. Cancellation alone does not abort `abortSignal` (the attempt keeps running). When an attempt ends,
  `cancelSignal` fires before `abortSignal`, so the handler's calls see the end first.
- **`ctx.db` never fails on cancellation:** no statement or transaction is refused or rejected because of cancellation
  (SQL errors and calls after the attempt's end still fail).
- **Waits on Restate:** every pending `ctx.rpc` result and signal read of this attempt rejects with `CancelledError`,
  and those pending calls are cancelled. If none is pending, the next `ctx.rpc` or signal read rejects before issuing
  anything. Later calls work, so the handler can compensate. A wait can [opt out](#a-wait-that-opts-out).
- **Sends and storage:** cancellation never fails `ctx.send`, `ctx.cancel`, `tx.send`, `ctx.invocation.storage`, or
  signal sends ([signals](signals.md#sending)). A transaction awaiting a rejected `ctx.rpc` rolls back unless it catches
  it.
- **How the invocation ends:** once cancellation arrived at the attempt, a function that rejects ends the invocation
  with `CancelledError` (409) without retry, whatever it threw; one that returns answers. (The database save that
  follows can still fail the attempt.)
- **Views:** run on the same path, so the same rules hold.
- **No `explicitCancellation`:** it is refused when an actor is defined or bound.

## A wait that opts out

A call (`ctx.rpc(target, { cancelSignal: false })`, or the option in a literal target) or a signal read
(`readAt(i, { cancelSignal: false })`) that opts out is not rejected by a cancellation:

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

- **A pending call** that opted out is still cancelled with the others, and settles with whatever its callee ends with:
  its terminal error once it ended cancelled (a `TerminalError` of code 409, not a `CancelledError`), or its value if
  it handled its cancellation and returned. **A pending signal read** that opted out keeps waiting for its signal.
- **The other waits:** the cancellation still aborts `cancelSignal` and rejects every pending wait that did not opt out.
  If it rejected none, the next `ctx.rpc` or signal read that does not opt out rejects before issuing anything.
- **Made after the cancellation** (on this attempt or a later one of the invocation), a call that opts out is made and
  not cancelled, and leaves that rejection to the next wait that does not opt out.
- **Its use:** a compensating call, which a cancelled invocation must still make; or a caller that needs to know how
  its callee ended. Sends take no `cancelSignal`: a cancellation never fails them.

## A cancellation of a suspended invocation

- On any retry or resumption of a cancelled invocation, `cancelSignal` starts aborted with `CancelledError` and the
  first `ctx.rpc` or signal read rejects before issuing; `ctx.db` still succeeds.
- Cancelling a suspended invocation wakes it into that next attempt; known limit: the call it was suspended on is not
  cancelled. An invocation suspended by an attempt that already knew of a cancellation stays suspended until a wait
  answers.
- A cancellation during retry backoff takes effect when the retry is due (Restate's behaviour). Admin kill is not a
  cancellation: it ends the invocation at once.

## `ctx.cancel`

`ctx.cancel(id)` cancels an invocation immediately and returns nothing (handlers and views). A malformed id throws a
`TerminalError` (400) and sends nothing.

## Exactly

- [S-12](../semantics.md#keep-alive), [S-14](../semantics.md#keep-alive), [S-15](../semantics.md#the-signals),
  [S-16](../semantics.md#cancellation)–[S-24](../semantics.md#cancellation),
  [S-36](../semantics.md#how-an-attempt-ends), [S-44](../semantics.md#cancellation).
- [A-6](../semantics.md#restate)–[A-8](../semantics.md#restate), [A-13](../semantics.md#restate),
  [Known limits](../semantics.md#7-known-limits-and-open-decisions) (S-24, S-18, S-14, A-13).
