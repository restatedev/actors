# The database

`ctx.db` is the SQLite-compatible database of one actor key, stored in Restate with the actor's state. Handlers read and
write it, transactions group statements into a single commit, and views read a snapshot.

## Example

Define an inventory per key with `schema` steps that create and migrate its tables:

<!-- from: packages/examples/docs/database.ts#schema -->

```ts
const schema: restate.Step[] = [
  'CREATE TABLE items (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)',
  'CREATE TABLE moves (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL)',
  // Added later: runs once on each key's database, the next time it opens.
  'ALTER TABLE items ADD COLUMN name TEXT',
  // A step can be a function of the transaction, to move data.
  async (tx) => {
    await tx.execute('UPDATE items SET name = sku WHERE name IS NULL');
  },
];
```

Write in a handler with `execute`; outside a transaction, each statement commits on its own:

<!-- from: packages/examples/docs/database.ts#execute -->

```ts
async function rename(ctx: restate.ActorContext, { sku, name }: { sku: string; name: string }) {
  // One statement outside a transaction is a commit of its own.
  await ctx.db.execute('UPDATE items SET name = ? WHERE sku = ?', [name, sku]);
}
```

Group statements in a transaction so they commit together when the body resolves and roll back when it rejects:

<!-- from: packages/examples/docs/database.ts#transaction -->

```ts
async function move(ctx: restate.ActorContext, { id, sku, qty }: Move) {
  return ctx.db.transaction(async (tx) => {
    if (await tx.get('SELECT 1 FROM moves WHERE id = ?', [id])) return 'already done';
    await tx.execute('INSERT INTO moves (id, sku, qty) VALUES (?, ?, ?)', [id, sku, qty]);
    await tx.execute('INSERT OR IGNORE INTO items (sku, qty) VALUES (?, 0)', [sku]);
    await tx.execute('UPDATE items SET qty = qty + ? WHERE sku = ?', [qty, sku]);
    const item = await tx.get<{ qty: number }>('SELECT qty FROM items WHERE sku = ?', [sku]);
    // Throwing rolls back the three writes above.
    if ((item?.qty ?? 0) < 0) throw new restate.TerminalError(`not enough ${sku}`);
    return 'moved';
  });
}
```

Read in handlers and views with `query`, `get`, and `values`:

<!-- from: packages/examples/docs/database.ts#queries -->

```ts
async function report(ctx: restate.ViewContext) {
  // Rows as objects, by column name. `T` describes a row; nothing checks it.
  const items = await ctx.db.query<{ sku: string; qty: number }>('SELECT sku, qty FROM items ORDER BY sku');
  // The first row, or undefined. An expression needs AS to name its column.
  const total = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(qty), 0) AS total FROM items');
  // Rows as arrays, in column order.
  const moves = await ctx.db.values('SELECT id, qty FROM moves');
  return { items, total: total?.total ?? 0, moves: moves.length };
}
```

Bind the schema, handlers, and view on the actor:

<!-- from: packages/examples/docs/database.ts#actor -->

```ts
const inventory = restate.actor({
  name: 'inventory',
  schema,
  handlers: { move, rename },
  views: { report },
});
```

| Call                     | In                         | Returns                                             |
| ------------------------ | -------------------------- | --------------------------------------------------- |
| `query<T>(sql, params?)` | handler, view, transaction | the rows, as objects by column name                 |
| `get<T>(sql, params?)`   | handler, view, transaction | the first row, or `undefined`                       |
| `values(sql, params?)`   | handler, view, transaction | the rows, as arrays in column order                 |
| `execute(sql, params?)`  | handler, transaction       | nothing; outside a transaction, a commit of its own |
| `transaction(body)`      | handler                    | what `body(tx)` returns, once its statements commit |

Bind values with `?` parameters rather than interpolating them into SQL text.

## What is durable when

- A commit is durable once its promise resolves: `execute` outside a transaction, or `transaction()` for its body. Every
  later attempt and invocation finds it.
- Each commit waits one round trip for Restate to acknowledge the write. A transaction batches its writes into one
  commit.
- In Restate's UI, each commit appears as a `commit` action on the attempt. When an attempt applies schema steps (on a
  key's first invocation, or after a step is added), opening the database adds one commit outside any span. Statements
  and transactions commit under the active `ctx.span`, if any.
- A crash between two commits keeps the first. Put statements that must succeed or fail together in one transaction.
- Throwing an error does not undo an earlier commit, whether Restate retries the error or not. The next attempt runs the
  handler from its first line against the committed database ([retries](retries.md)).
- Durability of an acknowledged write rests on Restate (assumptions A-10 and A-42 below).

## Order and transactions

- `ctx.db` runs calls one at a time in call order, including calls awaited together with `Promise.all`.
- A transaction holds `ctx.db` until it settles. Inside the body, call `tx` instead: calling `ctx.db` inside a
  transaction body fails with an SQL error, and `tx` becomes invalid once the body settles.
- Calls on `tx` inside the body run in call order before the commit, including calls the body does not await.
- Known limit: if work started before the transaction calls `ctx.db` while the transaction body awaits that work, the
  call is not refused and the two wait on each other forever. Await earlier database calls before starting a
  transaction.
- Keep transaction bodies short. Calling another service or a model inside a transaction holds `ctx.db` while waiting,
  and the external effect remains if the transaction rolls back; make the call before the transaction and record its
  result inside.

## Errors

- An SQL error (invalid SQL, an unbindable parameter, or a call `ctx.db` refuses) rejects with a `TerminalError`.
  Restate does not retry it, since a retry would fail the same way. Its `cause` is the SQL error.
- A rejected statement undoes only itself. A transaction body that catches the error can continue; one that rethrows
  rolls back.
- Running `COMMIT` inside a transaction body fails with an SQL error and closes `ctx.db`. Leaving a manual transaction
  open (`execute('BEGIN')` without an end) fails the handler with an SQL error when it returns.
- Known limit: the package does not export the SQL error class. Check `cause.name === 'SqlError'` to identify it.
- Returning two columns with the same name in one `query` or `get` row fails with an SQL error; alias one column with
  `AS`, or use `values`.
- A storage error rejects unchanged, and Restate retries the attempt.
- Once the attempt ends (on suspension or shutdown), any database call rejects with the attempt-end error and reaches
  nothing ([long work](long-work.md#what-suspends)).

## Values

| SQL     | JavaScript                                                       |
| ------- | ---------------------------------------------------------------- |
| NULL    | `null` (`undefined` as a parameter)                              |
| INTEGER | `number`, or `bigint` beyond 2^53; a boolean parameter is 0 or 1 |
| REAL    | `number` (a non-integral parameter)                              |
| TEXT    | `string`                                                         |
| BLOB    | `Buffer` (any `Uint8Array` as a parameter)                       |

A handler's result is serialized as JSON by default. Because JSON does not support `bigint` and serializes a `Buffer` as
an object of bytes, convert both before returning them.

## The schema

- `schema` lists the steps that build each key's database, in order. Each step is an SQL statement or an async function
  receiving the transaction.
- When an exclusive attempt opens a key's database, it runs any unapplied steps in one transaction and records the new
  step count in the same commit.
- To change tables, append a new step. Never edit or remove a step that may have run: keys that applied it will not
  run it again.
- A view applies missing steps only in its own session and stores nothing, so an unwritten key reads as empty
  tables.
- `@restatedev/agents` stores pi's tables in `ctx.db` under `restate_pi_…` and LangGraph's checkpoints under
  `langgraph_…`. Choose different names for your own tables.

## A database beside `ctx.db`

`database(ctx.db, name)`, from `@restatedev/actors/internal`, opens a separate database on the same key so a library can
keep its tables apart from yours (`@restatedev/agents` stores OpenCode's tables in a database named `opencode`).

- It lives in the same key's state and, as for `ctx.db`, has one writer at a time: the key's handler.
- Its name must match `^[\w.-]{1,64}$`. It opens on first call, applies no `schema`, and provides no `send` on its
  transactions.

## Exactly

- [S-2](../semantics.md#attempts): an attempt finds the database as committed.
- [S-7](../semantics.md#attempts): an exclusive attempt opens the database at start; a view opens it on first call.
- [S-5](../semantics.md#attempts): a view's database is read-only, and its schema steps are never stored.
- [S-34](../semantics.md#how-an-attempt-ends): SQL errors become `TerminalError`s, storage errors are retried, and
  `SqlError` is not exported (a known limit).
- [S-35](../semantics.md#how-an-attempt-ends): the database is saved after the function settles; a failed save fails a
  handler that returned.
- [S-37](../semantics.md#how-an-attempt-ends): calls run one at a time; the pre-transaction deadlock is a known limit.
- [A-10](../semantics.md#restate), [A-11](../semantics.md#restate): Restate acknowledges a write only after prior writes
  are stored, in order.
- [A-42](../semantics.md#further-framework-and-storage-assumptions): state returned by a read is durable.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): rows S-34 and S-37.
