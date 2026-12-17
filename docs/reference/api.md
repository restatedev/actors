# API map

Every public export of `@restatedev/actors` and `@restatedev/agents`, with its signature or purpose and where it is
explained. For full API details, see the [`@restatedev/actors` README](../../packages/actors/README.md) and source
docstrings.

## `@restatedev/actors`

Re-exports `@restatedev/restate-sdk` (including `service`, `object`, `workflow`, `endpoint`, `serde`, `TerminalError`,
and `CancelledError`), overrides `serve`, `connect`, `Client`, `SendClient`, and `Target`, and adds the actor exports
below.

### Defining and serving actors

| Export                     | Signature / Shape                                                                          | Purpose                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actor(def)`               | `{ name, schema?: readonly Step[], handlers?, views?, description?, metadata?, options? }` | An actor: a database per key, handlers and views.                                                                                                  |
| `ctx`                      | `ActorContext`                                                                             | The current handler's `ActorContext` (`AsyncLocalStorage`), also in its signals' listeners; throws outside a handler, a `TerminalError` in a view. |
| `Step`                     | `string \| ((tx: DatabaseWriter) => Promise<void>)`                                        | A schema step: SQL, or a function of a transaction. Steps are only appended.                                                                       |
| `Entry<C>`                 | `(ctx, input?) => Promise<…>` or `{ handler, ...HandlerOptions }`                          | A handler or a view. With `input: Serde<I>`, the parameter is an `I` ([validate the input](../start/first-actor.md#validate-the-input)).           |
| `serve(...services)`       | `Promise<number>`                                                                          | Serve on `PORT` (9080), honouring `RESTATE_SERVE_ONLY`.                                                                                            |
| `connect(options)`         | `{ services, name?, key?, connection?, ... }`                                              | Connect out to Restate (`RESTATE_CONNECT_KEY`), honouring `RESTATE_SERVE_ONLY`.                                                                    |
| `served(services, names?)` | `Service[]`                                                                                | The services to bind to your own `restate.endpoint()`: each once, no `remote` handle, as `RESTATE_SERVE_ONLY` says.                                |
| `remote`                   | `remote.service<T>(name)`, `remote.object<T>(name)`, `remote.workflow<T>(name)`            | A typed handle to a service another program serves.                                                                                                |

### `ActorContext` (exclusive handlers) & `ViewContext` (concurrent views)

| Member                                 | Handler              | View                   | Signature / Behavior                                                                                                                                          |
| -------------------------------------- | -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.key`                              | Yes                  | Yes                    | `readonly string` — the actor's key.                                                                                                                          |
| `ctx.invocation`                       | Yes (`Invocation`)   | Yes (`ViewInvocation`) | Metadata, lifetime signals, and (handlers only) invocation storage and signals (table below).                                                                 |
| `ctx.db.query<T>(sql, params?)`        | Yes                  | Yes                    | `Promise<T[]>` — array of named row objects (duplicate column names fail with `SqlError`).                                                                    |
| `ctx.db.get<T>(sql, params?)`          | Yes                  | Yes                    | `Promise<T \| undefined>` — first row or `undefined`.                                                                                                         |
| `ctx.db.values(sql, params?)`          | Yes                  | Yes                    | `Promise<SqlValue[][]>` — positional row arrays.                                                                                                              |
| `ctx.db.execute(sql, params?)`         | Yes                  | No                     | `Promise<void>` — standalone autocommitting statement.                                                                                                        |
| `ctx.db.transaction<T>(body)`          | Yes                  | No                     | `Promise<T>` — atomic SQL transaction receiving `tx: Transaction` (adds `tx.send`).                                                                           |
| `ctx.rpc(...)`                         | Yes                  | Yes                    | Typed `ctx.rpc(def, [key,] opts?).method(in)` or literal `ctx.rpc({ service, key?, handler, input?, idempotencyKey?, headers?, inputSerde?, outputSerde? })`. |
| `ctx.send(...)`                        | Yes                  | No                     | A one-way send, made at once (`SendOptions` adds `delay?: Duration \| number`).                                                                               |
| `tx.send(...)`                         | Inside `transaction` | No                     | A send made with the transaction's commit, never if it rolls back.                                                                                            |
| `ctx.cancel(invocationId)`             | Yes                  | Yes                    | `void` — request cancellation of an invocation by ID (malformed ID throws `TerminalError` 400).                                                               |
| `ctx.working(fn)`                      | Yes                  | No                     | `<T>(fn: () => T \| Promise<T>) => Promise<T>` — keeps the attempt alive while `fn` runs, whatever `fn` waits for; settles as `fn` does.                      |
| `ctx.span(name, fn)`                   | Yes                  | No                     | `<T>(name: string, fn: () => Promise<T>) => Promise<T>` — a span in Restate's UI, with what `fn` does under it.                                               |
| `ctx.invocationOf(id).signal<T>(name)` | Yes                  | No                     | `{ resolve(payload?: T): Promise<void>, reject(reason: string \| TerminalError): Promise<void> }`.                                                            |

Call options and signal reads (`readAt(index, { cancelSignal })`) accept `cancelSignal?: boolean`. When `false`,
cancellation rejects neither a pending wait nor one made after cancellation (before it is issued), and a call settles
with its callee's outcome. Send options do not take `cancelSignal`.

### `ctx.invocation` (`ViewInvocation` / `Invocation`)

| Field            | Handler | View | Type & meaning                                                                                                  |
| ---------------- | ------- | ---- | --------------------------------------------------------------------------------------------------------------- |
| `id`             | Yes     | Yes  | `string` — Restate's invocation id, identical across every attempt of the invocation.                           |
| `target`         | Yes     | Yes  | `InvocationTarget` — `{ service, handler, key?, toString() }` naming the target called.                         |
| `attempt`        | Yes     | Yes  | `number` — 1-based attempt counter (`1`, `2`, `3`, …).                                                          |
| `headers`        | Yes     | Yes  | `ReadonlyMap<string, string>` — headers submitted with the invocation.                                          |
| `attemptHeaders` | Yes     | Yes  | `ReadonlyMap<string, string \| string[] \| undefined>` — Restate's per-attempt headers (such as trace context). |
| `body`           | Yes     | Yes  | `Uint8Array` — raw input bytes before deserialization.                                                          |
| `idempotencyKey` | Yes     | Yes  | `string \| undefined` — idempotency key the invocation was submitted with, if any.                              |
| `scope`          | Yes     | Yes  | `string \| undefined` — invocation scope, if any.                                                               |
| `limitKey`       | Yes     | Yes  | `string \| undefined` — concurrency limit key, if any.                                                          |
| `abortSignal`    | Yes     | Yes  | `AbortSignal` — aborts when this attempt ends, with the error that ended it.                                    |
| `cancelSignal`   | Yes     | Yes  | `AbortSignal` — aborts once: with `CancelledError` on cancellation, or with what ended the attempt first.       |
| `storage`        | Yes     | No   | `InvocationStorage` — `{ get<T>(k), set(k, v), clear(k), keys() }` JSON values kept across attempts.            |
| `signal(name)`   | Yes     | No   | `<T>(name: string) => InvocationSignal<T>` — `{ readAt(index, opts?) }` to read the invocation's signals.       |

### Selected `@restatedev/actors/internal` exports (tests & integrations)

| Export                                                             | Purpose                                                                                                        |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `database(ctx.db, name)`                                           | Another database of the key, beside `ctx.db` ([the database](../actors/database.md#a-database-beside-ctxdb)).  |
| `invoke(def, handler, host, input?)`                               | Run one attempt of a handler or view, without Restate ([testing](../applications/testing.md#without-restate)). |
| `Stop`, `AttemptHost`, `Store`, `AttemptDriver`, `AttemptShutDown` | What a test's attempt is built from.                                                                           |
| `Schema`, `ensureSchemas`, `HEAD_KEY`                              | Schemas and state head key, for the integrations.                                                              |

## `@restatedev/agents`

### `@restatedev/agents/pi`

| Export            | Signature                                                                                                                                     | Purpose                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `pi`              | `(options?: PiOptions<Tool>) => PiAgent`                                                                                                      | Configure a pi-durable agent once at module scope (`ask`, `open`, `messages`, `transcript`). |
| `messages`        | `(ctx: ActorContext \| ViewContext, options?: { prefix?: string }) => Promise<readonly Message[]>`                                            | Read native pi root messages without an agent config (in a handler or a view).               |
| `transcript`      | `(ctx: ActorContext \| ViewContext, options?: { prefix?: string }) => Promise<TranscriptEntry[]>`                                             | Read root conversation as `{ role, text }` transcript rows (in a handler or a view).         |
| `PiOptions<Tool>` | `Omit<HarnessOptions<Tool>, 'models' \| 'registry' \| 'readOnly'> & { models?, model?, instructions?, tools?, extensions?, agent?, prefix? }` | Configuration object for `pi()` (`models` defaults to `builtinModels()`).                    |
| `PiAgent`         | `{ ask(ctx, input, opts?), open(ctx), messages(ctx), transcript(ctx) }`                                                                       | Configured pi-durable agent handle returned by `pi()`.                                       |
| `PiSession`       | `AsyncDisposable & { harness, context, root(), ask(input, opts?), messages(), transcript(), close() }`                                        | Scoped Restate-wired pi Harness (`await using session = await agent.open(ctx)`).             |

### `@restatedev/agents/langgraph`

| Export               | Signature                                                                                                                        | Purpose                                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `langgraph`          | `(graphOrApp, options?: { thread?, serde? }) => LangGraphAgent`                                                                  | Configure a LangGraph agent once at module scope (auto-compiling uncompiled graphs with `SqlCheckpointSaver`).                    |
| `messages`           | `(target: Database \| DatabaseReader \| { db }, thread = 'main') => Promise<BaseMessage[]>`                                      | Read latest checkpoint's `messages` channel (safe in **both handlers and views**).                                                |
| `transcript`         | `(target: Database \| DatabaseReader \| { db }, thread = 'main') => Promise<TranscriptEntry[]>`                                  | Read latest checkpoint as `{ role, text }` transcript rows (safe in **both handlers and views**).                                 |
| `SqlCheckpointSaver` | `new SqlCheckpointSaver(db?: Database \| DatabaseReader, serde?)`                                                                | LangGraph checkpointer (`getTuple`, `list`, `put`, `putWrites`, `deleteThread`) backed by `ctx.db` (e.g. for `createReactAgent`). |
| `LangGraphAgent`     | `{ app, ask(ctx, message, opts?), open(ctx, opts?), messages(target, thread?), transcript(target, thread?), deleteThread(...) }` | Configured LangGraph agent handle returned by `langgraph()`.                                                                      |
| `LangGraphSession`   | `AsyncDisposable & { app, config, ask(message, opts?), invoke(input, config?), getState(config?), close() }`                     | Scoped Restate-wired LangGraph session (`await using session = agent.open(ctx)`).                                                 |

### `@restatedev/agents/opencode`

| Export            | Signature                                                                                                     | Purpose                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode`        | `(options?: OpenCodeOptions) => OpenCodeAgent`                                                                | Configure an OpenCode agent once at module scope (`ask`, `open`, `messages`, `transcript`).                                                 |
| `messages`        | `(ctx, options?: Pick<OpenCodeOptions, 'config' \| 'fetch'>) => Promise<OpenCodeMessage[]>`                   | Read ascending `SessionMessage.Info[]` from `ses_main` without sweeping (in a handler or a view).                                           |
| `transcript`      | `(ctx, options?: Pick<OpenCodeOptions, 'config' \| 'fetch'>) => Promise<TranscriptEntry[]>`                   | Read `ses_main` as `{ role, text }` transcript rows without sweeping (in a handler or a view).                                              |
| `OpenCodeOptions` | `{ config?, model?, agent?, plugins?: Plugin[] \| ((ctx) => Plugin[]), fetch?, directory?: (ctx) => string }` | Inline OpenCode config, model/agent selection, per-ctx plugins, custom HTTP `fetch`, and the key's directory for OpenCode's built-in tools. |
| `OpenCodeAgent`   | `{ ask(ctx, message, opts?), open(ctx), messages(ctx), transcript(ctx) }`                                     | Configured OpenCode agent handle returned by `opencode()`.                                                                                  |
| `OpenCodeSession` | `AsyncDisposable & { session, ask(message, opts?), messages(), transcript(), close() }`                       | Scoped Restate-wired OpenCode host (`await using session = await agent.open(ctx)`).                                                         |
| `OpenCodeMessage` | `type OpenCodeMessage = SessionMessage.Info`                                                                  | Native OpenCode session message record.                                                                                                     |

Sources: [`packages/actors/src/index.ts`](../../packages/actors/src/index.ts),
[`internal.ts`](../../packages/actors/src/internal.ts), and
[`packages/agents/package.json`](../../packages/agents/package.json).
