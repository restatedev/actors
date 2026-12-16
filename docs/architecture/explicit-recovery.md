# The explicit recovery protocol

Actors run on Restate's explicit recovery service protocol, served alongside the journal replay protocol.
`ExplicitRecoveryVM` in `restate-sdk-shared-core` implements the protocol state machine, and the package drives it
through its native addon. For the full driver specification, see the package's
[design note](../../packages/actors/docs/explicit-recovery.md).

## Discovery and the stream

- Discovery responds with endpoint manifest v6. Each actor handler is advertised under protocol family
  `EXPLICIT_RECOVERY`, version 1, with `state: { preload: ["v22/head"] }`, so Restate includes the key's database head
  in the opening message.
- Each invocation runs over a single bidirectional HTTP/2 stream with content type
  `application/vnd.restate.invocation.explicitrecovery.v1`. Requests using another protocol receive HTTP 415 without
  running the handler ([S-38](../semantics.md#how-an-attempt-ends)).
- Every frame consists of an 8-byte header (message type and payload length) followed by a protobuf payload. An
  unrecognized message type or a truncated frame aborts the attempt with status 571 (protocol violation).

| Messages      | From    | What                                                                                                             |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| Control       | Restate | `StartMessage`: the invocation, its key, its attempt, the preloaded state, whether it is cancelled               |
| Control       | SDK     | `EndMessage` (a value or a failure), `ErrorMessage` (a retryable failure), `ShutdownMessage`, `HeartbeatMessage` |
| Actions       | SDK     | state of the actor or of the invocation, calls and sends, cancellations, signals, atomic groups, spans           |
| Notifications | Restate | the result of an action, and signals (cancellation is signal 1)                                                  |

## The VM

```mermaid
flowchart LR
    WS["WaitingStart"] -->|"StartMessage"| RUN["Running"]
    RUN -->|"atomic_group_start()"| GRP["InAtomicGroup"]
    GRP -->|"atomic_group_end() / abort()"| RUN
    RUN -->|"end(value or failure)"| CLS["Closed"]
    RUN -->|"input closed / error"| ERR["shut down / failed"]
    GRP -->|"input closed / error"| ERR
```

- **No replay.** The handler starts as soon as `StartMessage` arrives. Every action that awaits a result receives a
  handle (starting at 17; handles 1–16 are reserved, with 1 assigned to cancellation), and notifications can resolve in
  any order so RPCs, database reads, and signal reads can be awaited together.
- **Local state.** The VM tracks actor and invocation state as far as it knows it, and keeps values up to 4 KiB that
  the attempt wrote in memory, so re-reading one (such as the head) does not contact Restate.
- **Atomic groups.** A database commit opens an atomic group, appends its state writes and sends, and closes the group
  without awaiting in between; Restate applies the entire group atomically or not at all. Spans and heartbeats bypass
  the group and go out immediately.
- **Commit size limit.** An atomic group holds at most 8 MiB of keys and values. Any pages beyond 8 MiB are written
  before the group as unreferenced page keys, and the head is written last inside the group. A crash before the group
  commits leaves unreferenced pages and preserves the previous database state.
- **Invalid input.** A malformed invocation id, empty idempotency key, or out-of-range signal index fails immediately
  with code 400 before writing to the stream, returning a catchable `TerminalError` to the handler while the attempt
  continues.
- **Shutdown.** When Restate closes its half of the stream, the VM emits `ShutdownMessage` with the count of processed
  notifications, discards any open atomic group, and rejects subsequent actions, which the addon marks
  `ATTEMPT_SHUT_DOWN` and the handler observes as the attempt's end ([long work](../actors/long-work.md#what-suspends)).

## From SQL to Restate

```mermaid
flowchart LR
    JS["handler (JS thread)"] -->|"ctx.db"| SQL["SQL engine and storage (Rust)"]
    SQL -->|"VmStore: get, commit"| VM["ExplicitRecoveryVM, behind a mutex"]
    JS -->|"ctx.rpc, ctx.send, ctx.span"| VM
    VM -->|"one tick per batch"| Pump["the stream's writer (JS)"]
    Pump <-->|"HTTP/2"| Restate["Restate"]
```

- A single mutex guards the VM across the JavaScript thread and the native addon's worker threads; it is held only
  during in-memory operations, never across an async wait.
- `VmStore` implements the storage engine's key/value interface in Rust directly over the VM: a cache-missing page read
  or a commit enqueues its action and registers its waiter under a single lock acquisition, then schedules one
  JavaScript tick to flush the HTTP/2 stream. Database pages never cross into JavaScript.
- See [the native addon's README](../../packages/actors/native/README.md) for the N-API binding list.

Next: [the storage engine](storage-engine.md), which maps SQLite pages onto this key/value store.
