# OpenCode

Run OpenCode (`@opencode/core` 2.4.5) on an actor with `opencode` and `messages`. The code on this page comes from
[`packages/examples/docs/opencode-teller.ts`](../../packages/examples/docs/opencode-teller.ts), whose top comment lists
the commands to run it. Once it runs and is registered:

```sh
curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/opencode_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/opencode_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

Install `@restatedev/agents` with `@restatedev/actors` and OpenCode's packages at these exact versions:

```sh
npm install @restatedev/agents @restatedev/actors @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 effect@4.1.0 zod
```

You do not need `@opencode/sdk`, pi's packages, or LangGraph's packages: each framework is an optional peer dependency
of `@restatedev/agents`.

Run Restate from its actor image and register the service as shown in [your first actor](../start/first-actor.md#run-it).

## The model's key

OpenCode reads provider credentials from the configuration you pass, expanding `{env:...}` placeholders from the
environment of the actor process rather than from Restate. Set `OPENAI_API_KEY` (or your provider's variable) when
starting the service:

```sh
OPENAI_API_KEY=… node docs/opencode-teller.ts    # from packages/examples
```

An invalid key fails the model request with an HTTP 401 refusal; OpenCode ends the turn as failed and `ask` rejects
with a `TerminalError` (`unanswered: failed`) that Restate does not retry. The provider's error message is recorded on
the model span in Restate's UI ([when things go wrong](#when-things-go-wrong)).

## Configure

Configure the agent once at module scope with `opencode(...)`:

<!-- from: packages/examples/docs/opencode-teller.ts#options -->

```ts
const agent = opencode({
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: [transfer],
});
```

- OpenCode stores each key's state in a separate SQLite database beside `ctx.db` (`database(ctx.db, 'opencode')`),
  keeping one OpenCode session (`ses_main`) per key. Your own tables in `ctx.db` stay separate from OpenCode's tables.
- The integration composes OpenCode directly through `@opencode/server` (`createEmbeddedRoutes`, `ServerFetch.build`)
  and `@opencode/core` (`Session.Service`, `SdkPlugins.Service`, `SessionRestart.Service`, `Bus.Service`) rather than
  `@opencode/sdk` or the deprecated `OpenCode.create` override hook. Because those modules are internal to OpenCode, the
  peer versions are pinned exactly to `2.4.5` and `effect@4.1.0`.

## A turn

Run a turn in a handler with `agent.ask`:

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => agent.ask(ctx, message),
```

`agent.ask(ctx, message, { requestId? }?)` keeps each model step and tool run alive in `ctx.working` and watches
`ctx.invocation.cancelSignal`. It boots a fresh OpenCode host over the key's `opencode` database, sweeps any cut-off turn
via `SessionRestart` (with `maxAttempts: Infinity`), submits the message under `requestId` (default
`ctx.invocation.id`) if the session does not already contain it, waits for the session to settle on OpenCode's event
bus, and tears down the host before returning the answer text.

On the invocation's timeline in Restate's UI, each step and tool call appears as its own span:

- **Model step:** `model <provider>/<model id>` (such as `model openai/gpt-6-sol`). Because OpenCode's
  `session.step.streamed` event carries no status and fires before mid-stream failures, while `session.step.ended`,
  `session.step.failed`, and `session.retry.scheduled` fire after the step's tool calls finish, each `model` span
  closes on the step's terminal event and overlaps its `tool` spans.
- **Tool call:** `tool <name>` (such as `tool transfer`), lasting from `execute.before` to `execute.after`.
- **First-turn title request:** on a session's first turn, OpenCode also makes one background model request
  (`SessionTitle.generate`, kind `title`) alongside the first step to title `ses_main`. Because `SpanTracker` records
  only `primary` model steps, that request has no span in Restate's UI. Once the session has a title, later turns do
  not repeat it.
- **Side-by-side layout:** spans are observational and nothing runs inside them, so a tool's `ctx.rpc` calls and
  OpenCode's database commits appear beside them. A failed tool or model step ends its span with the error (truncated
  to 1000 characters), a cancelled turn ends open spans as `aborted`, and a span open when the attempt dies or suspends
  has no end in that attempt's record.

### The request id

`agent.ask(ctx, message, { requestId })` stores the user message under the OpenCode message id `msg_${requestId}`
(where `requestId` defaults to `ctx.invocation.id`). Because `ctx.invocation.id` stays constant across attempts, a
retry finds the earlier attempt's message instead of submitting it again.

One id identifies one turn within an attempt, the retry across attempts, and the same answer across invocations
([turns](../agents/turns.md#what-a-turn-is)). When a turn is cut off mid-run, `SessionRestart` resumes it and `ask`
waits for it to finish. `ask` reads the answer from the user message up to the next `user` or `idle` message (including
any restart notices).

Pass a caller-supplied id with the message to deduplicate across invocations:

<!-- from: packages/examples/docs/opencode-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation,
// the message gets the answer of its first run, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) => agent.ask(ctx, message, { requestId: id }),
```

To run two turns in one invocation without booting OpenCode twice, open a scoped session with `agent.open(ctx)` and give
the second `ask` its own deterministic id:

<!-- from: packages/examples/docs/opencode-teller.ts#confirm -->

```ts
// Two turns in one invocation on one booted host: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  await using session = await agent.open(ctx);
  const answer = await session.ask(message);
  const check = await session.ask('In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.invocation.id}:check`,
  });
  return { answer, check };
},
```

Run `ask` calls on a key sequentially rather than concurrently with `Promise.all`: two concurrent `ask` calls boot two
OpenCode hosts against the same database.

## History

Read the session as plain `{ role, text }` transcript rows with `agent.transcript(ctx)` (or read raw OpenCode
`OpenCodeMessage[]` with `agent.messages(ctx)` / standalone `messages(ctx)`):

<!-- from: packages/examples/docs/opencode-teller.ts#history -->

```ts
history: (ctx) => agent.transcript(ctx),
```

`agent.messages(ctx)` returns the session's stored `OpenCodeMessage[]` (`SessionMessage.Info[]`) in ascending order, and
`agent.transcript(ctx)` formats them into `{ role, text }` rows (`[]` on a key that has never chatted, without booting
OpenCode or writing anything). Once OpenCode's tables exist, they boot OpenCode without calling `SessionRestart.sweep()`,
so reading history never resumes or modifies a cut-off turn.

Read history in a view. A view does not wait for a turn running on the key, so a chat UI sees the session while the
agent works on it: the user's message, then the assistant's text and the tool in state `running`. Booting OpenCode runs
its SQLite migrations on the `opencode` database; in a view they apply to the view's session only and are never stored.
The same calls work in a handler, which waits until a running or suspended turn on the key finishes.

## Tools

Register OpenCode tools through static plugins (`plugins: [transfer]`) using `restate.ctx` directly (or pass
`plugins: (ctx) => [...]` for dynamic plugins):

<!-- from: packages/examples/docs/opencode-teller.ts#tool -->

```ts
const transfer: Plugin.Plugin = {
  id: 'teller.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      // Remove OpenCode's built-in tools; expose only `transfer`.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          // Key by the invocation, tool name, and explicit effect fields: OpenCode gives a resumed call a new id.
          const idempotencyKey = `${restate.ctx.invocation.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await restate.ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
};
```

- **Built-in tools:** OpenCode registers its built-in coding tools (`bash`, `read`, `edit`, …) by default. Remove them
  in `plugin.tool.transform` when the agent should call only your tools, and set `options: { codemode: false }` so
  OpenCode exposes each custom tool directly.
- **Keep-alive:** the integration keeps each model step and tool run alive in `ctx.working`, so tools do not need to
  wrap slow work in `ctx.working` and a tool awaiting `ctx.rpc` holds the process rather than suspending.
- **Idempotency keys:** unlike pi and LangGraph, OpenCode does not re-run a cut-off tool call under its original call
  id. After a crash, `SessionRestart` marks the cut-off call as interrupted, appends a synthetic restart notice, and
  asks the model again (`Tool.durable` and `Tool.idempotent` do not apply to direct calls). Whether the model calls the
  tool again is its choice. If it does, it emits a new call id, so the key cannot come from OpenCode's call id: build
  the idempotency key from `ctx.invocation.id`, the tool name, and the explicit fields that identify the effect (here `from`, `to`, `amount`) rather than `JSON.stringify` of raw model input. If the
  model does not retry the tool (observed with `gpt-6-sol` after a kill), the turn ends with an answer that does not
  know the tool's result even though the callee's effect already happened. Keying by effect fields has three
  consequences:
  - two calls to the same tool with identical fields in one invocation deduplicate to one effect;
  - a retry where the model changes the fields produces a second effect;
  - an effect that must happen once regardless of model input needs its own idempotency check at the callee.
- **Stopping:** OpenCode passes `{ signal }` as the second argument of `execute` ([tools](../agents/tools.md#stopping)).
  Forward it to slow work such as `fetch`. A tool that honours `signal` stops immediately; a tool that ignores `signal`
  continues running in the process after OpenCode's ~5 s interrupt grace window, when the turn ends cancelled.

## What OpenCode is shown of the machine

Discovery of machine and project files is unconditionally disabled (with no option to enable it): OpenCode does not
read `opencode.json`, `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `auth.json`, `/etc/opencode`, or `~/.claude`. Its
`core/environment` system prompt block is omitted so model requests carry no host working directory, platform, date, or
git status, and `ses_main` is created with the fixed location `'/'` (never `process.cwd()`) so nothing of the process
working directory is stored in the `opencode` database.

Observed under `strace` on Linux, OpenCode 2.4.5's runtime still performs three host interactions:

- probes AWS and Google Cloud credential paths (`~/.aws/config`, `~/.aws/credentials`,
  `~/.config/gcloud/active_config`, `~/.config/gcloud/configurations`,
  `~/.config/gcloud/application_default_credentials.json`) during provider initialization;
- probes and creates empty XDG and temp directories (`~/.local/share/opencode` including `log` and `repos`,
  `~/.config/opencode`, `~/.local/state/opencode`, `~/.cache/opencode`, `/tmp/opencode`);
- expands `{env:...}` placeholders in the `config` object from process environment variables.

## When things go wrong

- **The attempt dies during a model request or tool call.** Restate retries the invocation, booting OpenCode so
  `SessionRestart` marks the cut-off step or tool call as interrupted, appends a synthetic restart notice, and resumes
  the turn (`maxAttempts: Infinity`). Already-stored model replies are kept; cut-off tool calls are not re-invoked
  with their old call id, so OpenCode makes one model request with the interruption notice. If the model calls the tool again,
  the keyed `ctx.rpc` attaches to the original callee invocation; if it does not (observed with `gpt-6-sol`), the turn
  ends with an answer that does not know the tool's result even though the callee's effect happened.
- **A model request fails.** OpenCode retries retryable errors itself (up to 10 times per step). Once OpenCode ends the
  turn as failed, `ask` rejects with `TerminalError("unanswered: failed")`, which Restate does not retry. The provider's
  error message is not in the `TerminalError`; it is recorded on the step span in Restate's UI (truncated to 1000 characters). Because a refused turn's
  user message stays in `ses_main` unanswered, resending the same message shows the model both user messages (observed
  with `gpt-6-sol`: the model called `transfer` twice under the same idempotency key — producing one callee effect —
  and answered as if it had moved the money twice).
- **A tool throws.** OpenCode catches the error, records it as an error tool result for the model, ends the tool span
  with the error, and continues the turn. A `TerminalError` thrown from the session layer itself (such as an invalid
  SQL statement) passes through Effect wrappers unchanged (`unwrapTerminal`).
- **The invocation is cancelled.** `ctx.invocation.cancelSignal` aborts and calls `Session.interrupt`, closing any open
  provider WebSocket (during handshake, send, wait, or streaming via `SessionModelTransport` and `WebSocketTransport`)
  and aborting any in-flight HTTP request through the abortable `fetch` wrapper. Restate cancels pending `ctx.rpc`
  calls, and `ask`'s tool guard prevents new tools from starting or feeding cancellation errors back to the model while
  the interrupt completes. The invocation ends with `CancelledError` and open spans end as `aborted`. Because OpenCode
  batches streamed text deltas for about 100 ms, the final moments of streamed text can be lost on interrupt. On the
  next turn, the cancelled user message precedes the new user message in its first model request.
- **A turn cancelled between attempts.** When `ask` starts on an attempt whose `cancelSignal` is already aborted, it
  boots OpenCode without calling `SessionRestart.sweep()`, cancels any undelivered inbox item for its request id, marks
  any claimed turn's running tool parts and incomplete assistant steps failed, publishes `Execution.Interrupted` while
  releasing the session claim, and rejects with `CancelledError` without calling the model. The next message does not
  resume the cancelled turn.
- **A turn left by a killed invocation (or by a cancellation `ask` did not reach)** stays claimed in the database, and
  the next `ask` resumes it before answering the new message ([known limits](../agents/limits.md#opencode)). Because a
  tool called during that resumed run executes in the new invocation, an idempotency key built from `ctx.invocation.id`
  will not match the killed invocation's key and will call the callee a second time; use a caller-supplied id or
  callee-side idempotency when an effect must happen once across a killed invocation.

See [turns](../agents/turns.md) for a comparison with pi and LangGraph.

## Exports and options

| Name                        | What it is                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `opencode(options?)`        | Configure an OpenCode agent once at module scope, returning `{ ask, open, messages, transcript }`.                                 |
| `messages(ctx, options?)`   | The session's stored `OpenCodeMessage[]` in ascending order, in a handler or a view; `[]` before the first turn (without booting). |
| `transcript(ctx, options?)` | The session as plain `{ role, text }` `TranscriptEntry[]`, in a handler or a view; `[]` before the first turn (without booting).   |
| `OpenCodeOptions`           | Configuration: `config`, `model`, `agent`, `plugins`, `fetch`.                                                                     |
| `OpenCodeAgent`             | Configured agent handle returned by `opencode()`: `{ ask, open, messages, transcript }`.                                           |
| `OpenCodeSession`           | Scoped `AsyncDisposable` host returned by `agent.open(ctx)`: `{ session, ask, messages, transcript, close }`.                      |
| `AskOptions`                | Per-turn options: `requestId` (default `ctx.invocation.id`).                                                                       |
| `OpenCodeMessage`           | Alias for OpenCode's `SessionMessage.Info`.                                                                                        |
| `TranscriptEntry`           | `{ role: 'user' \| 'assistant' \| 'tool call', text: string }`.                                                                    |

| Option    | Required | Purpose                                                                                                                                                                                                                                                                                                                  |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config`  | no       | OpenCode configuration object (`provider`, `default_agent`, …), inline.                                                                                                                                                                                                                                                  |
| `model`   | no       | `{ providerID, id }` passed when `ses_main` is created on the key's first turn; a key keeps it afterwards.                                                                                                                                                                                                               |
| `agent`   | no       | Agent name passed when `ses_main` is created on the key's first turn; a key keeps it afterwards.                                                                                                                                                                                                                         |
| `plugins` | no       | `Plugin.Plugin[]` or `(ctx: restate.ActorContext) => Plugin.Plugin[]`.                                                                                                                                                                                                                                                   |
| `fetch`   | no       | Custom `fetch` wrapped with the host's abort signal for HTTP provider requests (default `globalThis.fetch`). OpenCode's OpenAI provider defaults to WebSocket (`transport: 'websocket'`), which connects directly via `ws` and bypasses `fetch` unless OpenCode falls back to HTTP or `transport: 'http'` is configured. |

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turn and history rules.
- [T-41 to T-48](../semantics.md#opencode): OpenCode turns, restarts, errors, history, spans, and machine isolation.
- [C-6, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): cancellation.
- [U-9, U-10](../semantics.md#5-suspension-in-a-turn): suspension.
- [A-53 to A-56](../semantics.md#opencode-opencodecore-245-opencodeplugin-245-opencodeserver-245-effect-410):
  OpenCode assumptions.
