# Clients and progress views

Browsers and mobile apps rarely call Restate's ingress directly. Instead, your backend authenticates the user, checks
which keys they may access, forwards invocations to Restate, reads progress from views, and cancels turns.

## Sending, attaching

| Request                               | Does                                                                |
| ------------------------------------- | ------------------------------------------------------------------- |
| `POST /<actor>/<key>/<handler>`       | runs the handler or view, and answers with its result               |
| `POST /<actor>/<key>/<handler>/send`  | queues the invocation, and answers at once with its id              |
| `GET /restate/invocation/<id>/attach` | waits for that invocation's result: after a reload, after a `/send` |

Start a turn asynchronously with `/send`, poll a view for progress, and attach to await the final answer:

```sh
curl localhost:8080/assistant/alice/chat/send -H 'idempotency-key: msg-42' --json '"Plan my Friday."'
# {"invocationId":"inv_1…","status":"Accepted"}
curl localhost:8080/assistant/alice/turns                  # a view: answers while the turn runs
curl localhost:8080/restate/invocation/inv_1…/attach       # the answer, once the turn ends
```

## A message sent twice

When a client on an unreliable network sends the same message twice, two ids ensure it counts once:

- **The `idempotency-key` header:** makes Restate's ingress return the first invocation for any duplicate request within
  the target's idempotency retention period (one day by default).
- **The message's `requestId`:** passed to `ask`, makes the conversation return the first turn's stored answer even
  after Restate's idempotency retention expires ([turns](../agents/turns.md#what-a-turn-is)).

Generate one id when the user submits the message and pass it in both places.

## Progress while a turn runs

```mermaid
sequenceDiagram
    participant UI as browser
    participant B as your backend
    participant R as Restate
    participant T as chat (handler)
    participant V as turns (view)
    UI->>B: send a message
    B->>B: may this user reach alice?
    B->>R: assistant/alice/chat/send
    R-->>B: {"invocationId": "inv_1"}
    R->>T: run the turn
    loop while it runs
        UI->>B: progress?
        B->>R: assistant/alice/turns
        R->>V: beside the turn
        V-->>UI: what was committed so far
    end
    B->>R: /restate/invocation/inv_1/attach
    R-->>UI: the answer, or the error it ended with
```

Because a handler waits in the key's queue behind a running turn, read progress from a view. In LangGraph, calling
`messages(ctx.db)` in a view returns each step as it commits. In pi and OpenCode, write progress rows to your own table
from the handler and query that table from a view
([conversations](../agents/conversations.md#where-each-framework-keeps-it)).

## What your backend keeps to itself

- Do not expose Restate's ingress (port 8080) or admin API (port 9070) to browsers. Restate routes by key without
  checking user identity; your backend decides which keys a user may call and which invocations they may cancel.
- Record `{ user, key, invocation id }` when `/send` responds, and verify that record before letting a user attach to
  or stop an invocation ([stopping a turn](../agents/turns.md#stopping-a-turn)).
- Return only the fields your UI needs rather than raw framework message records, which can contain system prompts,
  tool arguments, and internal errors.
- Read a turn's final status from `attach`: rows in a view cannot distinguish a turn that is still running from one
  that failed or was cancelled.
