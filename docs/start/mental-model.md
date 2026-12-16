# The mental model

An actor pairs each key with its own SQLite-compatible database, exclusive handlers that read and write it, and
concurrent views that read a snapshot. [Your first actor](first-actor.md) runs the code these terms describe.

## Actor, key, database

```mermaid
flowchart TB
    O["actor notes"] --> KA["key alice"]
    O --> KB["key bob"]
    KA --> QA["queue: one handler at a time"]
    QA --> HA["handler add (reads and writes)"]
    HA --> DA[("alice's database")]
    VA["view list (reads a snapshot)"] --> DA
    KB --> QB["queue: one handler at a time"]
    QB --> HB["handler add"]
    HB --> DB[("bob's database")]
```

- An **actor** is defined with `restate.actor`. It is its own kind in the program, alongside the SDK's services,
  virtual objects, and workflows.
- Each **key** (`alice`, `bob`) has its own SQLite-compatible **database**, `ctx.db`. Restate stores it with the
  actor's state, so there is no database server to run; the database is the key's only state.
- `schema` lists the statements that create each key's tables, applied once per key.

## Handler and view

- A **handler** runs exclusively per key: Restate runs one invocation of a key's handlers at a time and queues the
  rest. Only handlers write; another key's handler runs concurrently.
- A **view** runs beside the handlers whenever called and only reads. It sees the database as committed when its
  invocation started.
- A handler's context provides `key`, `invocation` (id, target, attempt, headers, body, lifetime signals, plus
  invocation storage and signals: [signals](../actors/signals.md)), `db`, `rpc`, `send`, `cancel`, `working`, `span`,
  and `invocationOf` (to signal another invocation). A view's context provides `key`, `invocation` (without `storage`
  or `signal`), a read-only `db`, `rpc`, and `cancel`.
- Neither has key/value state, `run`, `sleep`, or awakeables. Put journaled work in a regular Restate service or
  virtual object and call it from a handler.

## Invocation and attempt

An **invocation** is one request to a handler or view, from start to result, named by `ctx.invocation.id`. An
**attempt** is one run of that invocation on your process, numbered by `ctx.invocation.attempt`. An invocation has one
attempt, or more after a failure.

```mermaid
sequenceDiagram
    participant C as caller
    participant R as Restate
    participant P as your process
    C->>R: notes/alice/add "Buy milk"
    R->>P: attempt 1
    P->>R: commit: INSERT
    Note over P: the process dies
    R->>P: attempt 2: runs add from its first line
    P->>R: commit: INSERT
    P-->>R: result
    R-->>C: result
```

- Every attempt runs the function from its first line with a new context. It finds what earlier attempts committed to
  the database and nothing else: no JavaScript state and no earlier call results.
- Restate starts another attempt after a crash, a non-`TerminalError` failure, or a shutdown when the attempt is silent
  for its inactivity timeout.
- A commit is durable once its promise resolves. Waiting on another service can **suspend** the invocation without
  holding a process; the resuming attempt also starts from the first line ([long work](../actors/long-work.md)).

## Explicit recovery, not replay

A journaled Restate handler (a service, virtual object, or workflow of `@restatedev/restate-sdk`) records each
`ctx.run`, call, and sleep in a journal and replays the handler against it after a crash. An actor's handler runs on
Restate's explicit recovery protocol: nothing is replayed, and a retry starts from the first line against the committed
database.

|                        | Journaled handler                                 | Actor                                                            |
| ---------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| State                  | key/value (`ctx.get`, `ctx.set`)                  | a SQL database per key (`ctx.db`)                                |
| After a crash          | replays the journal; the code must be determinate | runs again from the first line, against what was committed       |
| A side effect, once    | `ctx.run` journals its result                     | a row recorded with the write, or a call with an idempotency key |
| A message with a write | a send journaled after the state change           | `tx.send`, committed with the transaction                        |
| Long work of its own   | inside `ctx.run`                                  | inside `ctx.working`                                             |
| Code it runs           | determinate code                                  | any async TypeScript, an agent framework's loop included         |

A handler is correct when running it again from the top gives the right result, which usually means recording a stable
id with its writes. The diagram's `add` does not record an id, so a retry stores the note twice
([retries](../actors/retries.md)).

## Three ways back to the same key

1. **A retry of the same invocation:** the same `ctx.invocation.id` with a higher `ctx.invocation.attempt`. A write
   recorded under `ctx.invocation.id` is found and not repeated.
2. **A new invocation with the same id of your own:** a new `ctx.invocation.id`, but the same order id, message id,
   or grant id in the input (when a client sends its request twice). A write recorded under that id is found.
3. **A new invocation with a new id:** the next piece of work on the key, which finds everything committed before it.

Agents add two terms: a **conversation** is what an agent framework stores in a key's database, and a **turn** is one
`ask`, from a message to its answer ([agents](../agents/README.md)).

## Exactly

- [Terms](../semantics.md#1-terms): invocation, attempt, retry, handler, view, suspension.
- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): each attempt runs from the first line and finds the
  database as committed.
- [S-3](../semantics.md#attempts): `ctx.invocation.id` and `ctx.invocation.attempt`.
- [S-4](../semantics.md#attempts), [S-5](../semantics.md#attempts), [S-6](../semantics.md#attempts): handlers and views,
  a view's context, and its snapshot.
- [A-1](../semantics.md#restate): one exclusive invocation per key at a time.
