# Long work

Restate shuts down an attempt that stays silent for its inactivity timeout (one minute by default). Wrap slow work of
your own in `ctx.working(fn)` to keep the attempt alive; await Restate calls and signal reads outside `ctx.working` so
the invocation can suspend.

## Example

Pass `ctx.invocation.cancelSignal` to work inside `ctx.working` so a cancellation or the attempt's end can stop it:

<!-- from: packages/examples/docs/long-work.ts#working -->

```ts
async function summarize(ctx: restate.ActorContext, text: string) {
  // Kept alive while it runs, and aborted at a cancellation or when the attempt ends.
  const summary = await ctx.working(() => slowSummary(text, ctx.invocation.cancelSignal));
  await ctx.db.execute('INSERT OR IGNORE INTO summaries (id, text) VALUES (?, ?)', [ctx.invocation.id, summary]);
  return summary;
}
```

Await a slow `ctx.rpc` call outside `ctx.working` so the invocation can suspend while the callee runs:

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

- **Kept alive:** open `ctx.working` calls and database calls waiting on Restate. While either runs, the attempt sends a
  heartbeat whenever it has been silent for a full heartbeat interval (`RESTATE_ACTORS_HEARTBEAT` ms if set; otherwise a
  third of the handler's, actor's, or endpoint's `inactivityTimeout`, or 20 s). Because the process cannot see a timeout
  configured only on the server, set `RESTATE_ACTORS_HEARTBEAT` below half of any server-only timeout.
- **Not kept alive:** a pending `ctx.rpc`, a signal read, a timer, an arbitrary promise, or plain JavaScript work.
- **`ctx.working(fn)`:** calls `fn` with no arguments, settles as `fn` settles, is never paused, and adds no
  cancellation behaviour of its own.
- **Calls inside vs. outside `ctx.working`:** inside `ctx.working`, a `ctx.rpc` call holds the process for its entire
  duration; outside `ctx.working`, the invocation can suspend.
- **Unkept work:** waiting past the inactivity timeout on a timer or local work with no Restate wait outstanding
  restarts the handler from line 1 and logs a warning each time. Wrap such work in `ctx.working`.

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

- When Restate shuts down an attempt that has a Restate wait outstanding (a `ctx.rpc` result, awaited or not, or a
  signal read), the invocation suspends and resumes on a new attempt when a result arrives or on cancellation
  ([cancellation](cancellation.md#a-cancellation-of-a-suspended-invocation)). With no Restate wait outstanding, the next
  attempt starts immediately.
- A suspended invocation still holds its key; views on that key and handlers on other keys continue to run.
- The resumed attempt starts from the handler's first line, so every call that may suspend needs an idempotency key.
- After an attempt ends, the handler function runs until it settles, and nothing it does reaches Restate (`ctx.rpc`
  rejects, sends and cancels are dropped, and its return value is ignored). `ctx.invocation.cancelSignal` aborts with
  the attempt-end error before `ctx.invocation.abortSignal`.
- `@restatedev/agents` wraps model requests (and OpenCode tool runs) in `ctx.working` automatically
  ([tools](../agents/tools.md#waiting-on-another-service)).

## Exactly

- [S-8](../semantics.md#keep-alive)–[S-13](../semantics.md#keep-alive), [S-40](../semantics.md#how-an-attempt-ends):
  keep-alive, heartbeats, shutdown, attempt end, and the unkept-work warning.
- [S-15](../semantics.md#the-signals), [S-25](../semantics.md#suspension), [S-27](../semantics.md#suspension),
  [S-28](../semantics.md#suspension): signals, suspension, `ctx.working`, and resumption.
- [A-4](../semantics.md#restate), [A-6](../semantics.md#restate),
  [Known limits](../semantics.md#7-known-limits-and-open-decisions) (S-12).
