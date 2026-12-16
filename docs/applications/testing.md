# Testing

Test an actor's handlers attempt by attempt in memory without Restate, or run the full program against a real Restate
container. In-memory tests run fast and verify what a retry finds; testing against Restate verifies keep-alive,
suspension, and cancellation.

## Without Restate

Export the actor from a module that does not serve it, so a test file can import it directly:

<!-- from: packages/examples/docs/testing.ts#actor -->

```ts
export const points = restate.actor({
  name: 'points',
  schema: ['CREATE TABLE awards (id TEXT PRIMARY KEY, points INTEGER NOT NULL)'],
  handlers: {
    award: async (ctx, amount: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [ctx.invocation.id, amount]);
      const row = await ctx.db.get<{ total: number }>('SELECT sum(points) AS total FROM awards');
      return row?.total ?? 0;
    },
  },
});
```

`invoke` from `@restatedev/actors/internal` runs a single attempt of a handler or view against a host you supply: the
key, the invocation metadata, a `Stop` controller (the attempt's cancellation and keep-alive), a key/value `Store`
for the actor's state, and callbacks for `call`, `send`, and `cancel`. This helper stores the actor's state in a `Map`:

<!-- from: packages/examples/docs/testing.test.ts#imports -->

```ts
import type * as restate from '@restatedev/actors';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/actors/internal';
import { expect, test } from 'vitest';
import { points } from './testing.ts';
```

<!-- from: packages/examples/docs/testing.test.ts#host -->

```ts
/** One attempt of invocation `id` on key `key` of `points`, over `state`, the actor's state. */
function attempt(state: Map<string, Uint8Array>, id: string, key = 'alice'): AttemptHost {
  const store: Store = {
    get: async (name) => state.get(name),
    set: (name, value) => void state.set(name, Uint8Array.from(value)),
    clear: (name) => void state.delete(name),
    sync: async () => {},
  };
  const stop = new Stop();
  const invocation = {
    id,
    target: { service: points.name, handler: 'award', key, toString: () => `${points.name}/${key}/award` },
    attempt: 1,
    headers: new Map(),
    attemptHeaders: new Map(),
    body: new Uint8Array(),
    idempotencyKey: undefined,
    scope: undefined,
    limitKey: undefined,
    abortSignal: new AbortController().signal,
    cancelSignal: stop.signal,
  } satisfies restate.ViewInvocation;
  return {
    key,
    invocation,
    stop,
    store,
    call: () => {
      throw new Error('this test makes no calls');
    },
    send: () => {},
    cancel: () => {},
  };
}
```

Pass the same `Map` across attempts, and reuse the invocation id to simulate a retry of the same invocation:

<!-- from: packages/examples/docs/testing.test.ts#test -->

```ts
test('an award counts once, however many attempts run it', async () => {
  const state = new Map<string, Uint8Array>();
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // A retry: the same invocation id, over the state the first attempt left.
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // Another invocation counts.
  expect(await invoke(points, 'award', attempt(state, 'inv_2'), 5)).toBe(15);
});
```

- The handler runs against a real `ctx.db` backed by the native addon, so the addon must be installed (or built locally
  when working in this repository).
- `invoke` resolves with the handler's return value after saving the database, or rejects with the error that ended the
  attempt (converting SQL errors to `TerminalError`s and passing thrown errors through unchanged).
- To test recovery after a mid-attempt failure, run one attempt that fails (for example, its host throws from
  `call`), then run a second attempt with the same invocation id over the same `Map`.
- `call` must return a promise of the result with an `invocationId` promise property; `send` and `cancel` receive
  outgoing sends and cancellations. A `tx.send` reaches `send` only when its transaction commits.
- Because no VM runs in this mode, no heartbeats are sent, attempts do not suspend, and cancellation fires only when
  the test calls the `Stop`'s `cancel`.
- `@restatedev/actors/internal` is exported for unit tests and sibling packages in this repository. Inside this
  repository, `@restatedev/actors/test/support` (`fakeHost`, `sqlAttempt`, `memoryStore`) provides higher-level test
  hosts that are not published to npm.

## Agents without a model

Testing an agent's turns requires a deterministic fake model that runs without an API key or network access
and emits the same tool calls on retry. Each framework supports a fake model:

- **pi:** register `fauxProvider` (`@earendil-works/pi-ai/providers/faux`) on the `models` registry passed to `ask`.
- **LangGraph:** subclass `BaseChatModel` and return scripted `AIMessage` instances with fixed `tool_calls` from
  `_generate`.
- **OpenCode:** configure an HTTP model provider and pass a custom `options.fetch` that returns scripted responses.

See [`packages/agents/test/fakes`](../../packages/agents/test/fakes) for the fakes used in this repository's test
suite. By calling its `Stop`'s `end` mid-tool, a test can cut off an attempt and verify how the next attempt resumes:
re-running the tool under the same call id in pi and LangGraph, or sending a restart notice in OpenCode
([turns](../agents/turns.md#a-turn-cut-off-in-a-tool-call-and-resumed)).

## Against a real Restate

Start your service and the Restate actor container, register the deployment, and send requests through the ingress
([your first actor](../start/first-actor.md#run-it)):

```sh
node notes.ts
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'
```

- Inspect invocations, attempts, spans, and errors in Restate's UI at <http://localhost:9070>.
- To test inactivity shutdowns and suspension without waiting a full minute, lower Restate's inactivity timeout and the
  actor heartbeat together: this repository's end-to-end tests set `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` to 3
  seconds (`-e RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=3s` on `docker run`) and set `RESTATE_ACTORS_HEARTBEAT=750`
  on the service process.
- Features that require a real Restate server: heartbeats, suspension, server-driven cancellation,
  `ctx.invocation.storage` and signals (which throw a `TerminalError` without a VM), and SIGTERM draining.
- [`packages/e2e`](../../packages/e2e/README.md) contains this repository's end-to-end suites against a real Restate
  container, a model for your own: [`crash.ts`](../../packages/e2e/crash.ts) kills processes and the server
  mid-transfer and verifies account balances, [`concurrency.ts`](../../packages/e2e/concurrency.ts) interleaves RPCs
  and database operations, and [`explicit-recovery.ts`](../../packages/e2e/explicit-recovery.ts) tests keep-alive and shutdowns.

## Exactly

- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): each attempt starts from the first line over the
  committed state held in the `Map`.
- [S-31](../semantics.md#calls-and-sends-across-attempts): transaction sends fire only when the transaction commits.
- [S-33](../semantics.md#how-an-attempt-ends), [S-34](../semantics.md#how-an-attempt-ends): how an attempt ends.
- [S-9](../semantics.md#keep-alive), [A-4](../semantics.md#restate): heartbeats and the inactivity timeout, enforced
  only by a real Restate server.
