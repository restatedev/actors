# Conversations

A conversation is what an agent framework stores in a key's database: user messages, model replies, tool calls, tool
results, and framework state. Each integration stores and returns the framework's native records without converting
them.

## Where each framework keeps it

```mermaid
flowchart TB
    Key["key assistant/alice"] --> DB[("ctx.db")]
    Key --> Named[("database(ctx.db, 'opencode')")]
    DB --> App["your tables (schema)"]
    DB --> Pi["pi: restate_pi_… tables"]
    DB --> LG["LangGraph: langgraph_checkpoints, langgraph_writes"]
    Named --> OC["OpenCode: its migrations, session ses_main"]
```

|           | Stored in                                             | One conversation is          | `messages` returns          | History read in     |
| --------- | ----------------------------------------------------- | ---------------------------- | --------------------------- | ------------------- |
| pi        | `ctx.db`, tables `restate_pi_…`                       | pi's root conversation       | pi's `Message[]`            | a handler           |
| LangGraph | `ctx.db`, `langgraph_checkpoints`, `langgraph_writes` | a thread (`main` by default) | LangChain's `BaseMessage[]` | a handler or a view |
| OpenCode  | its own database beside `ctx.db`, `opencode`          | the session `ses_main`       | `OpenCodeMessage[]`         | a handler           |

- In pi and OpenCode, `messages` and `transcript` open the framework's storage and run its migrations, which a view's
  read-only database refuses. Call them in a handler, which waits while a turn on that key runs or is suspended.
- In LangGraph, `agent.messages(ctx)` and `agent.transcript(ctx)` (or standalone `messages` / `transcript`) read the
  thread's latest checkpoint without writing, so they work in a view beside a running turn. Because each step commits
  before the next starts, a view sees tool calls and their results as they land.
- All three integrations also provide `transcript` alongside `messages` for plain `{ role, text }` summary rows (`user`,
  `assistant`, `tool call`) when you do not need the framework's native message objects.
- To show progress for a running pi or OpenCode turn, record what you need in your own table from the handler and read
  that table in a view ([turns](turns.md#what-a-turn-is)).

## Across turns

```mermaid
sequenceDiagram
    participant C as caller
    participant H as chat
    participant DB as alice's database
    C->>H: turn 1: "Move 50 from 1 to 2"
    H->>DB: the message, the tool call, its result, the reply
    H-->>C: "Moved 50."
    C->>H: turn 2: "What did I just move?"
    H->>DB: reads turn 1, stores the message and the reply
    H-->>C: "50, from account 1 to account 2."
```

A turn may make several model requests and tool calls before answering; `ask` returns the final answer's text, while
the conversation retains all intermediate steps.

## What a conversation is not

- **Not the record of what happened.** A tool result in the conversation records what the model saw, not what committed
  externally. If a crash happens after a tool's call completes at the callee but before the tool result is stored, the
  call remains open in the conversation (and LangGraph answers it with an error message before the next turn:
  [limits](limits.md#langgraph)). Store authoritative state in the callee's own tables and read it there.
- **Not your settings.** Store user limits and preferences that your code enforces in your own tables: compaction can
  summarize away old messages, and trimming a thread drops them.
- **Not an audit log.** pi compacts long conversations, and LangGraph's `deleteThread` deletes a thread's rows. Write
  audit records to your own tables as events happen.
- **Not the turn's status.** A cancelled, failed, or killed turn leaves the conversation ending in a message with no
  answer or an error tool message. Determine a turn's outcome from its invocation (`attach` or your own table), not
  from the last message.

## Growth and change

- **pi** retains the agent configuration a conversation was created with and compacts long conversations by sending a
  summarization request to the model ([pi](../integrations/pi.md#the-agent-of-a-conversation), [limits](limits.md#pi)).
- **LangGraph** retains every checkpoint with its full state, so a thread grows with its step count. Call
  `agent.deleteThread(ctx, thread?)` when a thread is no longer needed. Trim what the model sees
  inside your model node, and keep the turn's human message in the state so `ask` can find the turn
  ([limits](limits.md#langgraph)).
- **OpenCode** makes one extra background model request on a session's first turn to generate its title; that request
  produces no span.

A key's database holds up to 10 GiB ([limits](../reference/configuration.md#limits)).

## Ids

| Id                                      | Names                                                 | Use it for                                          |
| --------------------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| the key, `ctx.key`                      | the conversation, its database and its queue          | routing a user's request to their conversation      |
| an ingress `idempotency-key`            | one invocation, however often the client sends it     | a client's retries of one request                   |
| the invocation id, `ctx.invocation.id`  | one invocation, every attempt of it                   | cancelling, attaching; the default request id       |
| the request id, `ask`'s `requestId`     | one turn, whichever invocation asks it                | a message the client may send twice                 |
| the tool call id                        | one tool call, kept when pi or LangGraph run it again | a tool's idempotency key, with `ctx.key`            |
| an id of the effect (an order, a grant) | the work in the world                                 | the callee's own record that the work was done once |

## Exactly

- [T-6](../semantics.md#turns): `messages` and where each integration can run it.
- [T-21](../semantics.md#langgraph), [T-26](../semantics.md#langgraph): LangGraph locates a turn by its human message
  and answers open tool calls.
- [T-44](../semantics.md#opencode), [T-47](../semantics.md#opencode): OpenCode's `messages` and step spans.
