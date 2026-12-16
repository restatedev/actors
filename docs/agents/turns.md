# Turns

A turn is one call to `ask`: it stores the user's message, runs the agent framework until the model answers, and
returns the answer's text. Across attempts and frameworks, a turn ends in one of four ways: answered, retried after an
attempt dies, cancelled, or failed by the model.

## What a turn is

- **Named by a request id.** `ask(..., { requestId })` stores the message under `requestId` (default
  `ctx.invocation.id`, which stays constant across every attempt of the invocation). On retry, `ask` finds the stored
  message and resumes or awaits its run instead of submitting the message twice. That is why a turn needs an id at
  all. pi submits the message under `requestId`, LangGraph sets it as the `HumanMessage` id, and OpenCode stores it as
  `msg_${requestId}`.
- **One id, one turn.** Within one attempt, a second `ask` with the same id returns the first turn's answer without
  storing the new message; pass a distinct `requestId` to run a second turn in the same invocation. Across attempts, the
  same id resumes the turn. Across invocations, an id already in the conversation returns that turn's stored answer, so
  a caller-supplied id makes a message idempotent ([pi](../integrations/pi.md#the-request-id),
  [LangGraph](../integrations/langgraph.md#the-request-id), and [OpenCode](../integrations/opencode.md#the-request-id)
  show the three scopes and an example with two turns). Never generate `requestId` randomly inside the handler: a
  retry would generate a new id and run a second turn for the same message.
- **One at a time per key.** Restate runs one handler invocation per key at a time, so a second message waits in the
  key's queue until the first turn (including its retries) finishes. Views run beside the turn. Within a single
  invocation, await each `ask` before calling the next: pi does not support two writing Harnesses on one storage at
  once ([pi](../integrations/pi.md#the-request-id)), LangGraph runs concurrent `ask` calls on one thread as two
  parallel runs ([LangGraph](../integrations/langgraph.md#the-request-id)), and OpenCode boots two hosts against one
  database ([OpenCode](../integrations/opencode.md#the-request-id)).
- **One conversation per key.** Each key holds pi's root conversation, LangGraph's thread (`thread`, default `main`),
  or OpenCode's session (`ses_main` in the key's `opencode` database). Each turn sees earlier turns as stored by the
  framework, and in pi also the agent configuration created on the first turn
  ([pi](../integrations/pi.md#the-agent-of-a-conversation)). Use separate keys for separate conversations.

Any handler on the key — including pi's and OpenCode's `history` — waits while a turn runs or is suspended. Views do
not wait, and LangGraph's `history` can run in a view. Record turns in your own table to list or cancel them from views
while a turn runs:

<!-- from: packages/examples/docs/turns-stop.ts#actor -->

```ts
const assistant = restate.actor({
  name: 'assistant',
  schema: ['CREATE TABLE turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)'],
  handlers: {
    chat: async (ctx, message: string) => {
      // Under the invocation id, the same on every attempt: a retry finds the row, and a view sees it at once.
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.invocation.id, message]);
      const answer = await ask(ctx, options, message);
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.invocation.id]);
      return answer;
    },
  },
  views: {
    // A view runs beside the turn; a handler (pi's `messages()` is read in one) waits for it.
    turns: (ctx) => ctx.db.query('SELECT id, message, answer FROM turns ORDER BY rowid'),
    // Only a turn of this key that has no answer yet: not any invocation id a caller names.
    stop: async (ctx, id: string) => {
      const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
      if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
      ctx.cancel(id);
    },
  },
});
```

`turns` lists the key's turns while one runs, and `stop` cancels an open turn ([stopping a turn](#stopping-a-turn)). A
cancelled or failed turn keeps its row with no answer.

## How a turn ends

- **Answered.** The caller receives the answer's text. The conversation holds the user message, any tool calls and
  their results, and the assistant reply.
- **The attempt dies** (the process crashes, or Restate shuts the attempt down). Restate retries the invocation; the
  new attempt finds the stored message, resumes from the last committed step, and returns the turn's answer. Stored
  model replies are not requested again, and cut-off model requests or tool calls follow the table in
  [where the frameworks differ](#where-the-frameworks-differ).
- **Cancelled.** The in-flight model request or tool call stops, and the invocation ends with `CancelledError` (the
  caller receives `[409] Cancelled`). The conversation retains the unanswered user message, which precedes the next
  turn's message on the next model request.
  - If cancellation arrives after `ask` has returned, `ctx.invocation.cancelSignal` aborts and the handler's next
    `ctx.rpc` or signal read rejects, while `ctx.db` calls still succeed. Returning a value answers the caller;
    throwing ends the invocation as cancelled.
  - A tool that ignores the framework's abort signal continues running ([tools](tools.md#stopping)).
  - Cancelling an invocation that is suspended on a tool's `ctx.rpc` ends the turn, but does not cancel that underlying
    call ([cancellation](../actors/cancellation.md#a-cancellation-of-a-suspended-invocation)).
- **The model fails.** Once the framework gives up (see table below), `ask` rejects with a `TerminalError` that Restate
  does not retry; LangGraph leaves non-refusal failures to Restate's retries, which resume the run. The `TerminalError`
  carries only a short reason (`unanswered: model_error`, `request refused (401)`, `unanswered: failed`), keeping the
  provider's raw error message (which may echo prompt contents) on the model span in Restate's UI.
- **Left unfinished** (when an invocation is killed and never retried). On the next message, pi and
  OpenCode finish the interrupted run first, while LangGraph closes its open tool calls with an error message (see
  table below). A cancelled turn is not resumed on the next message unless an earlier `ctx.rpc` or signal read in the
  handler rejected before `ask` could run ([stopping a turn](#stopping-a-turn)).

## Stopping a turn

Stop a running turn by cancelling its invocation from a view such as `stop` above, which runs beside the turn instead
of waiting behind it in the key's queue:

```mermaid
sequenceDiagram
    participant U as client
    participant R as Restate
    participant V as view stop
    participant A as chat
    U->>R: assistant/alice/chat/send
    R-->>U: {"invocationId": "inv_1"}
    R->>A: run the turn
    U->>R: assistant/alice/stop "inv_1"
    R->>V: run beside the turn
    V->>V: inv_1 is a turn of alice with no answer
    V->>R: ctx.cancel("inv_1")
    R->>A: cancellation: the model request or tool in flight stops
    A-->>R: CancelledError (409)
```

- Obtain the invocation id by starting `chat` with Restate's `/send` endpoint or by reading the `turns` view. `stop`
  takes that `ctx.invocation.id` ([cancellation](../actors/cancellation.md#example)).
- Because `ctx.cancel` can cancel any invocation on Restate, `stop` verifies first that the id belongs to an
  unanswered turn of its key. Enforce per-user access in your backend as well ([clients](../applications/clients.md)).
- When a turn may be cancelled while suspended, call `ask` before any `ctx.rpc` or signal read in the handler: `ctx.db`
  calls (like `chat`'s `INSERT` above) never fail on cancellation, so `ask` still runs and records the abort, whereas
  an earlier `ctx.rpc` rejects and prevents `ask` from running ([limits](limits.md#pi)).
- Cancellation can arrive just as the turn commits its answer. Check the invocation's outcome via `attach` rather than
  assuming the stop request won the race.
- A kill terminates the invocation immediately without running cancellation logic, leaving the turn unfinished
  ([how a turn ends](#how-a-turn-ends)).

## Where the frameworks differ

See [tools](tools.md#where-the-frameworks-differ) for how tool calls differ across frameworks.

|                                 | pi                                                                                                                                                                  | LangGraph                                                                                 | OpenCode                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A model request cut off         | requested again; counts with model errors, the 4th failure ends the turn unanswered                                                                                 | requested again, no limit                                                                 | requested again via `SessionRestart`, no limit (`maxAttempts: Infinity`)                                                |
| A tool call cut off             | runs again, same call id, if `replay: 'safe'`; otherwise answered "interrupted"                                                                                     | runs again, same call id                                                                  | marked interrupted; model asked again with restart notice (new call id if re-called; model may answer without retrying) |
| A model request fails           | `TerminalError` after pi's retries                                                                                                                                  | `TerminalError` if refused (a 4xx other than 408, 409, 425, 429); else retried by Restate | `TerminalError` (`unanswered: failed`) after OpenCode's retries (up to 10 per step)                                     |
| A turn a killed invocation left | finished when the next message arrives (rerunning `replay: 'safe'` tools); if it fails on a model error, the next message still runs (`afterFailedRun: 'continue'`) | its open tool calls answered with an error message                                        | resumed by `SessionRestart` before the next message is answered                                                         |

## A turn cut off in a tool call, and resumed

```mermaid
sequenceDiagram
    participant C as caller
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    participant M as model
    participant B as books
    C->>R: chat "move 5 from 1 to 2"
    R->>A1: run chat
    A1->>A1: ask stores the message under its request id
    A1->>M: model request
    M-->>A1: tool call transfer, call id c1
    A1->>A1: the reply is stored
    A1->>B: transfer, key = ctx.key + c1
    Note over A1: the process crashes
    R->>A2: retry chat
    A2->>A2: ask finds the message, resumes the run
    A2->>B: transfer again, same key
    B-->>A2: the first invocation's result
    A2->>M: model request with the tool's result
    M-->>A2: answer
    A2-->>R: answer
    R-->>C: answer
```

In pi and LangGraph, the model reply that requested the tool call is already stored, so attempt 2 re-runs the tool call
with the same call id and `books` executes the transfer once ([tools](tools.md)). In OpenCode, attempt 2 marks the
cut-off tool call as interrupted and makes one model request after the resume; whether the model calls `books` again
(reaching the same callee invocation via its effect-field idempotency key) or answers without knowing the tool's
result is up to the model ([OpenCode](../integrations/opencode.md#tools)).

Attempt 2 in OpenCode:

```mermaid
sequenceDiagram
    participant A2 as attempt 2
    participant OC as OpenCode session
    participant M as model
    participant B as books
    A2->>OC: SessionRestart: mark the cut-off call interrupted, add a restart notice
    A2->>M: model request
    alt the model calls the tool again
        M-->>A2: tool call, with a new call id
        A2->>B: transfer, keyed by the effect's fields
        B-->>A2: the first invocation's result
    else the model answers
        M-->>A2: an answer that does not know the tool's result
    end
```

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turn rules; [T-3](../semantics.md#turns): one request id per turn.
- [T-11 to T-15](../semantics.md#pi), [T-21 to T-26](../semantics.md#langgraph),
  [T-41 to T-48](../semantics.md#opencode): retries and failures per framework.
- [C-1, C-2, C-4 to C-10, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): turn cancellation.
- [U-1 to U-5, U-7, U-9, U-10](../semantics.md#5-suspension-in-a-turn): suspension during a turn.
- [T-13, T-24, T-47, U-10, S-24](../semantics.md#7-known-limits-and-open-decisions): known limits.
