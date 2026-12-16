# pi

Run a pi-durable agent on an actor with `openStorage`, `ask`, `messages`, and `spans`. The code on this page comes from
[`packages/examples/docs/pi-teller.ts`](../../packages/examples/docs/pi-teller.ts), whose top comment lists the commands
to run it. Once it runs and is registered:

```sh
curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/pi_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

Install `@restatedev/agents` with `@restatedev/actors` and pi's packages:

```sh
npm install @restatedev/agents @restatedev/actors @earendil-works/pi-durable@~1.8.0 @earendil-works/pi-ai@~1.8.0 @earendil-works/chord@~1.8.0
```

The tool below builds its parameter schema with `@earendil-works/pi-schema`; install it at the same version when you
import it: `npm install @earendil-works/pi-schema@~1.8.0`.

Run Restate from its actor image and register the service as shown in [your first actor](../start/first-actor.md#run-it).

## The model's key

pi's model providers read their API key from the environment of the actor process, not from Restate: `openaiProvider()`
reads `OPENAI_API_KEY`, and other `@earendil-works/pi-ai` providers read their own variables (`ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`, …). Set the variable when starting the service:

```sh
OPENAI_API_KEY=… node docs/pi-teller.ts    # from packages/examples
```

An invalid key fails the turn: the caller receives a `TerminalError` with pi's reason (`unanswered: model_error`), while
the provider's error message is recorded on the model request span in Restate's UI
([when things go wrong](#when-things-go-wrong)).

## Configure options

Pass pi's `Harness.open` options (`models`, `settings`, …) along with the root conversation's `agent` and the
invocation's `tools`. Build tools that need `ctx` per invocation:

<!-- from: packages/examples/docs/pi-teller.ts#options -->

```ts
const models = createModels();
models.setProvider(openaiProvider());

const agent = { model: { provider: 'openai', modelId: 'gpt-6-sol' } };
const pi = (ctx: restate.ActorContext) => ({ models, agent, tools: [transfer(ctx)] });
```

pi stores its tables in `ctx.db` under the prefix `restate_pi_`.

## A turn

Run a turn in a handler with `ask`:

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
```

`ask(ctx, options, message, askOptions?)` keeps each model request alive in `ctx.working`, opens pi's Harness over
`openStorage(ctx.db)` with `restartLimit: Infinity`, `afterFailedRun: 'continue'` (unless overridden in `settings`), and
`spans(ctx, ctx.invocation.cancelSignal)`, registers `tools` as the extension `tools`, submits `message` to the root
conversation under the request id, waits for completion, reads the answer text, and closes the Harness.

- **Restart limit:** every attempt shutdown, crash, or suspension appears to pi as a restart of a running task. Because
  pi's default `restartLimit` of 5 would stop resuming after five such restarts, `ask` sets `restartLimit: Infinity`
  unless your `settings` specify a limit.
- **After a failed run:** if a run left by an earlier invocation fails on a model error while the next message waits
  behind it, pi's default `afterFailedRun: 'keep'` leaves the new message queued until another input arrives (which
  never happens while `ask` waits). `ask` therefore sets `afterFailedRun: 'continue'` unless overridden in `settings`,
  so pi starts the next run with the queued message, and `ask` returns its answer. With `'withdraw'`, `ask` rejects with
  `unanswered: run_failed` instead.
- **Unanswered turns:** a turn that does not finish as `done` rejects `ask` with a `TerminalError` whose message is
  `unanswered: <pi's reason>` (for example, `unanswered: model_error`). The provider's raw error message (which can
  echo what the request carried) is omitted from the `TerminalError` and recorded on the model request span in Restate's UI.
- **UI spans:** on the invocation's timeline in Restate's UI, each model request appears as
  `model <provider>/<model id>` (`model openai/gpt-6-sol`) and each tool call as `tool <name>` (`tool transfer`). A
  failed model request ends its span with the provider's error, a throwing tool ends its span with pi's failure
  message, and a cancelled model request or tool ends its span as `aborted`. Because pi's telemetry opens these spans
  without running the step inside them, spans sit side by side and tool actions (calls, commits) and pi commits appear
  beside them. A span left open when an attempt ends (on suspension or crash) has no end in that attempt; the next
  attempt opens a new span when it re-runs the step. Spans are observational only and do not alter requests or commits.

### The request id

pi names each submission by a request id and returns the existing submission when called again with the same id instead
of starting a new turn. When a handler retries from its first line after a crash, `ask` finds the earlier attempt's
submission by id instead of asking the model again. `ask(ctx, options, message, { requestId })` submits
under `requestId` verbatim, or defaults to `ctx.invocation.id`, which stays constant across attempts. pi rejects an id
that is empty or contains a lone surrogate or NUL with `StorageRequestError`.

One id identifies one turn within an attempt, the retry across attempts, and the same answer across invocations
([turns](../agents/turns.md#what-a-turn-is)). In pi, an already-answered submission returns its stored answer without a
model request, an in-flight submission continues, and a new submission starts a turn.

Pass a caller-supplied id with the message to deduplicate across invocations:

<!-- from: packages/examples/docs/pi-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first submission, once that was answered, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  ask(ctx, pi(ctx), message, { requestId: id }),
```

Sending the same request twice returns the same text both times, and the second invocation makes no model request and
no transfer:

```sh
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

To run two turns in one invocation, give the second `ask` its own deterministic id:

<!-- from: packages/examples/docs/pi-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  const options = pi(ctx);
  const answer = await ask(ctx, options, message);
  const check = await ask(ctx, options, 'In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.invocation.id}:check`,
  });
  return { answer, check };
},
```

If the process crashes during the second turn, the retry gets the stored answer from the first `ask` and resumes the
second.

Run `ask` calls on a key sequentially (`await` each `ask` before the next): each `ask` opens its own Harness on the
key's database, and pi does not support two writing Harnesses open on the same storage at once.

## History

Read the conversation's messages in a handler with `messages`:

<!-- from: packages/examples/docs/pi-teller.ts#history -->

```ts
history: async (ctx) =>
  (await messages(ctx, pi(ctx))).flatMap((m) => {
    if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
    // pi's system prompt and the tools' results are left out.
    if (m.role !== 'assistant') return [];
    return m.content.flatMap((c) => {
      if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
      return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
    });
  }),
```

`messages(ctx, options)` opens a read-only Harness (`readOnly: true`), returns the root conversation's messages as pi
stores them (`[]` before the first turn), and closes the Harness without making a model request or resuming a run.

Call `messages` in a handler, not a view: `SqliteStorage.open` runs its migrations transaction when opening, so on an
unwritten key `messages` creates pi's tables, which a view's read-only database refuses. Because a handler queues behind
any running or suspended turn on the key, `history` waits until that turn finishes. To expose progress in a view while a
turn runs, record turn rows in your own table from the handler and read them in a view, as the Stop example in
[turns](../agents/turns.md#what-a-turn-is) does.

## The agent of a conversation

The `agent` option (model, instructions, …) configures a key's conversation when its first `ask` creates it. Because pi
persists that configuration in the database, deploying a new model or instructions does not change keys that have
already chatted. To update an existing conversation's agent, open pi's Harness on `openStorage(ctx.db)` and call
`configure` on the root conversation:

<!-- from: packages/examples/docs/pi-teller.ts#reconfigure -->

```ts
// The `agent` option is what a key's conversation is created with; pi's `configure` changes one that exists.
reconfigure: async (ctx, modelId: string) => {
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    // On a key that has not chatted, this creates the conversation with the default agent first.
    const root = await harness.root(BACKGROUND_CONTEXT, { agent });
    await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
},
```

`configure` updates the fields passed to it, leaves other fields unchanged, and clears any field set to `null`. The next
turn uses the updated agent.

## Tools

Define a tool that calls another service:

<!-- from: packages/examples/docs/pi-teller.ts#tool -->

```ts
const transfer = (ctx: restate.ActorContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      // The actor's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

- **Extension name:** `ask` registers `tools` as a single pi extension named `tools`. If your `agent` filters
  extensions by name, include `tools` so these tools remain enabled.
- **Keep-alive and suspension:** `ask` keeps each model request alive in `ctx.working`, not the tool body. Wrap slow
  local tool work (`fetch`, computation, timers) in `ctx.working` so Restate does not restart the attempt at the
  inactivity timeout; await a plain `ctx.rpc` outside `ctx.working` so the invocation can suspend while the callee runs
  ([tools](../agents/tools.md)).
- **Idempotency key:** build the key from the actor's key and the tool call's id (`${ctx.key}:${callId}`), never from
  `ctx.invocation.id`. If an invocation is killed mid-turn and never retried, pi finishes that run on the next message
  and re-runs any `replay: 'safe'` tool call under the same `callId` inside the new invocation. This relies on the
  model provider emitting unique `callId` values per key within Restate's idempotency retention (pi forwards the
  provider's id verbatim, and an OpenAI-compatible server may emit an empty id or `call_0` per response, which would
  return an earlier call's result). When a provider does not emit unique call ids, include what makes the call unique
  in the key, such as the turn's request id and the effect fields.
- **Abort signal:** pi passes its own abort signal as `context.abortSignal` (`context` is the third argument of
  `execute`) and aborts it when the conversation is aborted.

## When things go wrong

- **The attempt dies during a model request.** pi counts the interrupted request as a failure under `settings.retry`
  (3 retries from a 2 s base delay by default), waits, and requests again. Cut-offs and model errors share that retry
  count: the fourth failure of either kind ends the run unanswered and rejects `ask` with a `TerminalError`
  (`unanswered: interrupted` after four cut-offs), which Restate does not retry. That turn is never answered.
  Already-stored model replies are not requested again.
- **The attempt dies during a tool call.** A tool marked `replay: 'safe'` runs again under the same call id, so its
  idempotency key attaches to the original callee invocation. Any other tool call receives an error result
  ("interrupted and may have partially run"), and the run continues.
- **A model request fails.** pi retries retryable model errors inside the attempt under `settings.retry`. Once the
  retry policy is exhausted, or on a non-retryable error, `ask` rejects with a `TerminalError` (`unanswered: model_error`)
  that Restate does not retry. The caller receives it, and Restate shows it as the invocation's failure. The provider's
  error message is recorded on the model request span.
- **The invocation is cancelled.** `ask` listens to `ctx.invocation.cancelSignal` (including when an attempt starts
  already cancelled) and calls `Conversation.abort()`, stopping any in-flight model request or tool at once and storing
  pi's abort markers so the turn is not resumed later. If an earlier `ctx.rpc` or signal read in the handler rejects
  before `ask` runs, the next message finishes the run ([known limits](../agents/limits.md#pi)). A tool that ignores
  `context.abortSignal` runs to completion first. The invocation ends with `CancelledError`. When pi records the abort,
  the conversation keeps the unanswered user message, which precedes the new user message on the next turn's first
  model request.
- **A run left by a killed invocation** finishes when the next message arrives; if that resumed run fails on a model
  error, `afterFailedRun: 'continue'` starts the next run with the new message and leaves the earlier message
  unanswered ([known limits](../agents/limits.md#pi)).

See [turns](../agents/turns.md) for a comparison with LangGraph and OpenCode.

## Exports

| Name                                          | What it is                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `SqlDatabase(db)`                             | pi-durable's `SqliteDatabase` facade over `ctx.db`.                                              |
| `openStorage(db, prefix?)`                    | Opens pi-durable's `SqliteStorage` on `ctx.db` (default prefix `restate_pi_`).                   |
| `ask(ctx, options, message, { requestId? }?)` | One retry-safe turn on pi's root conversation, keeping model requests alive, with spans.         |
| `messages(ctx, options)`                      | The root conversation's messages (`[]` before its first turn), read through a read-only Harness. |
| `spans(ctx, signal?)`                         | `TelemetryContext` adapter that records each model request and tool call as a `ctx.span`.        |

Types: `PiOptions` and `AskOptions`. `PiOptions` includes pi's `Harness.open` options (excluding `registry` and
`readOnly`) plus `tools`, `agent`, and `context` (default `BACKGROUND_CONTEXT`). `settings.retry` is passed to pi
unchanged.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turns and `messages`.
- [T-11 to T-15](../semantics.md#pi): pi turns, retries, tools, and errors.
- [T-39](../semantics.md#pi): turn spans.
- [C-1, C-4, C-7 to C-10](../semantics.md#4-cancellation-of-a-turn): pi cancellation.
- [U-1 to U-3, U-7](../semantics.md#5-suspension-in-a-turn): suspension in a pi tool.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions).
