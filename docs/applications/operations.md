# Operations

Serve actors in production with `restate.serve`, `restate.connect({ services, name })`, or `restate.served`, configure
the process through environment variables, see where a database's bytes live, and plan for the limits.

## Serving

`restate.serve` serves actors alongside the SDK's services, virtual objects, and workflows, serving each once:

<!-- from: packages/examples/docs/operations.ts#serve -->

```ts
// On PORT, 9080 by default. RESTATE_SERVE_ONLY=counter serves only the services it names.
await restate.serve(counter, clock);
```

- `RESTATE_SERVE_ONLY=a,b` lets you deploy a single program in slices. Listing a service name that the program does not
  serve throws an error.
- `restate.connect({ services, name })` dials out to Restate instead of listening on a port. `name` is the deployment
  you register (`connect://name`), and the authentication key is `RESTATE_CONNECT_KEY`. The Restate server must accept
  outbound deployment connections and, as for every actor, support the explicit recovery protocol. Ask whoever runs a
  hosted server whether it does. Use it rather than the base SDK's
  `connect`: it honours `RESTATE_SERVE_ONLY` and rejects `restate.remote` handles.
- To listen on a custom port or attach to your own server, bind the output of `restate.served` to an SDK
  endpoint:

<!-- from: packages/examples/docs/operations-endpoint.ts#endpoint -->

```ts
const endpoint = restate.endpoint();
for (const service of restate.served([counter])) endpoint.bind(service);
await endpoint.listen(9081);
```

- Standard endpoint options work unchanged, including `defaultServiceOptions` and `withIdentityV1(key)` for verifying
  Restate request signatures (requests with invalid signatures receive HTTP 401 before running any handler).
- On SIGTERM, the process shuts down in-flight attempts so Restate restarts them immediately (on another replica during
  a rolling deploy) and responds with HTTP 503 to new requests while draining.

## When things go wrong

- **Bidirectional stream required.** Actors require a bidirectional stream. An HTTP/1.1 handler created without
  `{ bidirectional: true }` fails discovery during registration, and a fetch or AWS Lambda endpoint rejects actor
  invocations with a `TerminalError`.
- **Restate server too old.** Released Restate versions (all so far) lack the explicit recovery protocol and cannot
  register a deployment with an actor. An invocation of another protocol is answered with HTTP 415, and the handler
  never runs.
- **Invalid size or object store variable.** A malformed size variable or an invalid object store URL fails every
  database open with that configuration error. The process stays up and Restate retries the invocations; inspect the
  process logs for the error message.
- **Multiple SDK copies.** Actors run only on endpoints created by the copy of `@restatedev/restate-sdk` that
  `@restatedev/actors` imports. Binding an actor to an endpoint from a second copy (such as a CommonJS import or
  duplicate install) fails the handler with a terminal error that says so; import `restate` solely from
  `@restatedev/actors`.
- **Repeated restarts at the inactivity timeout.** If Restate restarts a handler every inactivity timeout (one minute
  by default), and each time the package logs the unkept-work warning below, the handler is waiting without an active
  keep-alive. Wrap slow local work in `ctx.working` and check the heartbeat setting [below](#environment-variables).
- **View fails with "is gone" now and then.** The view held its snapshot while handlers completed two more
  checkpoints; keep views short ([views](../actors/views.md)).
- **Database or disk is full.** A statement that fails with "database or disk is full" hit the database size limit;
  delete old rows or drop unused LangGraph threads (`deleteThread`).

The package writes log entries through the endpoint's logger (`setLogger`, defaulting to the console at
`RESTATE_LOGGING`'s level), prefixed with `@restatedev/actors:`:

- a warning when an attempt fails with a retryable error, logging the invocation id and the error's name and message
  (including database-open failures from invalid environment variables); attempts ended first by Restate (on suspension
  or shutdown) log nothing regardless of what the handler throws afterward;
- a warning when Restate shuts down a handler attempt after the inactivity timeout with no keep-alive active and no
  Restate wait pending, which causes Restate to restart the handler immediately and repeatedly
  ([long work](../actors/long-work.md#what-keeps-an-attempt-alive)); suspensions, SIGTERM drains, cancellations, admin
  kills, and admin pauses do not log this warning;
- a warning when the VM aborts an attempt with a protocol violation, with its message;
- a warning when a request is rejected with HTTP 401 (invalid signature, logging the request path) or HTTP 415;
- an error when an invocation cannot be served at all and receives HTTP 500 with a generic body; the log line has the
  reason;
- an info line when SIGTERM ends in-flight attempts with a shutdown.

The package adds no request inputs, outputs, headers, actor keys, or SQL parameters to log lines; error messages are
logged verbatim.

## Environment variables

| Variable                   | Default                             | What it does                                                                                               |
| -------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `PORT`                     | `9080`                              | The port of `restate.serve`.                                                                               |
| `RESTATE_SERVE_ONLY`       | every service                       | The services to serve, by name, separated by commas.                                                       |
| `RESTATE_ACTORS_HEARTBEAT` | ⅓ of `inactivityTimeout`, else 20 s | The heartbeat interval in milliseconds ([long work](../actors/long-work.md)), read when an attempt starts. |
| `RESTATE_SQL_CACHE`        | on                                  | `off`, `0`, `false` or `no` turns the page cache off.                                                      |
| `RESTATE_SQL_CACHE_MEMORY` | `256MiB`                            | The page cache's memory; it also bounds the database states and idle engines kept.                         |
| `RESTATE_SQL_CACHE_DISK`   | `1GiB`                              | The page cache's disk file size.                                                                           |
| `RESTATE_SQL_CACHE_FILE`   | a temporary file, removed once open | The page cache's file.                                                                                     |
| `RESTATE_SQL_OBJECT_STORE` | none                                | A URL (`s3://`, `gs://`, `az://`, `file:///`) for large databases.                                         |
| `RESTATE_SQL_L0_BYTES`     | `4MiB`                              | How much of a database's checkpoints stays in Restate before moving to the store.                          |

Specify sizes in bytes or with a `KiB`, `MiB`, or `GiB` suffix. The process reads `RESTATE_SQL_` variables once when
opening the first database. Keep twice `RESTATE_ACTORS_HEARTBEAT` below Restate's inactivity timeout.

## Where the data lives

- Restate stores each key's database in the actor's state under keys prefixed with `v22/`. A large database moves its
  checkpoints to the object store, when one is set ([the storage engine](../architecture/storage-engine.md)).
  Handlers have no other persistent state.
- Restate stores `v22/` keys in the actor's system state rather than user state: the `state` SQL table, the admin state
  API, and `restate kv` do not list them, whereas `SELECT * FROM sys_object_state WHERE service_name = '…'` does.
- Object store credentials are read from standard provider environment variables (`AWS_*`, `GOOGLE_*`, `AZURE_*`). Once
  a database has tiered packs to an object store, every replica serving that actor must configure the same
  `RESTATE_SQL_OBJECT_STORE`. Give each Restate cluster a distinct bucket or prefix, because each database deletes
  unreferenced packs under its namespace directory.
- Page cache entries are keyed by a random per-database id, so a single process can safely serve multiple Restate
  clusters.

## Limits

- Requires a Restate server with the explicit recovery protocol (`ghcr.io/restatedev/restate:1.8.2-actors`:
  [your first actor](../start/first-actor.md#run-it)), Node 24 or later, and `@restatedev/restate-sdk` 1.18.2 (pinned by
  the package).
- One writer per key: Restate runs one handler at a time per key while views run concurrently.
- Actors do not provide key/value state, `run`, `sleep`, awakeables, or durable promises; put journaled logic in a
  `restate.object`, `restate.service`, or `restate.workflow` and call it from the actor. Defining an actor rejects
  `restate.handlers.*` and some of the SDK's options
  ([configuration](../reference/configuration.md#handler-actor-and-endpoint-options)).
- Each commit costs one round trip to Restate; batch related writes inside a transaction.
- For database size and other limits, see [configuration](../reference/configuration.md#limits).

## Exactly

- [S-38](../semantics.md#how-an-attempt-ends): invocations using another protocol receive HTTP 415.
- [S-9](../semantics.md#keep-alive): the heartbeat interval.
- [S-6](../semantics.md#attempts): the preloaded database head.
- [A-1](../semantics.md#restate), [A-4](../semantics.md#restate), [A-10](../semantics.md#restate): one writer per key,
  the inactivity timeout, the protocol, and write durability.
