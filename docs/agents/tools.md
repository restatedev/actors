# Tools

Tools on an actor run inside a handler attempt: they use idempotency keys to call other services once across retries,
wrap slow local work in `ctx.working`, and watch the framework's abort signal to stop on cancellation. In pi and
LangGraph, they await `ctx.rpc` outside `ctx.working` to suspend.

## What the integration keeps alive

| Framework     | Kept alive by the integration      | Left to the tool's author                                                                        |
| ------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| pi, LangGraph | each model request                 | slow work of the tool's own goes in `ctx.working`; a plain `ctx.rpc` lets the invocation suspend |
| OpenCode      | each model step, and each tool run | nothing                                                                                          |

In pi and LangGraph, a tool that runs slow local work (such as `fetch`, computation, or a timer) outside `ctx.working`
has its attempt shut down and restarted at Restate's inactivity timeout. Wrap slow local work in `ctx.working` and
forward the tool's abort signal:

```ts
const page = await ctx.working(() => fetch(target, { signal }));
const text = await page.text();
```

A plain `ctx.rpc` outside `ctx.working` lets the invocation suspend while the callee runs, holding no process.

## Calling another service

Because a retried attempt starts from the handler's first line, a tool call can run more than once. Build the
`ctx.rpc` idempotency key from the actor's key (`ctx.key`) and the tool call's id (`${ctx.key}:${callId}` in pi,
`${ctx.key}:${toolCall.id}` in LangGraph), never from `ctx.invocation.id`: in both frameworks, a later invocation can
resume a run a killed invocation left, and `ctx.invocation.id` changes while `ctx.key` and the tool call id stay the
same.
Repeating a call with the same idempotency key attaches to the first invocation and returns its result
([calls and sends](../actors/calls-and-sends.md#on-a-retry)), except for a workflow's `run`
([below](#waiting-for-a-person)).

The callee records each transfer once per invocation:

<!-- from: packages/examples/docs/tools-books.ts#books -->

```ts
export const books = restate.actor({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      // The request id is the same on every attempt, so a retry finds this row.
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.invocation.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
  views: {
    // Reads only, beside the handlers: the moves recorded, one per invocation of `transfer`.
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});
```

In pi, read `callId` from the second argument, retrieve `ctx` with `actorContext(context)` from the third argument, and
set `replay: 'safe'` so a cut-off tool call runs again under the same id:

<!-- from: packages/examples/docs/pi-teller.ts#tool -->

```ts
const transfer = defineTool({
  name: 'transfer',
  description: 'Move an amount of money from one account to another.',
  parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
  // A call a crash cut off runs again under the same call id.
  replay: 'safe',
  execute: async (move, { callId }, context) => {
    const ctx = actorContext(context);
    // The actor's key and the call id: the same in every invocation that runs or resumes this call.
    const idempotencyKey = `${ctx.key}:${callId}`;
    const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
    return { output: [{ type: 'text', text: moved }] };
  },
});
```

In LangGraph, read `config.toolCall.id` and retrieve `ctx` with `actorContext(config)`; a retry re-runs the tool call
under that same id:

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

In OpenCode, after a crash, OpenCode marks a cut-off tool call as interrupted and asks the model again, which emits a
new call id if it retries the tool. Build the key from `ctx.invocation.id`, the tool name, and the explicit fields that
identify the effect (rather than `JSON.stringify` of raw model input):

<!-- from: packages/examples/docs/opencode-teller.ts#tool -->

```ts
const transfer = (ctx: restate.ActorContext): Plugin.Plugin => ({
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
          const idempotencyKey = `${ctx.invocation.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
});
```

Keying by effect fields has two trade-offs: two calls to the same tool with identical fields in one invocation
deduplicate to a single effect, and a retry where the model changes the fields produces a second effect. Enforce
idempotency at the callee when an effect must happen once regardless of model arguments.

## Long work

In pi and LangGraph, `ask` keeps each model request alive, not the tool body. Wrap slow local work in `ctx.working` so
Restate does not shut down the attempt at the inactivity timeout
([long work](../actors/long-work.md#what-keeps-an-attempt-alive)), and pass the framework's abort signal so
cancellation stops the work. In OpenCode, the integration keeps both model steps and tool runs alive automatically.

Because the model chooses the URL, these tools fetch only from the hosts listed in `HOSTS`, beside them in the file:

<!-- from: packages/examples/docs/tools-work.ts#pi -->

```ts
const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
    }
    // Keep the attempt alive while the tool does slow work of its own.
    const text = await piActorContext(context).working(async () => {
      const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
      return (await page.text()).slice(0, LIMIT);
    });
    return { output: [{ type: 'text', text }] };
  },
});
```

<!-- from: packages/examples/docs/tools-work.ts#langgraph -->

```ts
const langGraphReadPage = tool(
  async ({ url }, config) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return `Only https pages of ${[...HOSTS].join(', ')}.`;
    }
    // Keep the attempt alive while the tool does slow work of its own.
    return actorContext(config).working(async () => {
      const page = await fetch(target, { signal: config.signal, redirect: 'error' });
      return (await page.text()).slice(0, LIMIT);
    });
  },
  { name: 'read_page', description: 'Read a web page.', schema: z.object({ url: z.string() }) },
);
```

<!-- from: packages/examples/docs/tools-work.ts#opencode -->

```ts
const openCodeReadPage: Plugin.Plugin = {
  id: 'reader.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'read_page',
        description: 'Read a web page.',
        input: z.object({ url: z.string() }),
        options: { codemode: false },
        execute: async ({ url }, { signal }) => {
          const target = URL.parse(url);
          if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
            return { content: `Only https pages of ${[...HOSTS].join(', ')}.` };
          }
          // OpenCode keeps each tool run alive itself.
          const page = await fetch(target, { signal, redirect: 'error' });
          return { content: (await page.text()).slice(0, LIMIT) };
        },
      });
    });
    return () => reg.dispose();
  },
};
```

## Waiting on another service

In pi and LangGraph, awaiting a plain `ctx.rpc` outside `ctx.working` (as `transfer` does) lets Restate suspend the
invocation once the call exceeds the inactivity timeout, holding no process
([long work](../actors/long-work.md#what-suspends)). When the callee answers:

- the next attempt resumes the turn, re-runs the tool call under the same call id, and gets the callee's result via the
  idempotency key;
- the model is not asked again for the reply that emitted the tool call;
- any work the tool performed before its `ctx.rpc` runs again.

To hold the process instead (for instance, so cancelling the turn also cancels the in-flight `ctx.rpc`), wrap the
`ctx.rpc` call in `ctx.working`.

In OpenCode, the integration keeps every tool run alive, so a tool awaiting `ctx.rpc` holds the process and never
suspends. After a crash, `SessionRestart` marks the cut-off tool call as interrupted, appends a synthetic restart
notice, and makes one model request: whether the model calls the tool again (reaching the callee via its key) or
answers without knowing the tool's result is up to the model.

Cancelling a suspended invocation ends the turn, but leaves the call it was suspended on running to completion
([limits](limits.md)).

## Waiting for a person

A tool that waits for human approval awaits another service: a workflow holds a durable promise that a person resolves
by calling `decide`, and the tool calls a shared handler (`decision`) that awaits that promise. Key one approval
workflow per tool call (shown in pi):

<!-- from: packages/examples/docs/tools-approval.ts#approvals -->

```ts
export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    // A workflow declares a `run`; this one is never invoked.
    run: async () => {},
    // Waits for the decision. A shared handler: a call made again with the same key gets the same answer.
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    // A person decides: "approved", or "rejected: <why>".
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});
```

Await `decision` outside `ctx.working` so the turn suspends without holding a process until a supervisor calls
`decide`; the resumed turn repeats the keyed call and receives the decision:

<!-- from: packages/examples/docs/tools-approval.ts#tool -->

```ts
export const requestApproval = defineTool({
  name: 'request_approval',
  description: 'Ask a supervisor to approve a transfer. Returns "approved" or "rejected: <why>".',
  parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
  replay: 'safe',
  execute: async (request, { callId }, context) => {
    const ctx = actorContext(context);
    // One approval per tool call: the same key in every invocation that runs or resumes this call.
    const key = `${ctx.key}:${callId}`;
    const decision = await ctx.rpc(approvals, key, { idempotencyKey: key }).decision(request);
    return { output: [{ type: 'text', text: decision }] };
  },
});
```

Each pending approval appears in Restate's invocations list as an open invocation of `approvals/<key>/decision`, and the
supervisor resolves it by calling `decide` on that key. Never await the workflow's `run` handler from a tool: `run` can
be invoked only once per workflow key, so the resumed turn's call fails with "the workflow method was already invoked"
and hands that error to the model as the tool's output.

```mermaid
sequenceDiagram
    participant A1 as turn, attempt 1
    participant W as approvals/alice:c1
    participant P as the supervisor
    participant A2 as turn, attempt 2
    A1->>W: ctx.rpc: decision(request)
    Note over A1: the invocation suspends, holding no process
    P->>W: decide "approved"
    W-->>A2: the decision starts the next attempt
    A2->>W: decision(request), the same key
    W-->>A2: "approved", at once
    A2->>A2: the tool's result goes to the model
```

- Do not trust the model's word that a transfer was approved. Verify the approval inside the service that moves the
  money (by checking the `approvals` workflow or a token returned by `decide`), and check who is allowed to call
  `decide` for that key.
- Cancelling a turn while it is suspended leaves the approval open: its `decision` call is not cancelled
  ([limits](limits.md#across-the-frameworks)). If a late decision must not take effect, record the cancelled turn and
  check it before acting.
- Use a workflow when the decision outlives the turn and external callers look it up by key. Use an invocation signal
  ([signals](../actors/signals.md)) for events scoped to a single invocation that end with it.
- In OpenCode, tool runs stay alive and do not suspend; after a crash, the resumed turn asks the model again, which may
  answer without calling `request_approval` ([waiting on another service](#waiting-on-another-service)).

## Stopping

Cancellation aborts the signal that the framework passes to the tool. You do not need to forward that signal to
`ctx.rpc` calls, because a cancellation rejects and cancels pending `ctx.rpc` calls
([cancellation](../actors/cancellation.md#how-a-cancellation-reaches-the-handler)).

| Framework | The signal                                        | A tool that ignores it                                                                        |
| --------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| pi        | `context.abortSignal`, the third argument         | Runs to its end, kept alive; then the turn ends cancelled.                                    |
| LangGraph | `signal` of the second argument (`config.signal`) | The turn ends at once; the tool runs on in the process.                                       |
| OpenCode  | `signal` of the second argument (`{ signal }`)    | After OpenCode's ~5 s grace window, the turn ends cancelled; the tool runs on in the process. |

A tool call scheduled after cancellation does not start: pi and OpenCode check the abort signal before each tool, and in
LangGraph `actorContext(config)` throws once `config.signal` has aborted.

## A tool that throws

- **pi:** catches any error thrown by `execute`, records an error tool result containing the error's message for the
  model, and continues the run. Even a `TerminalError` becomes an error result for the model rather than ending the
  turn or the invocation or reaching Restate. A tool can also return a result with `isError: true` and its own text.
- **LangGraph:** `ToolNode` catches tool errors by default (`handleToolErrors`), returns a `ToolMessage` with status
  `error` containing the error message and a prompt to fix the mistake, and continues the run, as LangGraph does on any
  host. The tool's span ends with the error.
- **OpenCode:** catches any error thrown by a tool, records an error tool result for the model, marks the tool span
  with the error, and continues the run.

## Where the frameworks differ

In all three frameworks, each tool call opens a `tool <name>` span with the tool's own calls and commits beside it. For
how each framework handles a tool call cut off by a crash, see [turns](turns.md#where-the-frameworks-differ).

|                    | pi                                                                           | LangGraph                                               | OpenCode                                                                                       |
| ------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Kept alive         | each model request; put slow tool work in `ctx.working`                      | each model request; put slow tool work in `ctx.working` | each model step and each tool run                                                              |
| Suspension         | plain `ctx.rpc` outside `ctx.working` suspends                               | plain `ctx.rpc` outside `ctx.working` suspends          | tool runs stay alive; no suspension during tool runs                                           |
| The call id        | `callId` of the second argument                                              | `toolCall.id` of the second argument                    | new id if the model retries on resume; key by invocation, tool name and explicit effect fields |
| The tool's `ctx`   | `actorContext(context)` from the third argument (or `tools: (ctx) => [...]`) | `actorContext(config)` from the second argument         | `plugins: (ctx) => [...]`                                                                      |
| A tool that throws | an error result the model sees, a `TerminalError` included                   | `ToolNode`'s error message the model sees               | an error result the model sees                                                                 |

## Exactly

- [U-1 to U-5, U-7, U-9, U-10](../semantics.md#5-suspension-in-a-turn): what keeps a turn alive and when it suspends.
- [C-4, C-5, C-6, C-7, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): tool cancellation.
- [T-14](../semantics.md#pi), [T-23](../semantics.md#langgraph), [T-41, T-48](../semantics.md#opencode): tool calls cut
  off by a crash.
- [T-39, T-40, T-47](../semantics.md#3-turn): tool call spans.
- [A-32](../semantics.md#authors-and-model-providers): tool authors supply idempotency keys.
- [A-9](../semantics.md#restate): a workflow's `run` cannot be called again by key.
- [S-25, S-27, S-28](../semantics.md#suspension), [S-29](../semantics.md#calls-and-sends-across-attempts): suspension
  and keyed calls.
