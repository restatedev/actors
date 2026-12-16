# Views

A view is a read-only entry on an actor that runs concurrently beside handlers instead of waiting in the key's queue. It
reads a snapshot of the key's database while a handler writes to it.

## Example

`load` writes rows one by one; `progress` answers immediately while `load` runs:

<!-- from: packages/examples/docs/views.ts#load -->

```ts
async function load(ctx: restate.ActorContext, lines: string[]) {
  for (const [n, text] of lines.entries()) {
    // Each statement commits on its own, so a view that starts later sees the lines so far.
    await ctx.db.execute('INSERT OR IGNORE INTO lines (n, text) VALUES (?, ?)', [n, text]);
  }
  return lines.length;
}
```

<!-- from: packages/examples/docs/views.ts#progress -->

```ts
async function progress(ctx: restate.ViewContext) {
  // The database as committed when this view's invocation started.
  const row = await ctx.db.get<{ done: number }>('SELECT count(*) AS done FROM lines');
  return row?.done ?? 0;
}
```

<!-- from: packages/examples/docs/views.ts#actor -->

```ts
const imports = restate.actor({
  name: 'imports',
  schema: ['CREATE TABLE lines (n INTEGER PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: { load },
  views: { progress },
});
```

Call `load` and query `progress` beside it:

```sh
curl localhost:8080/imports/a/load --json '["one", "two", "three"]'
curl localhost:8080/imports/a/progress
```

## What a view sees

```mermaid
sequenceDiagram
    participant H as handler load (exclusive)
    participant DB as the key's database
    participant V as view progress (shared)
    H->>DB: commit line 0
    H->>DB: commit line 1
    V->>DB: starts: its snapshot is the head as of now
    H->>DB: commit line 2
    V->>DB: SELECT count(*)
    DB-->>V: 2: line 2 is not in the snapshot
```

- A handler is registered with Restate as an exclusive handler and a view as a shared handler. One handler runs per
  key at a time, while views run beside it.
- A view reads one snapshot: the database as committed when the view's invocation started. Every read in that invocation
  sees the same snapshot, regardless of what handlers commit meanwhile. Call the view again to see newer commits;
  polling in a loop inside one view returns the same rows each time.
- Storage keeps the last two checkpoints. If a view is still reading after handlers made further checkpoints since its
  snapshot, the view fails with "is gone", a retryable storage error that Restate retries against a newer snapshot. Keep
  views short.
- A view opens the database on its first call; a view that only calls `ctx.cancel` never opens it.
- An unwritten key reads as empty tables: the view applies the schema in its own session and stores nothing.

## What a view can do

- A view's context provides `ctx.key`, `ctx.invocation` (`id`, `target`, `attempt`, `headers`, `attemptHeaders`, `body`,
  `idempotencyKey`, `scope`, `limitKey`, `abortSignal`, `cancelSignal` — without `storage` or `signal`), `ctx.db` with
  `query`, `get`, and `values`, `ctx.rpc`, and `ctx.cancel`. It has no `send`, `working`, `span`, `invocationOf`,
  `execute`, or `transaction`.
- The view's database is read-only: running a write statement through `query` fails with an SQL error, which rejects
  with a `TerminalError`.
- `ctx.cancel` lets a view stop a running handler on its own key ([cancellation](cancellation.md#example)).
- An entry name belongs to either a handler or a view, never both.

## Exactly

- [S-4](../semantics.md#attempts): handlers are exclusive; views are shared.
- [S-5](../semantics.md#attempts): a view's context and read-only database.
- [S-6](../semantics.md#attempts): one snapshot as of the invocation's start, and the "is gone" error.
- [S-7](../semantics.md#attempts): a view opens the database on its first call.
- [A-1](../semantics.md#restate), [A-12](../semantics.md#restate): one exclusive invocation per key, and the database
  head sent at invocation start.
