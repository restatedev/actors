# Agents on actors

`@restatedev/agents` runs three agent frameworks on actors — pi, LangGraph, and OpenCode — storing each conversation in
the key's database. A turn in each framework is one `ask` call in a handler, as shown in [pi](../integrations/pi.md),
[LangGraph](../integrations/langgraph.md), and [OpenCode](../integrations/opencode.md):

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => agent.ask(ctx, message),
```

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => agent.ask(ctx, message),
```

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => agent.ask(ctx, message),
```

## The layers

```mermaid
flowchart TD
    H["your handler<br/>chat, history"]
    F["the integration<br/>ask, transcript, messages"]
    W["the framework<br/>pi-durable, LangGraph, OpenCode"]
    P["the storage<br/>pi SqliteStorage, SqlCheckpointSaver, OpenCode SqlClient"]
    S["@restatedev/actors<br/>ctx.db, ctx.invocation, ctx.working"]
    R["Restate<br/>one handler per key, retries, suspension, cancellation"]
    H --> F --> W --> P --> S --> R
```

- **Your handler:** a handler on a `restate.actor`. It decides what a turn is asked, which tools the agent has, what
  the caller receives, and who may call it.
- **The integration:** `pi`, `messages`, and `transcript` from `@restatedev/agents/pi`;
  `langgraph`, `messages`, `transcript`, and `SqlCheckpointSaver` from `@restatedev/agents/langgraph`; and
  `opencode`, `messages`, and `transcript` from `@restatedev/agents/opencode`. Each connects its framework to the key's
  database and provides retry-safe turns under a request id (default `ctx.invocation.id`), history reads, keep-alive,
  cancellation handling, and UI spans.
- **The framework:** runs the model and tools, storing the conversation in its own tables and format. Use the
  framework's own API for tools, models, and anything beyond a single turn.
- **`@restatedev/actors`:** gives each key its own SQLite database (`ctx.db`) and runs handlers without replay, so a
  retried attempt starts from its first line against the committed database
  ([the mental model](../start/mental-model.md#invocation-and-attempt)). It also provides `ctx.invocation`,
  `ctx.working` for keep-alive ([long work](../actors/long-work.md)), and cancellation
  ([cancellation](../actors/cancellation.md)).
- **Restate:** runs one handler invocation per key at a time, retries an invocation whose attempt died, suspends
  waiting invocations, cancels invocations, and deduplicates calls by idempotency key.

## Choosing the key

The key is the unit of conversation, storage, and queueing: Restate runs one turn at a time per key.

| The product                | The key       | So                                                            |
| -------------------------- | ------------- | ------------------------------------------------------------- |
| a user with many chats     | the chat's id | a slow turn or a waiting approval in one chat blocks no other |
| one assistant per user     | the user's id | one memory, one turn at a time                                |
| a case, ticket or incident | the case's id | the people on the case share one conversation                 |

LangGraph can store multiple threads in one key's database, but those threads still share the key's queue; use separate
keys for conversations that must run concurrently. Restate routes by key and checks no caller, so decide who
may call each key in your backend ([clients](../applications/clients.md)).

## A waiting turn holds the key

```mermaid
sequenceDiagram
    participant U as client
    participant K as assistant/alice
    participant A as turn A
    participant V as a view of alice
    participant W as approvals/req-42
    U->>K: chat (turn A)
    K->>A: run turn A
    A->>W: ctx.rpc: the decision
    Note over A,K: turn A suspends: no process held, alice still held
    U->>K: chat (turn B): waits behind turn A
    U->>V: progress: answered at once
    U->>W: decide "approved"
    W-->>A: the decision starts turn A's next attempt
    A-->>U: turn A answers, and alice is free
    K->>K: turn B runs
```

- Put whatever a waiting turn awaits on another target — a workflow, another key, or another service
  ([tools](tools.md#waiting-for-a-person)). A handler on the same key waits in the queue behind the suspended turn.
- Implement a Stop button as a view so it runs beside the turn ([turns](turns.md#stopping-a-turn)).
- Read the key's history in a view, which runs immediately; a handler waits until the turn ends
  ([conversations](conversations.md)).

## What this package does not give

- **No agent of its own.** The agent belongs to the framework: its loop, its tools, and its model providers.
- **No shared storage format.** `messages` returns each framework's native type: pi's `Message`, LangChain's
  `BaseMessage`, or OpenCode's `OpenCodeMessage` (`transcript` returns plain `{ role, text }` summary rows when you
  only need a readable history).
- **No steering.** You cannot inject a message into a running turn: each invocation runs one turn, and a second message
  to the same key waits in the queue until the first turn finishes. You can cancel a running turn.

## Pages

- [Conversations](conversations.md): what each framework stores, how to read history, and what a conversation is not.
- [Turns](turns.md): what a turn is, how it ends, how to stop one, and where the frameworks differ.
- [Tools](tools.md): idempotency keys, long work, waiting on services or people, and cancellation.
- [Limits](limits.md): known limits and how to handle each today.
- [pi](../integrations/pi.md), [LangGraph](../integrations/langgraph.md), [OpenCode](../integrations/opencode.md):
  install, configure, turns, history, tools, and exports.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turn and history rules.
- [A-32](../semantics.md#authors-and-model-providers): what the package assumes of you (the author).
- [A-1](../semantics.md#restate): one exclusive invocation per key at a time; [S-25](../semantics.md#suspension): when
  an invocation suspends.
