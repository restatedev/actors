# Invocation storage and signals

A handler's `ctx.invocation` exposes invocation metadata, lifetime signals, a key/value `storage` shared across attempts
of that invocation, and named `signal` queues. `ctx.invocationOf(invocationId)` sends a signal to another invocation.

## Example

`collect` reads votes sent to its invocation on the signal `vote`, storing the next unread index in
`ctx.invocation.storage` until `voters` have voted:

<!-- from: packages/examples/docs/signals.ts#collect -->

```ts
async function collect(ctx: restate.ActorContext, voters: number) {
  const votes = ctx.invocation.signal<Vote>('vote');
  // The index of the first vote not read yet, as an earlier attempt left it.
  let position = (await ctx.invocation.storage.get<number>('position')) ?? 0;
  for (;;) {
    const tally = await ctx.db.query<{ choice: string; votes: number }>(
      'SELECT choice, count(*) AS votes FROM votes WHERE invocation = ? GROUP BY choice ORDER BY choice',
      [ctx.invocation.id],
    );
    if (tally.reduce((counted, row) => counted + row.votes, 0) === voters) return tally;
    const { voter, choice } = await votes.readAt(position);
    // One vote per voter: a vote sent again, or read again by a later attempt, inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, voter, choice) VALUES (?, ?, ?)', [
      ctx.invocation.id,
      voter,
      choice,
    ]);
    ctx.invocation.storage.set('position', ++position);
  }
}
```

A voter sends its vote to the poll's invocation by id:

<!-- from: packages/examples/docs/signals.ts#cast -->

```ts
async function cast(ctx: restate.ActorContext, { invocationId, choice }: { invocationId: string; choice: string }) {
  // Resolves once Restate applied the send. A retry sends it again, which collect counts once.
  await ctx.invocationOf(invocationId).signal<Vote>('vote').resolve({ voter: ctx.key, choice });
}
```

<!-- from: packages/examples/docs/signals.ts#actor -->

```ts
export const poll = restate.actor({
  name: 'poll',
  schema: ['CREATE TABLE votes (invocation TEXT, voter TEXT, choice TEXT NOT NULL, PRIMARY KEY (invocation, voter))'],
  handlers: { collect },
});

export const voter = restate.actor({ name: 'voter', handlers: { cast } });
```

Start the poll, cast votes, and attach to the poll's invocation:

```sh
curl localhost:8080/poll/lunch/collect/send --json '3'  # answers with the invocation's id, inv_…
curl localhost:8080/voter/alice/cast --json '{"invocationId": "inv_…", "choice": "pizza"}'  # once per voter
curl localhost:8080/restate/invocation/inv_…/attach     # the count, once three have voted
```

Restate's admin API can also send a signal with the payload as the request body:
`curl localhost:9070/invocations/inv_…/signals/vote --json '{"voter": "dave", "choice": "sushi"}'`.

|            | The key's database (`ctx.db`)                       | Invocation storage (`ctx.invocation.storage`) |
| ---------- | --------------------------------------------------- | --------------------------------------------- |
| Belongs to | the key: every invocation of it, handlers and views | one invocation, and every attempt of it       |
| Ends       | never: it is the key's state                        | with the invocation                           |
| Holds      | tables, written in transactions                     | JSON values by name                           |

## What happens

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    Note over R: alice's vote arrives before the handler reads it
    A1->>R: read vote 0
    R-->>A1: alice: pizza, at once
    A1->>R: commit alice's row, then store position = 1
    A1->>R: read vote 1
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the read
    Note over R: bob's vote arrives and wakes the invocation
    R->>A2: attempt 2 runs collect from its first line
    A2->>R: get position: 1
    A2->>R: read vote 1
    R-->>A2: bob: sushi, at once
```

- `ctx.invocation.signal(name)` reads signals of that name received by the invocation: one zero-indexed queue per name,
  ordered by arrival and kept for the lifetime of the invocation. `readAt(i)` returns the signal at index `i` on every
  attempt and every call: reading never consumes a signal.
- `readAt(i)` resolves immediately if signal `i` has arrived, or waits for it. Like a call, it is a Restate wait:
  waiting past the inactivity timeout outside `ctx.working` shuts down the attempt, suspends the invocation, and starts
  the next attempt from the handler's first line when the signal arrives
  ([long work](long-work.md#what-suspends)). Cancellation rejects `readAt(i)` with `CancelledError`
  ([cancellation](cancellation.md)), unless called with `readAt(i, { cancelSignal: false })`:
  then it keeps waiting ([a wait that opts out](cancellation.md#a-wait-that-opts-out)).
- The receiver keeps no position. Track the index yourself in `ctx.invocation.storage` (as `collect` does with
  `position`) or in `ctx.db`.
- Committing a database row and updating `ctx.invocation.storage` are two separate writes. If the attempt ends between
  them (on a crash or SIGTERM), the row is committed without the position, and the next attempt reads the same signal
  again. `collect` deduplicates by `(invocation,
  voter)` so the repeated insert is ignored. To update the row and the position in one atomic commit, store the position
  in a table in `ctx.db` inside the same transaction.
- Signal index `i` must be an integer from 0 to 2^32−1; any other value rejects with a `TerminalError` of code 400.
- Send signals from another key or service, never from a handler on the waiting invocation's own key: that handler
  would wait in the key's queue behind the invocation waiting for its signal.
- Signal payloads are serialized as JSON regardless of the handler's `serde` option. An empty signal reads as
  `undefined`; a rejected signal rejects `readAt` with its `TerminalError`.

## Sending

- An actor context provides `invocationOf(invocationId)` (whereas a regular service context uses the Restate SDK's
  `ctx.invocation(id)`). `ctx.invocationOf(invocationId).signal(name)` exposes `resolve(payload)` and `reject(reason)`.
  Both return a promise that resolves once Restate has applied the send: it is on record and on its way to the
  invocation, which keeps it. Payloads are serialized as JSON; a string
  `reason` becomes a `TerminalError` of code 500.
- Every attempt that reaches a signal send sends again, appending another entry to the target's signal queue. In `cast`,
  a retry's duplicate vote is harmless because `collect` records one vote per voter.
- Sending to an invocation that has already ended resolves and is ignored. Passing an invalid invocation id rejects with
  a `TerminalError` (400) and sends nothing.
- Signal sends do not participate in database transactions: a signal sent inside a transaction body goes out immediately
  and remains sent if the transaction rolls back.
- Cancelling the sender neither blocks a signal send nor rejects one in flight; once applied, a signal send cannot be
  undone.

## The storage

- `get(key)` returns `null` for an unset or cleared key, and `keys()` lists keys that currently hold a value.
  `set(key, value)` and `clear(key)` return nothing and are applied by Restate in action order. Values are read and
  written as JSON regardless of the handler's `serde` option.
- Every attempt of the invocation sees the same `ctx.invocation.storage`. Other invocations (even on the same key)
  cannot see it, it is separate from `ctx.db`, and it is deleted when the invocation ends.
- A view's `ctx.invocation` has no `storage` or `signal`, and a view has no `ctx.invocationOf`. Calling them on an
  attempt not served by Restate (such as a unit test host: [testing](../applications/testing.md)) throws a
  `TerminalError`.

## Exactly

- [S-41](../semantics.md#invocation-storage-and-signals): invocation storage and the two-write window.
- [S-42](../semantics.md#invocation-storage-and-signals): signal reads, payloads, cancellation, and shutdown.
- [S-43](../semantics.md#invocation-storage-and-signals): signal sends awaited until applied.
- [S-18](../semantics.md#cancellation), [S-19](../semantics.md#cancellation), [S-20](../semantics.md#cancellation):
  signal reads and sends under cancellation.
- [S-25](../semantics.md#suspension), [S-28](../semantics.md#suspension): suspension and resumption.
- [A-50](../semantics.md#restate), [A-51](../semantics.md#restate), [A-52](../semantics.md#restate): what Restate
  retains for invocation storage and signals, and what an applied send guarantees.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): row S-41.
