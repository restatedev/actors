# Long work

Restate shuts down an attempt it hears nothing from for its inactivity timeout (a minute by default). Wrap long work of
your own in `ctx.working(fn)` to keep the attempt alive; await waits on Restate outside it so the invocation can
suspend.

## Example

Pass `ctx.invocation.cancelSignal` to work in `ctx.working` so a cancellation or attempt end can stop it:

<!-- from: packages/examples/docs/long-work.ts#working -->

```ts
async function summarize(ctx: restate.ActorContext, text: string) {
  // Kept alive while it runs, and aborted at a cancellation or when the attempt ends.
  const summary = await ctx.working(() => slowSummary(text, ctx.invocation.cancelSignal));
  await ctx.db.execute('INSERT OR IGNORE INTO summaries (id, text) VALUES (?, ?)', [ctx.invocation.id, summary]);
  return summary;
}
```

Await a long wait on Restate outside `ctx.working` to let the invocation suspend:

<!-- from: packages/examples/docs/long-work.ts#suspend -->

```ts
async function order(ctx: restate.ActorContext, prompt: string) {
  // Work of its own: kept alive in ctx.working, stopped by cancelSignal.
  const draft = await ctx.working(() => slowSummary(prompt, ctx.invocation.cancelSignal));
  // Awaited outside ctx.working: Restate may suspend the invocation while shop.place runs.
  const options = { idempotencyKey: `${ctx.invocation.id}:place` };
  return ctx.rpc(shop, options).place(draft);
}
```

## What keeps an attempt alive

- **Kept alive:** open `ctx.working` calls and database calls waiting on Restate. While any runs, the attempt sends a
  heartbeat whenever it has been silent for a whole interval (`RESTATE_ACTORS_HEARTBEAT` ms if set; else a third of the
  handler's, actor's, or endpoint's `inactivityTimeout`, or 20 s). A server-only timeout is not seen — set
  `RESTATE_ACTORS_HEARTBEAT` below half of it.
- **Not kept alive:** a pending `ctx.rpc`, a signal read, a timer, a promise, or JavaScript work.
- **`ctx.working(fn)`** passes `fn` no argument, settles as `fn` does, is never paused, and adds no cancellation
  behaviour of its own.
- **Calls inside vs outside `ctx.working`:** inside `ctx.working`, a `ctx.rpc` holds the process for as long as it
  takes; outside it, the invocation can suspend.
- **Unkept work:** waiting past the inactivity timeout on a timer or work of your own with no Restate wait outstanding
  restarts the handler from line 1 and logs a warning each time. Put such work in `ctx.working`.

## What suspends

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    A1->>R: heartbeats while slowSummary runs in ctx.working
    A1->>R: call shop.place, outside ctx.working
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the call
    Note over R: no process is held
    R->>A2: the call answered: attempt 2 runs order() from its first line
    Note over A2: slowSummary runs again
    A2->>R: call shop.place, same idempotency key
    R-->>A2: the first call's result
```

- Shut down with a Restate wait outstanding (a `ctx.rpc` result, awaited or not, or a signal read), the invocation
  suspends and resumes on a new attempt when a result arrives or on cancellation
  ([cancellation](cancellation.md#a-cancellation-of-a-suspended-invocation)). With no wait outstanding, the next
  attempt starts at once.
- A suspended invocation still holds its key; views and other keys keep running.
- The resumed attempt runs from its first line, so any call that may suspend needs an idempotency key.
- After an attempt ends, the function runs until it settles, and nothing it does reaches Restate (`ctx.rpc` rejects,
  sends and cancels are dropped, its result is ignored). `ctx.invocation.cancelSignal` aborts with the end's error
  before `ctx.invocation.abortSignal`.
- `@restatedev/agents` keeps model requests (and OpenCode tool runs) alive for you
  ([tools](../agents/tools.md#waiting-on-another-service)).

## Exactly

- [S-8](../semantics.md#keep-alive)–[S-13](../semantics.md#keep-alive), [S-40](../semantics.md#how-an-attempt-ends):
  keep-alive, heartbeats, shutdown, attempt end, unkept warning.
- [S-15](../semantics.md#the-signals), [S-25](../semantics.md#suspension), [S-27](../semantics.md#suspension),
  [S-28](../semantics.md#suspension): signals, suspension, `ctx.working`, resumption.
- [A-4](../semantics.md#restate), [A-6](../semantics.md#restate),
  [Known limits](../semantics.md#7-known-limits-and-open-decisions) (S-12).
