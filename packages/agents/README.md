# @restatedev/agents

> **Developer preview.** Actors and the integrations on them are new, and their API can still change from one release
> to the next. Try them, build with them, and [tell us what you find](https://github.com/restatedev/actors/issues).

Agent frameworks on [`@restatedev/actors`](../actors/README.md): pi,
LangGraph and OpenCode. An integration here is a framework's own storage moved into an
actor's database (`ctx.db`), plus the little a turn needs to
survive a crash in a handler and to stop when it is cancelled. You write a
plain `restate.actor`, open the framework over `ctx.db` with the
integration, and use the framework as its own docs describe. The framework
keeps its own history.

The guide to these integrations, page by page, starts at [`docs/README.md`](../../docs/README.md).

Each framework is an entry of its own. Every framework package is an
optional peer dependency, so nothing is installed for you: install the
packages of the entry you use beside `@restatedev/actors`, so that your
code and the integration share them.

| Entry                          | Framework  | Packages to install                                                                                       |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------- |
| `@restatedev/agents/pi`        | pi-durable | `@earendil-works/pi-durable` `~1.8.0`, `@earendil-works/pi-ai` `~1.8.0`, `@earendil-works/chord` `~1.8.0` |
| `@restatedev/agents/langgraph` | LangGraph  | `@langchain/langgraph` `^1.7.3`, `@langchain/langgraph-checkpoint` `^1.2.2`, `@langchain/core` `^1.4.0`   |
| `@restatedev/agents/opencode`  | OpenCode   | `@opencode/core` `2.4.5`, `@opencode/plugin` `2.4.5`, `@opencode/server` `2.4.5`, `effect` `4.1.0`        |

The model's key is read from the environment of the process that serves the
actor, not from Restate: pi's built-in OpenAI provider, LangChain's
`ChatOpenAI` and OpenCode's `openai` provider read `OPENAI_API_KEY`, and each
other provider its own variable
([the model's key](../../docs/integrations/pi.md#the-models-key)).

A handler is not replayed: a retried attempt runs from its first line,
against what the database holds. What every integration settles is the same:

- **What is kept alive.** In pi and LangGraph, `ask` keeps each model request
  alive in `ctx.working`. A tool's own slow work goes in `ctx.working`, while a
  plain `ctx.rpc` lets the invocation suspend without holding a process. In
  OpenCode, `ask` keeps each model step and each tool run alive.
- **A retried attempt finds the turn it was in**, by the turn's request id
  (by default `ctx.invocation.id`), instead of asking for it again. A tool that
  calls another actor passes an idempotency key: made of the caller's key and
  the tool call's id (`${ctx.key}:${callId}` in pi, `${ctx.key}:${toolCall.id}`
  in LangGraph), or `ctx.invocation.id`, the tool name and explicit effect fields
  in OpenCode (which asks the model again after a restart and issues a new call id if the model calls the tool again).
- **A cancelled turn stops.** A cancellation (a Stop button: a view that
  calls `ctx.cancel`, see
  [cancelling an invocation](../actors/README.md#cancelling-an-invocation))
  stops the model request or the tool in flight at once, and the turn ends as
  cancelled (`[409] Cancelled`) promptly. A cancellation during a tool's call
  to another actor cancels that call's invocation too. The next message takes
  one model request, which holds the cancelled message.
- **An attempt that ends mid-request stops too:** its request is aborted,
  and the retried attempt asks again. pi counts each such cut-off with the
  model's errors against its retry policy: a request cut off four times ends
  the turn unanswered. LangGraph and OpenCode ask again with no limit.
- **Each step of a turn is a span** in Restate's UI, which only shows it:
  pi's model requests and tool calls; LangGraph's nodes, model requests and
  tool calls; OpenCode's model steps and tool calls.

What a turn does, rule by rule, what the tests show of it and what it
assumes of Restate, the frameworks and you is specified in
[`docs/semantics.md`](../../docs/semantics.md).

## pi

Example: [`basic/pi.ts`](../examples/basic/pi.ts).

`@restatedev/agents/pi` exports three functions: `pi`, `messages`, and `transcript` (plus the `PiOptions`, `PiAgent`, `PiSession`, `PiAgentConfig`, `ModelSpec`, `TranscriptEntry`, and `AskOptions` types). Tools defined at module scope read the active invocation's context directly through `restate.ctx`.

```ts
const agent = pi({
  model: 'openai/gpt-6-sol',
  tools: [bookRoomTool],
});

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
  },
});
```

- `pi(options)`: configures a pi-durable agent once at module scope, returning `{ ask, open, messages, transcript }`. `options` accepts `model` (`'provider/modelId'` such as `'anthropic/claude-opus-4-7'` or `{ provider, modelId }`), `instructions`, `tools` (static or `(ctx) => [...]`, installed as the extension `tools`), `extensions` (static or `(ctx) => [...]`), `agent` (full pi-durable `AgentChange`), `prefix` (`'restate_pi_'` by default), and pi's `Harness.open` options (excluding `registry` and `readOnly`). `models` is optional and defaults to pi-ai's built-in provider registry (`builtinModels()`). Defaults `restartLimit: Infinity` and `afterFailedRun: 'continue'` unless `options.settings` overrides them, keeps each model request alive in `ctx.working`, guards tools against cancellation, and records `model <provider>/<model>` and `tool <name>` spans (composing with any caller-supplied `telemetry`).
- `agent.ask(ctx, message, { requestId? }?)`: runs one retry-safe turn on pi's root conversation (`message` is any pi `UserInput`, `requestId` defaults to `ctx.invocation.id`). On a cancellation `ask` calls `Conversation.abort()` so pi stores its abort and the turn ends cancelled; at an attempt's end it closes the Harness without aborting the conversation so the next attempt resumes it. A turn pi ends unanswered rejects with a `TerminalError` naming pi's reason only (`unanswered: <reason>`).
- `await using session = await agent.open(ctx)`: opens a scoped, Restate-wired `PiSession` (`harness`, `context`, `root()`, `ask()`, `messages()`, `transcript()`, `close()`) with keep-alive, spans, tool guards, and cancellation/attempt-end cleanup active — for multi-turn handlers or direct `Harness`/`Conversation` operations like `root.configure()`, `root.compact()`, `root.reset()`, or `root.fork()`.
- `agent.messages(ctx)` / `agent.transcript(ctx)` (and standalone `messages` / `transcript`): read the root conversation's native `Message[]` or plain `{ role, text }` transcript rows (`[]` before its first turn, without writing on an empty key) through a read-only Harness (`readOnly: true`) and close it, in a handler or a view. Read in a view, which does not wait for a running turn: pi's migrations, which run as its storage opens, apply to the view's session only and are never stored.

## LangGraph

Example: [`basic/langgraph.ts`](../examples/basic/langgraph.ts).

`@restatedev/agents/langgraph` exports four values: `langgraph`, `messages`, `transcript`, and `SqlCheckpointSaver` (plus `LangGraphOptions`, `LangGraphAgent`, `LangGraphSession`, `TranscriptEntry`, `AskOptions`, `OpenOptions`, `CompiledGraphLike`, and `CompilableGraph` types). Tools and nodes defined at module scope read the active invocation's context directly through `restate.ctx`.

```ts
const agent = langgraph(graph);

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
  },
});
```

- `langgraph(graphOrApp, { thread?, serde? }?)`: configures a LangGraph agent once at module scope, returning `{ app, ask, open, messages, transcript, deleteThread }`. If `graphOrApp` is an uncompiled graph (e.g. a `StateGraph`), `langgraph` compiles it with `new SqlCheckpointSaver(undefined, serde)`; if it is already compiled (e.g. `createReactAgent({ llm, tools, checkpointer: new SqlCheckpointSaver() })`), it wraps it directly.
- `agent.ask(ctx, message, { requestId?, thread?, config? }?)`: runs one retry-safe turn, keeping each model request alive in `ctx.working` and recording node, model, and tool spans. `requestId` defaults to `ctx.invocation.id` and `thread` to `options.thread ?? 'main'`. On a retry, `ask` finds its message by id, resumes a cut-off last message (`invoke(null, …)`), or returns the stored answer without running. A new message goes in after an error answer to each tool call a cut-off turn left open. LangGraph's `GraphRecursionError`, `InvalidUpdateError`, `EmptyInputError`, LangChain's `ContextOverflowError`, and any model request refusal carrying an HTTP 4xx status other than 408, 409, 425 and 429 (on itself or along its `cause` chain) are rethrown as a `TerminalError` naming the error or status only.
- `await using session = agent.open(ctx, { thread?, signal?, config? }?)`: opens a scoped, Restate-wired `LangGraphSession` (`app`, `config`, `ask`, `invoke`, `getState`, `close`) with `durability: 'sync'`, `ctx` attached under a private symbol key (never persisted in checkpoints or metadata), `signal` (default `ctx.invocation.cancelSignal`), and step spans that close cleanly when the block exits.
- `agent.messages(ctx, thread?)` / `agent.transcript(ctx, thread?)` (and standalone `messages` / `transcript`): read the thread's latest checkpoint directly from the database in a handler or a view, returning native `BaseMessage[]` or plain `{ role, text }` transcript rows (`[]` for a thread never written) without writing or compiling a graph.
- `agent.deleteThread(ctx, thread?)`: drops all stored checkpoints and pending writes for a thread.
- `new SqlCheckpointSaver(db?, serde?)`: LangGraph checkpointer backed by `ctx.db` (tables `langgraph_checkpoints` and `langgraph_writes`), exported for prebuilt constructors like `createReactAgent` or direct checkpointer calls.

For your own `invoke` or `stream`, open a scoped session:

```ts
await using session = agent.open(ctx);
await session.invoke(input);
```

A tool that awaits a plain `ctx.rpc` outside `ctx.working` lets the invocation suspend on the call; wrap slow work of a tool's own in `ctx.working`.

## OpenCode

Example: [`basic/opencode.ts`](../examples/basic/opencode.ts). Guide: [`docs/integrations/opencode.md`](../../docs/integrations/opencode.md).

`@restatedev/agents/opencode` exports three functions (`opencode`, `messages`, `transcript`) and six types (`OpenCodeOptions`, `OpenCodeAgent`, `OpenCodeSession`, `AskOptions`, `OpenCodeMessage`, `TranscriptEntry`).

```ts
const agent = opencode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: [bookRoomPlugin],
});

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
  },
});
```

- `opencode(options?)`: configures an OpenCode agent once at module scope, returning `{ ask, open, messages, transcript }`.
- `agent.ask(ctx, message, { requestId? }?)`: runs one retry-safe OpenCode turn, keeping each model step and tool run alive in `ctx.working`, booting an embedded OpenCode host over the key's `opencode` database (`ses_main`), sweeping interrupted turns with `SessionRestart` (`maxAttempts: Infinity`), recording model steps and tool calls as `ctx.span`s, and tearing down the host before returning. `requestId` defaults to `ctx.invocation.id` (stored as `msg_${requestId}`). On a cancellation `ask` interrupts the session (or, when the attempt starts cancelled, marks any claimed turn interrupted and releases its claim without asking the model); at an attempt's end it closes the host without interrupting so the next attempt resumes the turn. Failed turns reject with `TerminalError("unanswered: <outcome>")`, with provider details on the step's span.
- `await using session = await agent.open(ctx)`: boots a scoped, Restate-wired `OpenCodeSession` (`session`, `ask`, `messages`, `transcript`, `close`) — for multi-turn handlers that share one booted host or direct access to OpenCode's `Session.Interface`.
- `agent.messages(ctx)` / `agent.transcript(ctx)` (and standalone `messages` / `transcript`): return the session's stored `OpenCodeMessage[]` (`SessionMessage.Info[]`) in ascending order or plain `{ role, text }` transcript rows (`[]` before the first turn, without booting or writing on an empty key), without running `SessionRestart.sweep()`, in a handler or a view. Read in a view, which does not wait for a running turn: OpenCode's migrations, which run as it boots, apply to the view's session only and are never stored.
- Discovery of host config, instructions, skills and auth files is off without `directory`, and OpenCode's environment prompt block is omitted ([what OpenCode is shown of the machine](../../docs/integrations/opencode.md#what-opencode-is-shown-of-the-machine)).
- `directory: (ctx) => string`: the key's directory, an absolute path, where OpenCode's built-in tools (read, write, edit, grep, glob, shell) work; the shell runs as the endpoint's user with the endpoint's environment ([a coding agent](../../docs/integrations/opencode.md#a-coding-agent), example [`basic/opencode-coding.ts`](../examples/basic/opencode-coding.ts)).
- After a crash, OpenCode marks a cut-off tool call interrupted and makes one model request after the resume; whether the model calls the tool again (under a new call id) or answers without knowing the tool's result is the model's choice. Key tool calls by `ctx.invocation.id`, tool name, and explicit effect fields ([tools](../../docs/integrations/opencode.md#tools)).

## Tables

The integrations' tables are in `ctx.db`: `restate_pi_*` (pi's) and `langgraph_checkpoints` and `langgraph_writes` (LangGraph's checkpoints). OpenCode keeps its own tables in a separate named database beside `ctx.db` (`database(ctx.db, 'opencode')`), so your tables in `ctx.db` do not collide with OpenCode's. Give yours other names in `ctx.db`.

## Tests

`pnpm --filter @restatedev/agents test`: for each framework, on scripted models
(`test/fakes/`), turns through retries, crashes, left runs, spans,
cancellation (`test/stop.test.ts`), long tools (`test/tools.test.ts`), and
suspension (`test/suspendable.test.ts`); pi-durable's and LangGraph's
storage suites, plus OpenCode's turn, span and machine-isolation suites; and a
check that each entry reaches only its own framework. `test/slow.ts` (pi),
`test/slow-langgraph.ts` and `test/slow-opencode.ts` are actors whose
model takes `SLOW_SECONDS` (default 75) to answer, with a tool whose call takes
`SLOW_TOOL_SECONDS` (suspending with `SLOW_TOOL_SUSPENDS=1`) or
that works `SLOW_WORK_SECONDS`, for a real server (give `PORT`;
`NO_KEEPALIVE=1` runs pi without model keep-alive).
