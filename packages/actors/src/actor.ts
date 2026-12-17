// Actors on Restate: the state of each key is a SQL database. Handlers
// run one at a time per key, and views run beside them. Each gets a context
// with the key, the invocation, the database and calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import * as restate from '@restatedev/restate-sdk';
import { millisOrDurationToMillis, type Serde, type VirtualObjectDefinition } from '@restatedev/restate-sdk-core';
import { type Rpc, rpcOf, type Send, sendOf } from './calls.ts';
import type { DatabaseReader, Working } from './database.ts';
import { ensureOf, ensuring, Schema, type Step } from './schema.ts';
import { patchEndpoint } from './endpoint.ts';
import { type AttemptDriver, quiet } from './driver.ts';
import type { AttemptHost } from './host.ts';
import { Link } from './link.ts';
import { type Database, Attempt, type ActorConfig, linkedAs } from './session.ts';
import { QUERY_HANDLER, runQuery } from './query.ts';

/** Which service, handler and (if keyed) key this invocation targets. */
export interface InvocationTarget {
  readonly service: string;
  readonly handler: string;
  readonly key?: string;
  toString(): string;
}

/**
 * Everything about this invocation available to both handlers and views: its
 * identity, how it was submitted, and its lifetime signals.
 */
export interface ViewInvocation {
  /** The invocation id; the same on every attempt. */
  readonly id: string;
  /** The service, handler and (if keyed) key invoked. */
  readonly target: InvocationTarget;
  /** The attempt's number: 1, 2, 3, … */
  readonly attempt: number;
  /** The headers submitted with the invocation. */
  readonly headers: ReadonlyMap<string, string>;
  /** Restate's per-attempt headers (such as trace context). */
  readonly attemptHeaders: ReadonlyMap<string, string | string[] | undefined>;
  /** The raw input bytes. */
  readonly body: Uint8Array;
  /** The idempotency key the invocation was submitted with, if any. */
  readonly idempotencyKey: string | undefined;
  /** The scope the invocation was submitted with, if any. */
  readonly scope: string | undefined;
  /** The concurrency limit key the invocation was submitted with, if any. */
  readonly limitKey: string | undefined;
  /** Aborts when the attempt is over, with what ended it. */
  readonly abortSignal: AbortSignal;
  /**
   * Aborts once: with a `CancelledError` when Restate cancels the invocation,
   * or with what ended the attempt if that comes first. When an attempt ends,
   * fires before `abortSignal`. Work that stops on it does not use the
   * cancellation up: the next `ctx.rpc` or signal read still rejects with it,
   * unless it opts out (`cancelSignal: false`), as a compensating call does.
   */
  readonly cancelSignal: AbortSignal;
}

/**
 * The context of an actor's handler. A handler runs in attempts.
 * Restate starts a new attempt after a crash, a retryable error or a
 * shutdown of the attempt. Each attempt runs the handler from its first
 * line and finds what earlier attempts committed. Operations can be awaited together
 * (`Promise.all`, `Promise.race`).
 */
export interface ActorContext {
  /** The key of this actor. */
  readonly key: string;
  /**
   * Everything about this invocation: its id, target, attempt number, headers,
   * body, lifetime signals (`abortSignal`, `cancelSignal`), storage, and the
   * signals it received.
   */
  readonly invocation: Invocation;
  /**
   * The key's database. Each statement outside a transaction is its own
   * commit, and `db.transaction` groups several. A commit is durable when
   * its promise resolves. Calls run one at a time, in call order.
   */
  readonly db: Database;
  /** Calls, typed (`ctx.rpc(actor, key).handler(input)`) or literal. */
  readonly rpc: Rpc;
  /** Sends, made immediately. A transaction's sends (`tx.send`) are made when it commits. */
  readonly send: Send;
  /** Cancel an invocation by its id: see {@link Cancel}. */
  readonly cancel: Cancel;
  /**
   * Run `fn` and keep the attempt alive while it runs, whatever `fn` waits
   * for: for work outside Restate that may outlast Restate's inactivity
   * timeout (a minute by default), such as a model request.
   *
   *   const reply = await ctx.working(() =>
   *     model.generate(prompt, { signal: ctx.invocation.cancelSignal }),
   *   );
   *
   * Settles exactly as `fn` does, and adds no behaviour of its own at a
   * cancellation. Outside `working`, Restate shuts down an attempt it hears
   * nothing from for that timeout: awaits on Restate (`ctx.rpc`, a signal
   * read) suspend the invocation, and a new attempt runs from the start when
   * one answers. Inside `working`, a wait holds the process for as long as it
   * takes through heartbeats every third of the handler's inactivity timeout
   * (20 seconds by default; `RESTATE_ACTORS_HEARTBEAT` overrides it).
   * Database calls keep the attempt alive by themselves.
   */
  readonly working: Working;
  /**
   * Run `fn` inside a span `name`, shown in Restate's UI: the calls and sends
   * it makes, and the commits of its statements and transactions (on `ctx.db`
   * or a database beside it), are nested under it. It ends with `fn`, with its
   * failure if it throws. On an attempt not served by Restate (a test's), just
   * `fn`. A `db.transaction` or a statement (`ctx.db.execute`) opens no span
   * of its own: its commit is inside the span it runs in, if any. To show a
   * transaction as a span, wrap it:
   *
   *   await ctx.span('save', () => ctx.db.transaction(async (tx) => { … }));
   */
  span<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Another invocation, by its id (`inv_…`), to send signals to. Payloads
   * are JSON, whatever the handler's `serde`. On an attempt not served by
   * Restate (a test's), each send throws a `TerminalError`.
   *
   *   await ctx.invocationOf(invocationId).signal('approval').resolve(true);
   */
  readonly invocationOf: (invocationId: string) => InvocationReference;
}

/** Everything about a handler's invocation: {@link ViewInvocation} plus invocation storage and signals. */
export interface Invocation extends ViewInvocation {
  /**
   * Every attempt of the invocation finds it, no other invocation does, and
   * it ends with the invocation. `get` is `null` for a key never set or
   * cleared; `keys` lists the keys that have a value. Values are JSON. On an
   * attempt not served by Restate (a test's), each call throws a
   * `TerminalError`.
   */
  readonly storage: {
    get<T>(key: string): Promise<T | null>;
    set(key: string, value: unknown): void;
    clear(key: string): void;
    keys(): Promise<string[]>;
  };
  /**
   * The signals named `name` this invocation received, in arrival order,
   * from 0, never consumed. Restate's admin API sends one:
   * `POST /invocations/<id>/signals/<name>`. Payloads are JSON. On an attempt
   * not served by Restate (a test's), each read throws a `TerminalError`.
   */
  signal<T = unknown>(name: string): SignalReceiver<T>;
}

interface SignalReceiver<T> {
  /**
   * The signal at `index`: its payload, or a rejection with the
   * `TerminalError` it carries. A wait on Restate, as a `ctx.rpc` is, and with
   * `cancelSignal: false` one a cancellation does not reject. The receiver
   * keeps no position: every call is a new read.
   */
  readAt(index: number, options?: { cancelSignal?: boolean }): Promise<T>;
}

interface InvocationReference {
  signal<T = unknown>(name: string): SignalReference<T>;
}

/**
 * Each resolves once Restate applied the send: the signal is on its way to
 * the invocation, which keeps it. An id that is not an invocation id rejects
 * with a `TerminalError` (400), and nothing is sent.
 */
interface SignalReference<T> {
  resolve(payload?: T): Promise<void>;
  /** A string is the message of a `TerminalError` of code 500. */
  reject(reason: string | restate.TerminalError): Promise<void>;
}

/**
 * The context of an actor's view. A view runs beside the handlers
 * and reads the database as committed when its invocation started, whatever
 * the handlers commit meanwhile. It writes and sends nothing, but it can
 * cancel an invocation, such as a handler of the same actor (a Stop button).
 */
export interface ViewContext {
  /** The key of this actor. */
  readonly key: string;
  /** Everything about this invocation: id, target, attempt, headers, body, and lifetime signals. */
  readonly invocation: ViewInvocation;
  /** Read-only view of the key's database as committed when this invocation started. */
  readonly db: DatabaseReader;
  /** Calls, typed (`ctx.rpc(actor, key).handler(input)`) or literal. */
  readonly rpc: Rpc;
  /** Cancel an invocation by its id: see {@link Cancel}. */
  readonly cancel: Cancel;
}

/**
 * Cancel the invocation `invocationId` (such as `inv_1f…`), as the Restate
 * admin API does. The cancel is sent immediately and is not awaited.
 * Cancelling an invocation that already ended does nothing, so a retry that
 * cancels it again is harmless. An `invocationId` that is not an invocation
 * id throws a `TerminalError` (400): nothing is sent, and the handler may
 * catch it and go on.
 *
 *   ctx.cancel(turn.invocationId);
 */
export type Cancel = (invocationId: string) => void;

// oxlint-disable-next-line typescript/no-explicit-any
type Fn<C> = (ctx: C, input: any) => Promise<unknown>;

/** The SDK handler options (`input`, `output`, `description`, `ingressPrivate`, ...). */
// oxlint-disable-next-line typescript/no-explicit-any
export type HandlerOptions = restate.ObjectHandlerOpts<any, any>;

/** A handler or a view: a function, or `{ handler, ...options }`. */
export type Entry<C> = Fn<C> | ({ handler: Fn<C> } & HandlerOptions);

/**
 * The parameter of a handler whose entry has `input: Serde<I>`. An entry
 * without `input` leaves `I` uninferred (`unknown`): its parameter is then
 * `any`, as a plain function's, so that an annotation types it.
 */
// oxlint-disable-next-line typescript/no-explicit-any
type InputOf<I> = unknown extends I ? any : I;

/** `{ handler, ...options }`, the handler's parameter typed by `input`. */
// oxlint-disable-next-line typescript/no-explicit-any
interface WithHandler<C, I> extends restate.ObjectHandlerOpts<I, any> {
  handler: (ctx: C, input: InputOf<I>) => Promise<unknown>;
}

/**
 * The entries as {@link actor} types their functions, `I` being each entry's
 * input. TypeScript infers `I` by reversing this mapped type: it reads each
 * `I[K]` from `input: Serde<I[K]>` before it types the functions, which then
 * get their parameters from it. One signature per entry form: from a union
 * of two `handler` signatures TypeScript would type no parameter at all.
 */
type Entries<C, I> = { [K in keyof I]: TypedEntry<C, I[K]> };

/** A handler or a view whose input is `I`. */
type TypedEntry<C, I> = Fn<C> | WithHandler<C, I>;

/** Each entry's function, as clients see it. Unknown when the entries are not inferred. */
type Functions<H> = string extends keyof H ? unknown : { [K in keyof H]: H[K] extends { handler: infer F } ? F : H[K] };

/** The state key of the database head, the first read of an open (`HEAD_KEY` in shared-core `src/state/format.rs`). */
export const HEAD_KEY = 'v22/head';

/** Preload only the database head: tail and pack keys change with each flush. */
export const sqlOptions = { state: { preload: [HEAD_KEY] } } satisfies restate.ObjectOptions;

/**
 * Marks an actor's handlers for discovery: they are on the explicit
 * recovery protocol (`protocolFamily` in manifest v6, endpoint.ts). The
 * database's actions are recorded as nothing, so Restate's UI shows none of
 * its pages.
 */
export const PROTOCOL_FAMILY = 'EXPLICIT_RECOVERY';

interface HandlerEntry {
  fn: Fn<never>;
  view: boolean;
  /** `__query` (query.ts): a view that runs the SQL of its input, with no function of the actor's. */
  query?: true;
  /** The entry's own SDK options (`{ handler, ...options }`), and its actor's. */
  options: HandlerOptions;
  actorOptions: restate.ObjectOptions | undefined;
  config: ActorConfig;
}

/**
 * What an attempt of an entry runs with: its options resolved as the SDK
 * resolves a handler's (`createExecutionOptions`, `registerHandlerIO` and
 * discovery in the SDK's `endpoint/components.js`), the handler's own first,
 * then its actor's, then the endpoint's default service options.
 */
export interface ResolvedEntry {
  view: boolean;
  /** `serde`: what `input` and `output` default to, and the typed clients' calls and sends. */
  defaultSerde: Serde<unknown>;
  inputSerde: Serde<unknown>;
  outputSerde: Serde<unknown>;
  /** Which errors end the invocation instead of being retried. */
  asTerminalError?: (error: unknown) => restate.TerminalError | undefined;
  /** The actor's hooks (else the endpoint's default), then the handler's. */
  hooks: readonly restate.HooksProvider[];
  /** Restate's inactivity timeout, in milliseconds, as the handler, else its actor, else the endpoint's defaults set it. */
  inactivityTimeoutMs?: number;
}

/**
 * What {@link serveActor} needs to run entry `name`, if `definition` is an
 * actor, on an endpoint whose default service options are
 * `defaults`.
 */
export function handlerEntry(
  definition: object,
  name: string,
  defaults: restate.DefaultServiceOptions = {},
): ResolvedEntry | undefined {
  const entry = ACTOR.of(definition)?.entries.get(name);
  return entry === undefined ? undefined : resolved(entry, defaults);
}

function resolved({ view, options: h, actorOptions }: HandlerEntry, defaults: restate.DefaultServiceOptions) {
  const o: restate.ObjectOptions = { ...defaults, ...actorOptions };
  const defaultSerde = (h.serde ?? o.serde ?? restate.serde.json) as Serde<unknown>;
  const asTerminalError = h.asTerminalError ?? o.asTerminalError;
  const timeout = h.inactivityTimeout ?? o.inactivityTimeout;
  return {
    view,
    defaultSerde,
    inputSerde: (h.input as Serde<unknown> | undefined) ?? defaultSerde,
    outputSerde: (h.output as Serde<unknown> | undefined) ?? defaultSerde,
    ...(asTerminalError !== undefined ? { asTerminalError } : {}),
    hooks: [...(o.hooks ?? []), ...(h.hooks ?? [])],
    inactivityTimeoutMs: timeout === undefined ? undefined : millisOrDurationToMillis(timeout),
  } satisfies ResolvedEntry;
}

export const isActor = (definition: object): boolean => ACTOR.of(definition) !== undefined;

const ACTOR = new Link<{ config: ActorConfig; entries: Map<string, HandlerEntry> }>('an actor');

/** For tests that run attempts without Restate. */
export const configOf = (definition: object): ActorConfig | undefined => ACTOR.of(definition)?.config;

/** The reads of `db`, keeping its `Schema.ensure` support. */
function readerOf(db: Database): DatabaseReader {
  const reader: DatabaseReader = {
    query: (sql, params) => db.query(sql, params),
    get: (sql, params) => db.get(sql, params),
    values: (sql, params) => db.values(sql, params),
  };
  const ensure = ensureOf(db);
  return Object.freeze(linkedAs(ensure ? ensuring(reader, ensure) : reader, db));
}

/** The context of a handler (or, with `view`, of a view) over `host`. Tests use it too. */
export function contextOf(
  host: AttemptHost,
  db: Database,
  options: { view: true; serde?: Serde<unknown> },
): ViewContext;
export function contextOf(
  host: AttemptHost,
  db: Database,
  options?: { view?: false; serde?: Serde<unknown> },
): ActorContext;
export function contextOf(
  host: AttemptHost,
  db: Database,
  { view = false, serde }: { view?: boolean; serde?: Serde<unknown> } = {},
): ActorContext | ViewContext {
  const { key, invocation, stop } = host;
  const rpc = rpcOf((call) => host.call(call), serde);
  // An id that is not one throws a TerminalError (400): the VM checks it as Restate parses it.
  const cancel: Cancel = (invocationId) => host.cancel(invocationId);
  if (view) return Object.freeze({ key, invocation, db: readerOf(db), rpc, cancel });
  const context: ActorContext = {
    key,
    invocation: ownInvocation(host),
    db,
    rpc,
    send: sendOf((send) => host.send(send), serde),
    cancel,
    working: (fn) => stop.working(fn),
    span: (name, fn) => (host.driver === undefined ? fn() : host.driver.inSpan(name, fn)),
    invocationOf: (invocationId) => referenceTo(host, invocationId),
  };
  return Object.freeze(context);
}

/** The VM's driver of the attempt over `host`. */
function driverOf(host: AttemptHost): AttemptDriver {
  if (host.driver === undefined)
    throw new restate.TerminalError(
      'ctx.invocation.storage, ctx.invocation.signal and ctx.invocationOf need an attempt served by Restate',
    );
  return host.driver;
}

// The driver is looked up on each call: a test's host has none. A read is quiet, as the driver's are: the
// attempt's end rejects it, also when nothing awaits it.
function ownInvocation(host: AttemptHost): Invocation {
  const { json } = restate.serde;
  return {
    ...host.invocation,
    storage: {
      get: <T>(key: string) =>
        quiet(
          driverOf(host)
            .stateGet(key)
            .then((bytes) => (bytes === null ? null : (json.deserialize(bytes) as T))),
        ),
      set: (key, value) => driverOf(host).stateSet(key, json.serialize(value)),
      clear: (key) => driverOf(host).stateClear(key),
      keys: () => driverOf(host).stateKeys(),
    },
    signal: <T>(name: string) => ({
      readAt: (index: number, options?: { cancelSignal?: boolean }) =>
        quiet(
          driverOf(host)
            .signalRead(name, index, options?.cancelSignal)
            .then((bytes) => {
              try {
                return json.deserialize(bytes) as T;
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                throw new restate.TerminalError(`failed to deserialize the signal: ${message}`, { errorCode: 400 });
              }
            }),
        ),
    }),
  };
}

function referenceTo(host: AttemptHost, invocationId: string): InvocationReference {
  return {
    signal: (name) => ({
      resolve: (payload) => driverOf(host).signalSend(invocationId, name, restate.serde.json.serialize(payload)),
      reject: (reason) =>
        driverOf(host).signalSend(
          invocationId,
          name,
          typeof reason === 'string' ? new restate.TerminalError(reason) : reason,
        ),
    }),
  };
}

/**
 * Run `handler`, then end `session`. Once a cancellation has arrived, a handler
 * that rejects ends the invocation with `CancelledError`, whatever it threw;
 * one that returns answers. Decided when the handler settles, not after the
 * session is saved.
 */
export async function withAttempt<T>(
  handler: () => Promise<T>,
  session: Attempt,
  stop: AttemptHost['stop'],
): Promise<T> {
  let value: T;
  try {
    value = await handler();
  } catch (error) {
    return session.end({ error: stop.cancelled ? new restate.CancelledError() : error });
  }
  return session.end({ value });
}

const currentActorContext = new AsyncLocalStorage<ActorContext | 'view'>();

/** Unwrap the ambient {@link ctx} getter to the current handler's concrete {@link ActorContext}. */
export function unwrapContext(context: ActorContext): ActorContext {
  return context === ctx ? activeActorContext() : context;
}

/** Run `fn` with `context` bound to {@link ctx}. Used by actor invocations, integrations, and tests. */
export function runWithContext<T>(context: ActorContext | 'view', fn: () => T): T {
  if (context === ctx) {
    activeActorContext();
    return fn();
  }
  return currentActorContext.run(context, fn);
}

function activeActorContext(): ActorContext {
  const store = currentActorContext.getStore();
  if (store === undefined) {
    throw new Error('restate.ctx is only available inside an actor handler');
  }
  if (store === 'view') {
    throw new restate.TerminalError('restate.ctx is only available inside an actor handler, not a view');
  }
  return store;
}

/**
 * The current actor handler's {@link ActorContext}, backed by `AsyncLocalStorage`.
 * Use inside module-scope helpers or agent tools without threading `ctx` through every call.
 * Throws if accessed outside an actor handler; inside a view it throws a `TerminalError`, which fails the view once.
 */
export const ctx: ActorContext = Object.freeze({
  get key() {
    return activeActorContext().key;
  },
  get invocation() {
    return activeActorContext().invocation;
  },
  get db() {
    return activeActorContext().db;
  },
  get rpc() {
    return activeActorContext().rpc;
  },
  get send() {
    return activeActorContext().send;
  },
  get cancel() {
    return activeActorContext().cancel;
  },
  get working() {
    return activeActorContext().working;
  },
  span<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return activeActorContext().span(name, fn);
  },
  get invocationOf() {
    return activeActorContext().invocationOf;
  },
});

function attempt(entry: HandlerEntry, host: AttemptHost, input: unknown, run: ResolvedEntry): Promise<unknown> {
  const { fn, view, config } = entry;
  const { defaultSerde: serde } = run;
  const session = new Attempt(host, view, { ...config, serde });
  session.openNow();
  if (entry.query) return withAttempt(() => runQuery(session, input), session, host.stop);
  const context = view ? contextOf(host, session.db, { view: true, serde }) : contextOf(host, session.db, { serde });
  return runWithContext(view ? 'view' : (context as ActorContext), () => {
    // The driver fires the signals from its own ticks: their listeners run in the attempt's context instead.
    host.stop.inAttempt = AsyncLocalStorage.snapshot();
    return withAttempt(async () => fn(context as never, input), session, host.stop);
  });
}

/**
 * The SDK handler of an entry, reached only on an endpoint the patch in
 * endpoint.ts does not cover (a fetch endpoint). It refuses: an actor
 * cannot run on the journaled SDK VM.
 */
function wrap(actorName: string, name: string) {
  return () => {
    throw new restate.TerminalError(
      `@restatedev/actors: ${actorName}.${name} is an actor's handler, which runs on the explicit ` +
        'recovery VM. This endpoint does not route to it: serve the actor from an endpoint built on the ' +
        "SDK's node entry point (`restate.endpoint()`, `restate.serve` or `connect`). A fetch endpoint " +
        'cannot run one.',
    );
  };
}

/**
 * Run entry `name` of `definition` for one attempt over `host`: from
 * handler.ts, with its options as {@link handlerEntry} resolved them on the
 * endpoint, or from a test.
 */
export function invoke(
  definition: { name: string },
  name: string,
  host: AttemptHost,
  input?: unknown,
  run?: ResolvedEntry,
) {
  const entry = ACTOR.of(definition)?.entries.get(name);
  if (entry === undefined) throw new Error(`${definition.name}.${name} is no handler or view of an actor`);
  return attempt(entry, host, input, run ?? resolved(entry, {}));
}

const isSdkHandler = (value: object) => Object.getOwnPropertySymbols(value).some((s) => s.description === 'Handler');

/**
 * The SDK options an actor refuses, where `options` sets them: the
 * state options, which it sets itself (the database owns the state),
 * `onJournalMismatchErrors`, which has nothing to act on (an attempt is never
 * replayed, so no journal mismatches), and `explicitCancellation` (actors
 * always use the single cancellation model).
 */
export function refuseOptions(where: string, options: object | undefined): void {
  if (options === undefined) return;
  if ('state' in options || 'enableLazyState' in options) {
    throw new Error(`${where}: an actor sets its state options itself: leave out state and enableLazyState`);
  }
  if ('onJournalMismatchErrors' in options) {
    throw new Error(
      `${where}: onJournalMismatchErrors is not supported for actors: their attempts are never replayed, ` +
        'so there is no journal to mismatch',
    );
  }
  if ('explicitCancellation' in options) {
    throw new Error(
      `${where}: explicitCancellation is not supported for actors: a cancellation never fails ctx.db, ` +
        'aborts ctx.invocation.cancelSignal, and rejects pending or next waits on Restate',
    );
  }
}

function handlerOf(
  actorName: string,
  name: string,
  entry: unknown,
  view: boolean,
  config: ActorConfig,
  actorOptions: restate.ObjectOptions | undefined,
) {
  let fn: Fn<never> | undefined;
  let options: HandlerOptions = {};
  if (typeof entry === 'function') {
    fn = entry as Fn<never>;
  } else if (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { handler?: unknown }).handler === 'function'
  ) {
    const { handler, ...rest } = entry as { handler: Fn<never> } & HandlerOptions;
    fn = handler;
    options = rest;
  }
  if (fn === undefined)
    throw new TypeError(`${actorName}.${name} is not a handler: a function, or { handler, ...options }`);
  if (isSdkHandler(fn)) {
    throw new TypeError(
      `${actorName}.${name} is an SDK handler: an actor's handlers are functions of its context. ` +
        'Put journaled work in a restate.object, service or workflow, and call it with ctx.rpc',
    );
  }
  refuseOptions(`${actorName}.${name}`, options);
  const made: HandlerEntry = { fn, view, options, actorOptions, config };
  const sdk = wrap(actorName, name) as never;
  const handler = view ? restate.handlers.object.shared(options, sdk) : restate.handlers.object.exclusive(options, sdk);
  return { handler, entry: made };
}

/**
 * An actor: the state of each key is a SQL database.
 *
 * - `schema`: the steps that make each key's database, in order, applied
 *   once per key. A step that ran never changes: a change is a new step.
 * - `handlers`: run one at a time per key, each with an {@link ActorContext}.
 * - `views`: run beside the handlers, each with a {@link ViewContext}. They
 *   only read.
 *
 * Each entry is a function, or `{ handler, ...options }` with SDK handler
 * options. With `input: Serde<I>`, the handler's parameter is an `I`, and an
 * input the serde refuses ends the invocation with a `TerminalError` of code
 * 400; with `restate.serde.json` or no `input`, annotate the parameter. A
 * name is a handler or a view, not both. `description`,
 * `metadata` and `options` are the SDK object fields.
 *
 *   const notes = restate.actor({
 *     name: 'notes',
 *     schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
 *     handlers: {
 *       add: async (ctx, text: string) => {
 *         await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
 *       },
 *     },
 *     views: {
 *       list: async (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes'),
 *     },
 *   });
 */
export function actor<
  P extends string,
  // No defaults: a default stops each function's `ctx` from being inferred.
  // Two inferences from each object: `I` (`J`), the inputs, for the functions'
  // parameters; `H` (`V`), the entries as written, for the clients. `H` adds
  // nothing to how the functions are typed: its constraint is `unknown` for
  // each entry, where an `Entry` would offer a second `handler` signature.
  I,
  H extends Record<string, unknown>,
  J,
  V extends Record<string, unknown>,
>(definition: {
  name: P;
  schema?: readonly Step[];
  handlers?: Entries<ActorContext, I> & H;
  views?: Entries<ViewContext, J> & V;
  description?: string;
  metadata?: Record<string, string>;
  options?: restate.ObjectOptions;
}): VirtualObjectDefinition<P, Functions<H> & Functions<V>> {
  // Here rather than on import, because the package declares `sideEffects: false` (see endpoint.ts).
  patchEndpoint();
  const { name, schema, handlers = {}, views = {}, description, metadata, options } = definition;
  const both = Object.keys(handlers).filter((key) => key in views);
  if (both.length > 0) throw new Error(`${name}: ${both.join(', ')} is a handler and a view: name one otherwise`);
  if (QUERY_HANDLER in handlers || QUERY_HANDLER in views) {
    throw new Error(`${name}: ${QUERY_HANDLER} is the name of the handler Restate queries the database with`);
  }
  refuseOptions(name, options);
  const config: ActorConfig = { schema: schema ? new Schema(name, schema) : undefined };
  const sdkHandlers: Record<string, (ctx: restate.ObjectContext, input?: unknown) => Promise<unknown>> = {};
  const entries = new Map<string, HandlerEntry>();
  for (const [view, map] of [
    [false, handlers],
    [true, views],
  ] as const) {
    for (const [key, value] of Object.entries(map)) {
      const { handler, entry } = handlerOf(name, key, value, view, config, options);
      sdkHandlers[key] = handler;
      entries.set(key, entry);
    }
  }
  // Not one of the SDK object's handlers, so in no manifest: only Restate's runtime calls it.
  entries.set(QUERY_HANDLER, {
    fn: async () => undefined,
    view: true,
    query: true,
    // JSON whatever the actor's or the endpoint's serde: the runtime sends JSON and the UI reads JSON.
    options: { serde: restate.serde.json },
    actorOptions: options,
    config,
  });
  const made = restate.object({
    name,
    description,
    handlers: sdkHandlers,
    ...(metadata !== undefined ? { metadata } : {}),
    options: { ...sqlOptions, ...options },
  });
  ACTOR.on(made, { config, entries });
  return made;
}
