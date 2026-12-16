---
name: restate-actors
description: How to write Restate actors with @restatedev/actors (restate.actor, handlers and views, the per-key SQL database ctx.db, calls, sends, retries, long work, cancellation). Use it before writing or changing any handler, view, schema or call of an actor in this project.
---

# Restate actors

## The model

- `restate.actor({ name, schema, handlers, views })` defines an actor. Every key (`alice`, `bob`) has its own SQL
  database, `ctx.db`: the key's only state.
- A key's handlers run one at a time and may write. Views run beside them, only read, and see the database as
  committed when the view started.
- Nothing is journaled or replayed. After a crash or an error that is not a `TerminalError`, the handler runs again
  from its first line, with a new context, against what the database committed.
- `import * as restate from '@restatedev/actors'`: the Restate TypeScript SDK plus `actor`, in place of
  `@restatedev/restate-sdk`.

## What an actor does not have

| Journaled SDK                 | In an actor                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `ctx.get`, `ctx.set`          | tables in `ctx.db`                                                                                            |
| `ctx.run` for a side effect   | a row written under a stable id, or a call with an idempotency key; slow work in `ctx.working`                |
| `ctx.sleep`, a timer          | a delayed send to yourself: `tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire();`                  |
| an awakeable                  | a signal: `ctx.invocation.signal(name).readAt(i)`, sent by `ctx.invocationOf(id).signal(name).resolve(value)` |
| journaled work, durable steps | a `restate.service`, `restate.object` or `restate.workflow`, called with `ctx.rpc`                            |

`ctx.invocation.storage` keeps JSON values across one invocation's attempts and ends with it: it is not the key's state.

## Rules

1. **Every handler is safe to run again from its first line.** A crash between two commits keeps the first: write
   under a stable id (`INSERT OR IGNORE`, or check for the row first). Keep nothing in memory between calls: module
   variables are lost on a crash and differ per process.
2. **Stable ids come from `ctx.invocation.id`, the key, or the input.** An id made in the handler (random, or from the
   clock) is new on the retry.
3. **Give a call that changes something, or may wait long, an idempotency key** (`${ctx.invocation.id}:<purpose>`):
   every attempt makes the call again, the one that resumes after a suspension too. One keyed client is one
   invocation per handler: make a client per call.
4. **Writes that belong together go in one `ctx.db.transaction`; a message that must follow them is its `tx.send`.**
   A `ctx.send` in the body is made at once and stays if the body rolls back. In the body use `tx`, not `ctx.db`
   (refused), and no `ctx.rpc` or model request (it holds the database and is not rolled back).
5. **Slow work of your own goes in `ctx.working`, given `ctx.invocation.cancelSignal`.** Restate shuts down an
   attempt it hears nothing from for its inactivity timeout (a minute by default). Await `ctx.rpc` outside
   `ctx.working`, so the invocation can suspend instead of holding the process.
6. **Throw `restate.TerminalError` for a failure a retry cannot fix.** Other errors are retried; SQL errors are
   already terminal. Neither undoes a commit.
7. **Append schema steps; never edit or remove one that may have run.** Keys that ran it do not run it again.
8. **Never `ctx.rpc` a handler of your own key, nor let two keys call each other:** the call waits behind the running
   handler. Send instead.
9. **Reads that must not wait for a running handler are views.** A view's context has `key`, `invocation`, a
   read-only `db`, `rpc` and `cancel`, nothing else.
10. **A handler that takes an input declares it with a zod schema**, `input: restate.serde.schema(Schema)`: it types
    the parameter (leave it unannotated), and an input it refuses is a 400 before the handler runs, not a retry.

## The API by task

An actor with a handler and a view, served on port 9080 (or `PORT`):

```ts
import * as restate from '@restatedev/actors';
import { z } from 'zod';

const Note = z.string().min(1);

const notes = restate.actor({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: {
      input: restate.serde.schema(Note),
      handler: async (ctx, text) => {
        await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
      },
    },
  },
  views: {
    list: async (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid'),
  },
});

await restate.serve(notes);
```

Schema steps run once per key, in order; to change the tables, append one (from `src/04_schema.ts`). A step can also
be `async (tx) => { … }`, to move data.

```ts
schema: [
  'CREATE TABLE entries (amount INTEGER NOT NULL)', // from lesson 02
  'ALTER TABLE entries ADD COLUMN note TEXT', // new: runs once on each wallet's database
],
```

Reads: `query` returns rows as objects, `get` the first row or `undefined`, `values` rows as arrays. Outside a
transaction, each `execute` is a commit of its own. Bind values with `?`, never in the SQL text.

A transaction, and a send made only if it commits (from `src/08_sends.ts`):

```ts
return ctx.db.transaction(async (tx) => {
  // The transfer's id, the same on every attempt (06). Bob's wallet records it too.
  const id = ctx.invocation.id;
  // A retry finds the transfer already committed, with its send: it does nothing more.
  const done = await tx.get('SELECT 1 FROM entries WHERE id = ?', [id]);
  if (done === undefined) {
    await tx.execute('INSERT INTO entries (id, amount, note) VALUES (?, ?, ?)', [id, -amount, `to ${to}`]);
    if ((await balanceOf(tx)) < 0) throw new restate.TerminalError('Not enough money');
    tx.send(wallet, to).deposit({ id, amount, note: `from ${ctx.key}` }); // delivered once this commits
  }
  return balanceOf(tx);
});
```

A call to an actor by its definition and key, keyed so that a retry gets the first call's result (from
`src/07_calls.ts`):

```ts
const options = { idempotencyKey: `${ctx.invocation.id}:claim` };
const owner = await ctx.rpc(handle, name, options).claim(ctx.key);
```

A send on its own, made at once; keyed, so that Restate drops the repeat a retry makes:

```ts
ctx.send(stock, order.sku, { idempotencyKey: `${ctx.invocation.id}:release` }).release(ctx.key);
```

Slow work of your own in `ctx.working`, then a call awaited outside it, so the invocation can suspend:

```ts
// Work of its own: kept alive in ctx.working, stopped by cancelSignal.
const draft = await ctx.working(() => slowSummary(prompt, ctx.invocation.cancelSignal));
// Awaited outside ctx.working: Restate may suspend the invocation while shop.place runs.
const options = { idempotencyKey: `${ctx.invocation.id}:place` };
return ctx.rpc(shop, options).place(draft);
```

A cancellation aborts `ctx.invocation.cancelSignal` and rejects the pending `ctx.rpc` calls and signal reads with
`restate.CancelledError` (if none is pending, the next one). It never fails `ctx.db`. A compensating call opts out:

```ts
try {
  return await ctx.rpc(flights, { idempotencyKey: `${ctx.invocation.id}:book` }).book(trip);
} catch (error) {
  if (!(error instanceof restate.CancelledError)) throw error;
  // ctx.db still works after a cancellation.
  await ctx.db.execute('INSERT OR IGNORE INTO cancelled (id) VALUES (?)', [ctx.invocation.id]);
  // Opted out: no cancellation rejects or refuses this call.
  const options = { idempotencyKey: `${ctx.invocation.id}:release`, cancelSignal: false };
  await ctx.rpc(flights, options).release(trip);
  throw error;
}
```

After a cancellation, a handler that throws ends the invocation with `CancelledError`, and one that returns answers.
A view stops a handler of its own key with `ctx.cancel(invocationId)` (a Stop button).

`ctx.invocation` has `id` (the same on every attempt), `attempt` (1, 2, …), `target`, `headers`, `body`,
`idempotencyKey`, `cancelSignal`, `abortSignal` (aborts when the attempt ends); a handler's also `storage` and `signal`:

```ts
const { id, attempt } = ctx.invocation;
if (attempt > 1) console.log(`attempt ${attempt} of ${id}: the database holds what earlier attempts committed`);
```

## Run it

Node 24 or later, and Docker. From the project's directory:

```sh
node src/my_actor.ts      # serves on port 9080: stop any lesson that serves there first
# Restate: in another terminal, the `docker run` command of README.md ("Before you start")
npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'      # /<actor>/<key>/<handler>
curl localhost:8080/notes/alice/list
curl localhost:8080/notes/alice/add/send --json '"Later"'    # answers at once with the invocation's id
```

Register again after adding a handler. Restate's UI, <http://localhost:9070>, shows each invocation with its attempts,
calls, sends and commits; cancel a stuck invocation there.

## Before you say "done"

- Read each handler as if the process died after any `await`: the next attempt finds each commit and skips it, and
  makes each call again under the same idempotency key.
- Every id and idempotency key comes from `ctx.invocation.id`, the key, or the input; no module variable holds state.
- Slow work of your own is in `ctx.working`; no `ctx.rpc` is in a transaction body; schema steps were only appended.
- You ran it: registered it, called it with curl, and showed the output.

## Read more

Open the page your question is about before guessing: [all pages](https://github.com/restatedev/actors/blob/main/docs/README.md),
[the mental model](https://github.com/restatedev/actors/blob/main/docs/start/mental-model.md), [the database](https://github.com/restatedev/actors/blob/main/docs/actors/database.md),
[views](https://github.com/restatedev/actors/blob/main/docs/actors/views.md), [retries](https://github.com/restatedev/actors/blob/main/docs/actors/retries.md),
[calls and sends](https://github.com/restatedev/actors/blob/main/docs/actors/calls-and-sends.md), [long work](https://github.com/restatedev/actors/blob/main/docs/actors/long-work.md),
[cancellation](https://github.com/restatedev/actors/blob/main/docs/actors/cancellation.md), [invocation storage and signals](https://github.com/restatedev/actors/blob/main/docs/actors/signals.md),
[testing](https://github.com/restatedev/actors/blob/main/docs/applications/testing.md), [the API map](https://github.com/restatedev/actors/blob/main/docs/reference/api.md).
