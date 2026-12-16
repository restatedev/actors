# LangGraph

Run a LangGraph app on an actor with `langgraph`, `actorContext`, and `messages`. The code
on this page comes from
[`packages/examples/docs/langgraph-teller.ts`](../../packages/examples/docs/langgraph-teller.ts), whose top comment
lists the commands to run it. Once it runs and is registered:

```sh
curl localhost:8080/langgraph_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/langgraph_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

Install `@restatedev/agents` with `@restatedev/actors` and LangGraph's packages:

```sh
npm install @restatedev/agents @restatedev/actors @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Install your model provider package (this example uses `@langchain/openai`) and `zod` for tool schemas:
`npm install @langchain/openai zod`. You do not need pi's or OpenCode's packages: each framework is an optional peer
dependency of `@restatedev/agents`.

Run Restate from its actor image and register the service as shown in [your first actor](../start/first-actor.md#run-it).

## The model's key

LangChain model classes read their API key from the environment of the actor process, not from Restate (`ChatOpenAI`
reads `OPENAI_API_KEY`). Set the variable when starting the service:

```sh
OPENAI_API_KEY=… node docs/langgraph-teller.ts    # from packages/examples
```

An invalid key fails the model request with an HTTP 401 refusal, which ends the invocation with a `TerminalError`
("request refused (401)") that Restate does not retry. The provider's error message is recorded on the model request
span in Restate's UI ([when things go wrong](#when-things-go-wrong)).

## Define the tools and the graph

Define tools and compile the graph once at module scope. Inside a tool or node, read the current invocation's
`ActorContext` from the run config with `actorContext(config)`:

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = tool(
  async (move, config) => {
    const ctx = actorContext(config);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    // The actor's key and the call id: the same in every invocation that runs or resumes this call.
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);
```

Wrap the graph once with `langgraph(graph)` (which compiles an uncompiled `StateGraph` with `new SqlCheckpointSaver()`,
or wraps an already-compiled app such as `createReactAgent({ llm, tools, checkpointer: new SqlCheckpointSaver() })`):

<!-- from: packages/examples/docs/langgraph-teller.ts#app -->

```ts
const tools = [transfer];
const modelWithTools = model.bindTools(tools);
const graph = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }) => ({ messages: [await modelWithTools.invoke(thread)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model');

const agent = langgraph(graph);
```

- A single `agent` serves all concurrent invocations across all keys. At run time, `agent.ask` (and `agent.open`)
  passes `ctx` through LangGraph's run config so `SqlCheckpointSaver` reads and writes that invocation's `ctx.db` and
  `actorContext(config)` returns that invocation's `ctx` in any tool, node, or subgraph (throwing if `config.signal`
  has aborted). Nothing from `ctx` is persisted in checkpoint data or metadata.
- Checkpoints live in `ctx.db` in the tables `langgraph_checkpoints` and `langgraph_writes`, created on first write in
  a handler. Every checkpoint is kept, each with the full graph state at that step; call
  `agent.deleteThread(ctx, threadId?)` to drop a thread when it is no longer needed
  ([limits](../agents/limits.md#langgraph)).

## A turn

Run a turn in a handler with `agent.ask`:

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => agent.ask(ctx, message),
```

`agent.ask(ctx, message, options?)` opens a scoped session (`durability: 'sync'`, the invocation context,
`ctx.invocation.cancelSignal`, and step spans that keep each model request alive in `ctx.working`), runs the graph, and
cleans up spans on exit. It sets the `HumanMessage` id to the request id and returns the text of the run's final
message. On retry, `ask` locates that `HumanMessage` in the thread: if the run finished, it returns the stored answer
without invoking the graph; if the run was cut off, it resumes from the last committed checkpoint.

- **UI spans:** on the invocation's timeline in Restate's UI, each node execution appears as `node <name>`
  (`node model`, `node tools`), each model request as `model <provider>/<model name>` (`model openai/gpt-6-sol`, using
  the names reported to LangChain), and each tool call as `tool <name>` (`tool transfer`). Each span covers the step's
  duration, and a failing step ends its span with the error message (truncated to 1000 characters).
- **Side-by-side layout:** LangChain callbacks open the spans without running the step inside them, so spans sit side
  by side and tool actions (service calls, database commits) and LangGraph checkpoint commits appear beside them. A
  span left open when an attempt ends (on suspension or crash) has no end in that attempt; the next attempt opens a new
  span when it re-runs the step. Spans are observational only and do not alter requests or commits.

A turn with a scripted model that makes a model request, runs a tool that calls another actor, makes a second request,
runs two tools at once, and makes a last request:

![The timeline of an invocation of planner/chat with one attempt: the spans node model and model scripted/planner, node tools and tool check_stock with its call to stock/count, node model again, node tools with tool quote and tool reserve side by side, and a last node model, each node with its commits](../images/ui-langgraph-turn-timeline.png)

### The request id

`agent.ask(ctx, message, { requestId, thread, config })` assigns `requestId` (default `ctx.invocation.id`) to the
`HumanMessage` on `thread` (default `'main'`, or the default set on `langgraph(graph, { thread })`). Because
`ctx.invocation.id` stays constant across attempts, a retry finds the message stored by the earlier attempt instead of
inserting a duplicate.

One id identifies one turn within an attempt, the retry across attempts, and the same answer across invocations
([turns](../agents/turns.md#what-a-turn-is)). In LangGraph:

- A retry — or another invocation calling `ask` with the same id — resumes a cut-off run of the thread's last message
  from its pending steps.
- `ask` delimits turns by human messages: if a graph node adds a `HumanMessage` during a run, a crash after that node
  will not resume the run.
- Once a new message follows a run that never finished (because it was cancelled or left by an invocation that was never retried), calling
  `ask` with the earlier request id returns the last message before the new one, which is not an answer: either the
  user message itself or the synthetic error answer to its open tool call ([limits](../agents/limits.md#langgraph)).

Pass a caller-supplied id with the message to deduplicate across invocations:

<!-- from: packages/examples/docs/langgraph-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first run, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) => agent.ask(ctx, message, { requestId: id }),
```

Sending the same request twice returns the same text both times, and the second invocation makes no model request and
no transfer:

```sh
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

To run two turns in one invocation, give the second `ask` its own deterministic id:

<!-- from: packages/examples/docs/langgraph-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  const answer = await agent.ask(ctx, message);
  const check = await agent.ask(ctx, 'In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.invocation.id}:check`,
  });
  return { answer, check };
},
```

If the process crashes during the second turn, the retry gets the stored answer from the first `ask` and resumes the
second. Never generate `requestId` randomly inside the handler: a retry will not find the earlier message, so it
inserts an error answer for the cut-off run's open tool calls and submits the message a second time, running tool calls
in both turns.

Run `ask` calls on a thread sequentially. `ask` does not queue concurrent calls (`Promise.all`): two concurrent calls
branch from the same checkpoint like two concurrent `invoke` calls on any host. Each returns its answer, but the thread
history keeps only the run that writes its checkpoint last; the other's message and answer are not in it.

## History in a view

Read the thread's messages in a view or handler with `messages`:

<!-- from: packages/examples/docs/langgraph-teller.ts#history -->

```ts
history: async (ctx) =>
  (await agent.messages(ctx)).flatMap((m) => {
    if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
    // The tools' results are left out.
    if (!AIMessage.isInstance(m)) return [];
    const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
    // One that only calls tools often has no text: its calls are its rows.
    if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
    return rows;
  }),
```

`agent.messages(ctx, thread?)` (or standalone `messages(ctx, thread?)`, which also accepts `ctx.db`) reads the thread's
latest checkpoint directly from the database without compiling a graph and returns its `messages` channel (`[]` for an
unwritten thread). Because it writes nothing, it works in both handlers and views; in a view, it runs immediately beside
a running turn and sees the checkpoint committed when the view started ([views](../actors/views.md#what-a-view-sees)).

## Tools

- **Actor context:** a tool defined at module scope retrieves its invocation's `ActorContext` via
  `actorContext(config)` from the second argument LangGraph passes to every tool and node.
- **Keep-alive and suspension:** `agent.ask` and `agent.open` keep each model request alive in `ctx.working`, not the
  tool body. Wrap slow local tool work (`fetch`, computation, timers) in `ctx.working` so Restate does not restart the
  attempt at the inactivity timeout; await a plain `ctx.rpc` outside `ctx.working` so the invocation can suspend while
  the callee runs ([tools](../agents/tools.md)).
- **Abort signal:** `ctx.invocation.cancelSignal` is forwarded to the tool as `config.signal`.
- **Idempotency key:** build the key from the actor's key and the tool call's id,
  never from `ctx.invocation.id`. Because the call id is persisted in the stored AI message, a run resumed by a retry
  or by a later invocation (calling `ask` with the same request id) re-runs the tool call under the same id, and model
  providers assign a distinct id to each call in a thread (A-49). Including `ctx.invocation.id` in the key would
  produce a different key when resumed by another invocation and invoke the callee twice.
- **Already-answered calls:** `ToolNode` skips any tool call whose id is already answered by a `ToolMessage` in the
  thread, including if a model repeats an id after a cut-off call's synthetic error answer.

## When things go wrong

- **The attempt dies during a model request.** The retry resumes from the last committed checkpoint and repeats the
  model request, with no retry limit imposed by this package. Already-stored model replies are not requested again.
- **The attempt dies during a tool call.** Unless the tool's result was already committed, the retry re-runs the tool
  call under the same tool call id, so its idempotency key attaches to the original callee invocation.
- **A model request is refused (4xx) or LangGraph raises a terminal graph error.** A model error carrying an HTTP 4xx
  status other than 408, 409, 425, or 429 (on the error or its `cause` chain, such as a bad request, invalid key, or
  missing model), LangChain's `ContextOverflowError`, or LangGraph's `GraphRecursionError`, `InvalidUpdateError`, or
  `EmptyInputError` ends the invocation with a `TerminalError` naming only the error or status (such as
  "request refused (401)"). Restate does not retry it. A 4xx error thrown by a tool or node is not treated as a model
  refusal and remains retryable. The provider's message is recorded on the step span in Restate's UI (truncated to 1000
  characters), and the unanswered user message stays in the thread ahead of the next turn's message.
- **A model request fails otherwise.** An HTTP 5xx, 408, 409, 425, or 429, or any error with no status (such as a network
  error or a timeout), is retryable: the attempt fails, Restate retries the invocation under its retry policy, and the retry resumes the run.
  The provider's message is recorded on the model request span. pi ends the turn on any model error
  after its own retries ([limits](../agents/limits.md)).
- **The invocation is cancelled.** The run rejects immediately, the invocation ends with `CancelledError`, and the
  in-flight model request or tool span and its enclosing node span end as `aborted`. If cancelled during a model
  request, the step is not saved and the thread ends with the unanswered user message; if cancelled during a tool call,
  the thread holds the model's reply with its unanswered tool call (see next bullet). A tool that ignores `config.signal`
  continues running in the process after the invocation ends. When no call is pending at cancellation, the first
  `ctx.rpc` a tool makes after cancellation rejects before issuing, whereas a second `ctx.rpc` made after catching that
  rejection still issues the call and leaves the callee running after the turn has ended cancelled (S-19): check `config.signal?.aborted` before making a call that must not run after cancellation.
- **A turn left with open tool calls** (cancelled during a tool call, or never retried). Before inserting
  the next turn's user message, `ask` appends one `ToolMessage` per open call with status `error` and content "This tool call was
  cancelled before it finished." so the model provider accepts the thread. That message reflects only the conversation
  state: the callee may still have completed its work.

See [turns](../agents/turns.md) for a comparison with pi and OpenCode.

## Exports

| Name                              | What it is                                                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `langgraph(graphOrApp, options?)` | Configure a LangGraph agent once at module scope (auto-compiles uncompiled graphs with `SqlCheckpointSaver`), returning `{ app, ask, open, messages, deleteThread }`. |
| `actorContext(config)`            | The current invocation's `ActorContext`, read from a tool's or node's run config.                                                                                     |
| `messages(ctxOrDb, thread?)`      | The thread's stored messages in a handler or a view; `[]` for a thread never written.                                                                                 |
| `SqlCheckpointSaver(db?, serde?)` | LangGraph checkpointer reading `ctx.db` from the run config (for prebuilt constructors like `createReactAgent` or direct database calls).                             |

## Your own invoke

For extra LangGraph config on a standard turn (such as `recursionLimit` or `context`), pass `config` to
`agent.ask(ctx, message, { config: { recursionLimit: 6 } })`. For a custom `invoke` or `stream` run, open a scoped
session with `await using session = agent.open(ctx, { thread?, signal?, config? })` so model requests stay alive in
`ctx.working`, `signal` defaults to `ctx.invocation.cancelSignal`, and step spans close cleanly when the block exits:

<!-- from: packages/examples/docs/langgraph-teller.ts#invoke -->

```ts
chatInSixSteps: async (ctx, message: string) => {
  await using session = agent.open(ctx, { config: { recursionLimit: 6 } });
  const state = await session.getState();
  const said: BaseMessage[] = state.values.messages ?? [];
  const found = said.some((m) => m.id === ctx.invocation.id);
  // A retry of a run that finished: its answer.
  if (found && state.tasks.length === 0) return said.at(-1)!.text;
  // A retry of a run cut off resumes it (null); a new message has the invocation id as its id.
  const input = found ? null : { messages: [new HumanMessage({ id: ctx.invocation.id, content: message })] };
  const result = await session.invoke(input);
  return result.messages.at(-1)!.text;
},
```

`agent.open(ctx)` builds `session.config` (thread, `ctx` for `SqlCheckpointSaver` and `actorContext(config)`,
`durability: 'sync'`, `signal`, and step spans), exposes `session.invoke`, `session.getState`, `session.ask`, and
`session.app` (for `session.app.stream(input, session.config)`), and disposes the span handler automatically via
`await using`. Assign the request id to the `HumanMessage` and pass `null` when resuming on retry so you do not start a
second run. Unlike `ask`, this snippet does not close open tool calls left by an earlier cancelled or killed turn; your
own `invoke` must prepend an error `ToolMessage` for each open call ahead of the new message, as `ask` does.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turns and `messages()`.
- [T-21 to T-26](../semantics.md#langgraph): `ask`, retries, errors, open tool calls, and `messages()`.
- [T-40](../semantics.md#langgraph): turn spans.
- [C-2, C-5, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): LangGraph cancellation.
- [U-2, U-4, U-5](../semantics.md#5-suspension-in-a-turn): suspension in a LangGraph tool.
- [T-21, T-24, T-26](../semantics.md#7-known-limits-and-open-decisions): known limits.
