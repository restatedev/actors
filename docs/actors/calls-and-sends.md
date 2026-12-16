# Calls and sends

A handler reaches other services, virtual objects, workflows, and actors through `ctx.rpc` (a call that awaits the
answer), `ctx.send` (an immediate one-way message), and `tx.send` (a one-way message that commits with a transaction).
Pass an idempotency key so a retry reaches the same target invocation.

## Example

Each key holds one order. `place` reserves stock with a keyed `ctx.rpc` call and schedules expiry with `tx.send` inside
the transaction that records the order:

<!-- from: packages/examples/docs/calls-and-sends.ts#place -->

```ts
async function place(ctx: restate.ActorContext, { sku, qty }: Order) {
  // A typed client. An actor takes its key; the options apply to every call the client makes.
  const options = { idempotencyKey: `${ctx.invocation.id}:reserve` };
  const reserved = await ctx.rpc(stock, sku, options).reserve({ order: ctx.key, qty });
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  await ctx.db.transaction(async (tx) => {
    // A retry finds the order committed, with its send: it sends nothing more.
    if (await tx.get('SELECT 1 FROM orders WHERE id = ?', [ctx.invocation.id])) return;
    await tx.execute('INSERT INTO orders (id, sku, qty) VALUES (?, ?, ?)', [ctx.invocation.id, sku, qty]);
    // Made once this transaction commits, and never if it rolls back.
    tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire();
  });
  return 'placed';
}
```

When the order expires, the handler releases the stock with `ctx.send`, logs to an untyped target, and deletes the row:

<!-- from: packages/examples/docs/calls-and-sends.ts#expire -->

```ts
async function expire(ctx: restate.ActorContext) {
  const order = await ctx.db.get<{ sku: string }>('SELECT sku FROM orders');
  if (order === undefined) return;
  // A one-way message, made at once. With its key, Restate drops the repeat a retry makes.
  ctx.send(stock, order.sku, { idempotencyKey: `${ctx.invocation.id}:release` }).release(ctx.key);
  // A target known only at run time: untyped, and JSON unless you pass serdes. Keyed too, for the same reason.
  ctx.send({
    service: 'audit',
    handler: 'record',
    input: `expired ${ctx.key}`,
    idempotencyKey: `${ctx.invocation.id}:audit`,
  });
  // Last: a retry after this finds no order and sends nothing; one before it sends again, under the same keys.
  await ctx.db.execute('DELETE FROM orders');
}
```

## Which one

|            | In                 | Returns    | Made                               | On a retry                                          |
| ---------- | ------------------ | ---------- | ---------------------------------- | --------------------------------------------------- |
| `ctx.rpc`  | a handler, a view  | the answer | at once                            | made again; with a key, gets the first's result     |
| `ctx.send` | a handler          | nothing    | at once, or after its `delay`      | made again; with a key, Restate drops the repeat    |
| `tx.send`  | a transaction body | nothing    | with the commit, never on rollback | made again only by a transaction that commits again |

```mermaid
sequenceDiagram
    participant H as place
    participant TX as transaction
    participant R as Restate
    H->>TX: INSERT the order
    H->>TX: tx.send(orders, key).expire(), kept until the commit
    alt the body resolves
        TX->>R: one atomic group: the pages, the head, the send
        R-->>H: applied: the row and the send, together
    else the body rejects
        TX->>TX: rolled back: no row, no send
    end
```

## On a retry

- **`ctx.rpc`** issues the call again on every attempt that reaches it; the package never invents an idempotency key.
  With an idempotency key, the call attaches to the invocation started by the first call (regardless of input) and
  returns its result.
- **Exception for a workflow's `run`:** `run` executes once per workflow key, and calling it again from a resumed
  attempt (even with the same idempotency key) fails with a `TerminalError` ("the workflow method was already invoked")
  instead of returning its result. To await a workflow's decision, call a shared handler on the workflow that awaits the
  durable promise; repeating that call with the same key returns the same answer
  ([a tool that waits for a person](../agents/tools.md#waiting-for-a-person)).
- **`ctx.send`** fires immediately on every attempt that reaches it. With an idempotency key, Restate drops duplicates.
- **`tx.send`** rides the transaction's commit: Restate applies the commit's changed rows and then its sends as one
  atomic group, or not at all. Sends from a committed transaction happen once per commit, sends from a rolled-back
  transaction never happen, and nothing is left pending after a crash.
- If a retry executes and commits the transaction again, its `tx.send` calls fire again. Check whether the transaction's
  work is already recorded before writing, as `place` does. `tx.send` forwards the idempotency key you pass and adds
  none of its own.
- A transaction that writes no rows sends its `tx.send` messages in an atomic group of sends alone, leaving no database
  record; every attempt that reaches it sends again, so give those sends an idempotency key.
- A delayed `tx.send` measures its delay from the transaction's commit.
- Once an attempt has ended, `ctx.send` is dropped and `ctx.rpc` rejects.
- Calling `ctx.send` inside a transaction body sends immediately, and the message remains sent even if the transaction
  rolls back. Use `tx.send` inside transactions.

## Idempotency keys

- Build each key from a stable id (`ctx.invocation.id` or an input id) and the purpose of the call, such as
  `${ctx.invocation.id}:reserve`.
- Restate scopes an idempotency key to the target handler and keeps it for the target's idempotency retention period
  (one day by default).
- One key identifies one call. Calling the same handler twice through a single keyed client deduplicates to one
  invocation; create a separate client per call.
- Use an idempotency key when the call's input is identical across attempts. If the input depends on values read during
  the attempt, include those values in the key or omit the key.
- Any call that may wait long enough to [suspend](long-work.md) requires an idempotency key, because the resuming
  attempt issues the call again.

## Options

- `ctx.rpc(service, options?)` and `ctx.rpc(actor, key, options?)` build a typed client. Calling an actor, virtual
  object, or workflow without a key, or a service with a key, throws a `TerminalError`.
- `ctx.rpc({ service, key, handler, input, inputSerde, outputSerde, idempotencyKey, headers })` calls a target known
  only at run time. `ctx.send` accepts the same shapes.
- Call options are `idempotencyKey`, `headers`, and `cancelSignal` (when `false`, cancelling the caller does not reject
  the call, which settles as its callee ends: [a wait that opts out](cancellation.md#a-wait-that-opts-out)). Send
  options are `idempotencyKey`, `headers`, and `delay` (milliseconds or a `Duration`).
- Passing an empty idempotency key to a call or send, or a negative delay to a send, throws a `TerminalError` with code
  400 before sending anything.
- A send returns nothing and exposes no invocation id. When you need a call's result, make a keyed `ctx.rpc` call before
  the transaction and record its outcome inside the transaction.
- `ctx.send` and `ctx.rpc` accept a `restate.remote` handle in place of a definition to reach a target another
  program serves ([the package README](../../packages/actors/README.md#defining-an-actor)).

## Exactly

- [S-28](../semantics.md#suspension): after a suspension, a call without an idempotency key starts a new invocation.
- [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.rpc` forwards the idempotency key unchanged and generates
  none.
- [S-30](../semantics.md#calls-and-sends-across-attempts): `ctx.send` fires immediately and is dropped after the attempt
  ends.
- [S-31](../semantics.md#calls-and-sends-across-attempts), [S-32](../semantics.md#calls-and-sends-across-attempts):
  a transaction's sends ride its commit.
- [S-13](../semantics.md#keep-alive): after the attempt ends, `ctx.rpc` rejects and `ctx.send` is dropped.
- [A-9](../semantics.md#restate), [A-11](../semantics.md#restate),
  [A-45](../semantics.md#further-framework-and-storage-assumptions): idempotency keys and retention (excluding a
  workflow's `run`), command ordering, and one invocation per keyed client and key.
