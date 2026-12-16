# Retries

An actor's handler is not replayed from a journal: when an attempt fails, Restate runs the handler again from its first
line against the committed database. Record a stable id with each write and pass an idempotency key to each call so
every retry produces the same result.

## Example

Record an id that stays constant across attempts alongside the write, and let the database ignore a duplicate row:

<!-- from: packages/examples/docs/retries.ts#award -->

```ts
async function award(ctx: restate.ActorContext, points: number) {
  // The same on every attempt of this invocation, and different in the next invocation.
  const id = ctx.invocation.id;
  await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [id, points]);
  const row = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(points), 0) AS total FROM awards');
  return row?.total ?? 0;
}
```

`ctx.invocation.id` identifies the current invocation. Recording an id from the input (such as an order id or transfer
id) works the same way and also deduplicates requests that a caller sends twice:

| Record the write under | It counts once across                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `ctx.invocation.id`    | the attempts of one invocation: crashes, shutdowns, suspensions                                    |
| an id from the input   | those, and the invocations a caller sends with the same id, beyond Restate's idempotency retention |

When a row already exists under an input id, compare its stored columns with the incoming request and reject requests
that reuse an id for different arguments, rather than answering them with the first one's result.

Every attempt that reaches a call makes it again. Pass an idempotency key built from a stable id so a retry attaches to
the first attempt's call and gets its result:

<!-- from: packages/examples/docs/retries.ts#redeem -->

```ts
async function redeem(ctx: restate.ActorContext, reward: string) {
  // A retry makes the call again. With this key, it reaches the first attempt's call and gets its result.
  const code = await ctx.rpc(rewards, { idempotencyKey: `${ctx.invocation.id}:issue` }).issue(reward);
  await ctx.db.execute('INSERT OR IGNORE INTO redeemed (id, code) VALUES (?, ?)', [ctx.invocation.id, code]);
  return code;
}
```

## An attempt and its retry

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    participant DB as the key's database
    R->>A1: start invocation inv_1
    A1->>DB: INSERT OR IGNORE (inv_1, 10)
    DB-->>A1: committed
    Note over A1: the process dies before it answers
    R->>A2: retry inv_1: a new context, the same invocation id
    A2->>DB: INSERT OR IGNORE (inv_1, 10)
    DB-->>A2: the row is there: ignored
    A2->>DB: SELECT sum(points)
    A2-->>R: the total, counting 10 once
```

- Each attempt runs the function from its first line with a fresh context. No in-memory JavaScript state carries over
  from an earlier attempt.
- An attempt sees what earlier attempts committed to the database. It does not receive the results of
  earlier calls automatically: it issues those calls again.

## What starts another attempt

- **A crash:** the process dies, or its connection to Restate drops.
- **A non-terminal error:** any error that is not a `TerminalError`. Restate retries after the error's `retryAfter`
  (milliseconds or a `Duration`), or according to Restate's retry policy, which can pause the invocation.
- **A shutdown:** Restate closes an attempt that stays silent for its inactivity timeout (one minute by default). The
  next attempt starts when a waited-on call answers, or immediately if none is pending ([long work](long-work.md)).

A `TerminalError` ends the invocation with that error and starts no further attempt. The handler option
`asTerminalError` maps chosen errors to terminal errors. Neither terminal nor retryable errors undo what the handler
committed.

## Each operation on a new attempt

| Operation     | What a new attempt that reaches it again does                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.db`      | Runs again, against the database as committed.                                                                                                                                         |
| `ctx.rpc`     | Makes a new call. With an idempotency key, reaches the invocation the earlier call started, and gets its result.                                                                       |
| `ctx.send`    | Sends again. With an idempotency key, Restate drops the repeat.                                                                                                                        |
| `tx.send`     | A committed transaction's sends are not made again. A retry that runs the transaction again records new sends: check for the work first ([on a retry](calls-and-sends.md#on-a-retry)). |
| `ctx.working` | Runs its work again.                                                                                                                                                                   |

Restate retains an idempotency key for the target's idempotency retention period (one day by default). A retry after
that period starts a new call.

## A handler of several steps

This handler from [`basic/orders.ts`](../../packages/examples/basic/orders.ts) records an order, reserves stock, charges
a card, books a courier, and confirms the order, with every step safe to run again:

<!-- from: packages/examples/basic/orders.ts#place -->

```ts
async function place(ctx: restate.ActorContext, { sku, qty }: Order) {
  // The same on every attempt of this invocation: the order's id.
  const id = ctx.invocation.id;
  await ctx.span('record', () =>
    ctx.db.execute("INSERT OR IGNORE INTO orders (id, sku, qty, status) VALUES (?, ?, ?, 'placed')", [id, sku, qty]),
  );
  // A retry makes the call again; with this key, it gets the first call's result.
  const reserved = await ctx.span('reserve', () =>
    ctx.rpc(stock, sku, { idempotencyKey: `${id}:reserve` }).reserve({ order: id, qty }),
  );
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  // Kept alive while the provider answers, however long that takes.
  const charge = await ctx.span('charge', () => ctx.working(() => chargeCard(ctx.key, id)));
  const pickup = await ctx.span('courier', () => ctx.rpc(courier, { idempotencyKey: `${id}:courier` }).book(id));
  await ctx.span('confirm', () =>
    ctx.db.transaction(async (tx) => {
      // A retry finds the order paid, with its send: it sends nothing more.
      const order = await tx.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', [id]);
      if (order?.status !== 'placed') return;
      await tx.execute("UPDATE orders SET status = 'paid', charge = ?, pickup = ? WHERE id = ?", [charge, pickup, id]);
      // Made once this transaction commits.
      tx.send(orders, ctx.key, { delay: { seconds: 30 } }).ship(id);
    }),
  );
  return 'paid';
}
```

- **Crash before the first commit:** the next attempt inserts the order.
- **Crash after the first commit:** `INSERT OR IGNORE` skips the existing row, and the keyed calls attach to the first
  attempt's invocations and return their results.
- **Crash during or after the charge:** `chargeCard` runs again; it stands in for a payment provider that
  deduplicates charges by order id.
- **Crash after the confirming transaction:** the next attempt finds the order paid and returns without sending more.

Each `ctx.span` renders as a bar in Restate's UI with the calls and commits made inside it nested underneath.

## Exactly

- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): an attempt starts from the first line and finds the
  committed database and no prior call results.
- [S-3](../semantics.md#attempts): `ctx.invocation.id` stays constant across every attempt of the invocation.
- [S-11](../semantics.md#keep-alive): a shutdown with no pending Restate wait starts the next attempt immediately.
- [S-28](../semantics.md#suspension), [S-29](../semantics.md#calls-and-sends-across-attempts),
  [S-30](../semantics.md#calls-and-sends-across-attempts), [S-31](../semantics.md#calls-and-sends-across-attempts):
  calls and sends across attempts.
- [S-33](../semantics.md#how-an-attempt-ends): how the function's outcome ends the attempt; `retryAfter` and
  `asTerminalError`.
- [S-39](../semantics.md#spans): spans and what nests under them.
- [A-2](../semantics.md#restate), [A-3](../semantics.md#restate), [A-9](../semantics.md#restate): the invocation id,
  Restate's retries, and idempotency keys.
