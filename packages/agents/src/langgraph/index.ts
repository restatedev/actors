import { BaseCallbackHandler, type CallbackHandlerMethods } from '@langchain/core/callbacks/base';
import { type CallbackManager, ensureHandler } from '@langchain/core/callbacks/manager';
import { ContextOverflowError } from '@langchain/core/errors';
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError, type StateSnapshot } from '@langchain/langgraph';
import type { SerializerProtocol } from '@langchain/langgraph-checkpoint';
import * as restate from '@restatedev/actors';
import { runWithContext, unwrapContext } from '@restatedev/actors/internal';
import { CONTEXT, SqlCheckpointSaver } from './checkpointer.ts';
import type { TranscriptEntry } from '../transcript.ts';

export { SqlCheckpointSaver };
export type { TranscriptEntry };

const CUT_OFF = 'This tool call was cancelled before it finished.';
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);
const ABORTED = 'aborted';

export interface CompiledGraphLike {
  // oxlint-disable-next-line typescript/no-explicit-any
  getState(config: any): Promise<StateSnapshot>;
  // oxlint-disable-next-line typescript/no-explicit-any
  invoke(input: any, config?: any): Promise<any>;
}

export interface CompilableGraph<App extends CompiledGraphLike = CompiledGraphLike> {
  compile(options: { checkpointer: SqlCheckpointSaver }): App;
}

export interface LangGraphOptions {
  /** Default thread id. Default: `'main'`. */
  thread?: string;
  /** Custom checkpoint serializer used when `langgraph()` compiles an uncompiled graph. */
  serde?: SerializerProtocol;
}

export interface OpenOptions {
  /** Thread id. Default: the agent's default thread (`'main'`). */
  thread?: string;
  /** Abort signal forwarded to the run. Default: `ctx.invocation.cancelSignal`. */
  signal?: AbortSignal;
  /** Extra LangGraph run config (`recursionLimit`, `context`, `callbacks`, `configurable`, …). */
  config?: RunnableConfig & Record<string, unknown>;
}

export interface AskOptions {
  /** Message id (`HumanMessage.id`). Default: `ctx.invocation.id`. */
  requestId?: string;
  /** Thread id. Default: the agent's default thread (`'main'`). */
  thread?: string;
  /** Extra LangGraph run config (`recursionLimit`, `context`, `callbacks`, `configurable`, …). */
  config?: RunnableConfig & Record<string, unknown>;
}

type DbOrContext =
  | restate.Database
  | restate.DatabaseReader
  | { readonly db: restate.Database | restate.DatabaseReader };

type WriterOrContext = restate.Database | { readonly db: restate.Database };

const dbOf = (target: DbOrContext): restate.Database | restate.DatabaseReader => ('db' in target ? target.db : target);

const writerOf = (target: WriterOrContext): restate.Database => ('db' in target ? target.db : target);

/** A scoped, Restate-wired LangGraph run session (`await using session = agent.open(ctx)`). */
export interface LangGraphSession<App extends CompiledGraphLike = CompiledGraphLike> extends AsyncDisposable {
  /** The compiled LangGraph app. */
  readonly app: App;
  /** Restate-wired LangGraph run config (`thread_id`, `ctx`, `durability: 'sync'`, `signal`, and step spans). */
  readonly config: RunnableConfig & { durability: 'sync'; callbacks: NonNullable<RunnableConfig['callbacks']> };
  /** Run one retry-safe turn on this session and return the text of the run's last message. */
  ask(
    message: string,
    options?: { requestId?: string; config?: RunnableConfig & Record<string, unknown> },
  ): Promise<string>;
  /** Invoke the underlying graph with this session's config and Restate terminal error classification. */
  invoke(
    input: Parameters<App['invoke']>[0],
    config?: RunnableConfig & Record<string, unknown>,
  ): ReturnType<App['invoke']>;
  /** Read the current state snapshot of this session's thread. */
  getState(config?: RunnableConfig & Record<string, unknown>): Promise<StateSnapshot>;
  /** Release the span handler's signal listener and close any open spans / keep-alive scopes. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** A LangGraph agent configured once at module scope and used inside actor handlers and views. */
export interface LangGraphAgent<App extends CompiledGraphLike = CompiledGraphLike> {
  /** The compiled LangGraph app. */
  readonly app: App;
  /** Run one retry-safe turn on the graph and return the text of the run's last message. */
  ask(ctx: restate.ActorContext, message: string, options?: AskOptions): Promise<string>;
  /** Open a scoped, Restate-wired session for custom `invoke`/`stream` calls (`await using session = agent.open(ctx)`). */
  open(ctx: restate.ActorContext, options?: OpenOptions): LangGraphSession<App>;
  /** Read a thread's stored messages in a handler or view (`[]` for a thread never written). */
  messages(target: DbOrContext, thread?: string): Promise<BaseMessage[]>;
  /** Read a thread as plain `{ role, text }` transcript rows in a handler or view (`[]` for a thread never written). */
  transcript(target: DbOrContext, thread?: string): Promise<TranscriptEntry[]>;
  /** Delete all stored checkpoints and pending writes for a thread. */
  deleteThread(target: WriterOrContext, thread?: string): Promise<void>;
}

class SpanHandler extends BaseCallbackHandler {
  name = 'restate-spans';
  // Awaited so each span opens before its step runs and ends before the step returns.
  override awaitHandlers = true;
  readonly #ctx: restate.ActorContext;
  readonly #signal: AbortSignal | undefined;
  readonly #open = new Map<string, { end: (failure?: string) => void; release?: () => Promise<void> }>();
  #closed = false;
  readonly llmErrors = new Set<unknown>();

  constructor(ctx: restate.ActorContext, signal?: AbortSignal) {
    super();
    this.#ctx = ctx;
    this.#signal = signal;
    this.#signal?.addEventListener('abort', this.#onAbort, { once: true });
  }

  #isCancelled(): boolean {
    return Boolean(this.#signal?.aborted && this.#signal.reason instanceof restate.CancelledError);
  }

  #isAttemptEnded(): boolean {
    return Boolean(this.#ctx.invocation.abortSignal.aborted || (this.#signal?.aborted && !this.#isCancelled()));
  }

  #drainOpen(fallback?: string): Promise<void>[] {
    const releasing: Promise<void>[] = [];
    const cancelled = this.#isCancelled();
    const ended = !cancelled && this.#isAttemptEnded();
    for (const { end, release } of this.#open.values()) {
      if (release !== undefined) releasing.push(release());
      if (cancelled) end(ABORTED);
      else if (!ended && fallback !== undefined) end(fallback);
    }
    this.#open.clear();
    return releasing;
  }

  readonly #onAbort = () => {
    if (!this.#closed) void this.#drainOpen();
  };

  #start(runId: string, name: string, keepAlive = false) {
    if (this.#closed || this.#signal?.aborted || this.#open.has(runId)) return;
    const ended = Promise.withResolvers<void>();
    const end = (failure?: string) => (failure === undefined ? ended.resolve() : ended.reject(new Error(failure)));
    this.#ctx.span(name, () => ended.promise).catch(() => undefined);
    let release: (() => Promise<void>) | undefined;
    if (keepAlive) {
      const keep = Promise.withResolvers<void>();
      const done = this.#ctx.working(() => keep.promise).catch(() => undefined);
      release = () => {
        keep.resolve();
        return done;
      };
    }
    this.#open.set(runId, { end, release });
  }

  #finish(runId: string, failure?: string, forceCancelled = false): Promise<void> | undefined {
    if (this.#closed) return undefined;
    const entry = this.#open.get(runId);
    if (entry === undefined) return undefined;
    this.#open.delete(runId);
    const done = entry.release?.();
    const cancelled = forceCancelled || this.#isCancelled();
    if (!cancelled && this.#isAttemptEnded()) return done;
    entry.end(cancelled ? ABORTED : failure);
    return done;
  }

  #end = (_out: unknown, runId: string): Promise<void> | undefined => this.#finish(runId);

  #fail = (error: unknown, runId: string): Promise<void> | undefined => {
    const text = error instanceof Error ? error.message || error.name : String(error);
    const bounded = text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
    return this.#finish(runId, bounded, error instanceof restate.CancelledError);
  };

  #model = (
    llm: { id?: string[] },
    _: unknown,
    runId: string,
    _p?: string,
    _e?: unknown,
    _t?: string[],
    meta?: Record<string, unknown>,
  ) => {
    const provider = typeof meta?.ls_provider === 'string' ? meta.ls_provider : (llm?.id?.at(-1) ?? 'unknown');
    const model = meta?.ls_model_name;
    this.#start(runId, typeof model === 'string' ? `model ${provider}/${model}` : `model ${provider}`, true);
  };

  override handleChatModelStart = this.#model;
  override handleLLMStart = this.#model;
  override handleLLMEnd = this.#end;
  override handleLLMError = (error: unknown, runId: string): Promise<void> | undefined => {
    this.llmErrors.add(error);
    return this.#fail(error, runId);
  };
  override handleToolEnd = this.#end;
  override handleToolError = this.#fail;
  override handleChainEnd = this.#end;
  override handleChainError = this.#fail;

  override handleToolStart(
    tool: { id?: string[]; name?: string },
    _: string,
    runId: string,
    _p?: string,
    _t?: string[],
    _m?: unknown,
    runName?: string,
  ) {
    this.#start(runId, `tool ${runName ?? tool?.name ?? tool?.id?.at(-1) ?? 'unknown'}`);
  }

  override handleChainStart(
    _c: unknown,
    _i: unknown,
    runId: string,
    _p?: string,
    tags?: string[],
    meta?: Record<string, unknown>,
    _rt?: string,
    runName?: string,
  ) {
    const node = meta?.langgraph_node;
    const step = meta?.langgraph_step;
    if (typeof node !== 'string' || runName !== node || typeof step !== 'number') return;
    if (!tags?.includes(`graph:step:${step}`) || tags.includes('langsmith:hidden')) return;
    this.#start(runId, `node ${node}`);
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#signal?.removeEventListener('abort', this.#onAbort);
    await Promise.all(this.#drainOpen('not ended'));
  }
}

/** Errors a retry would meet again, mapped to a `TerminalError` without provider text. */
function terminalOf(error: unknown, llmErrors: ReadonlySet<unknown>): restate.TerminalError | undefined {
  if (error instanceof restate.TerminalError) return undefined;
  if (error instanceof GraphRecursionError || error instanceof InvalidUpdateError || error instanceof EmptyInputError) {
    return new restate.TerminalError(error.name);
  }
  const seen: object[] = [];
  let fromModel = false;
  let refusedStatus: number | undefined;
  for (let at = error; seen.length < 8 && typeof at === 'object' && at !== null && !seen.includes(at);) {
    seen.push(at);
    if (ContextOverflowError.isInstance(at)) return new restate.TerminalError('ContextOverflowError');
    fromModel ||= llmErrors.has(at);
    const e = at as {
      response?: { status?: unknown };
      status?: unknown;
      statusCode?: unknown;
      $metadata?: { httpStatusCode?: unknown };
      cause?: unknown;
    };
    if (refusedStatus === undefined) {
      const status = [e.response?.status, e.status, e.statusCode, e.$metadata?.httpStatusCode].find(
        (v) => typeof v === 'number',
      );
      if (status !== undefined && status >= 400 && status < 500 && !RETRYABLE_4XX.has(status)) {
        refusedStatus = status;
      }
    }
    at = e.cause;
  }
  return fromModel && refusedStatus !== undefined
    ? new restate.TerminalError(`request refused (${refusedStatus})`)
    : undefined;
}

function answersToOpenCalls(said: BaseMessage[]): ToolMessage[] {
  const answered = new Set(said.flatMap((m) => (ToolMessage.isInstance(m) ? [m.tool_call_id] : [])));
  return said
    .flatMap((m) => (m.getType() === 'ai' ? ((m as AIMessage).tool_calls ?? []) : []))
    .filter((call) => call.id !== undefined && !answered.has(call.id))
    .map((call) => new ToolMessage({ tool_call_id: call.id!, name: call.name, status: 'error', content: CUT_OFF }));
}

function lastMessageText(msgs: BaseMessage[]): string {
  const reply = msgs.at(-1);
  if (reply === undefined) throw new restate.TerminalError('graph returned no messages');
  return reply.text;
}

type CallbackItem = BaseCallbackHandler | CallbackHandlerMethods;

function mergeCallbacks(
  handler: BaseCallbackHandler,
  ...sources: (RunnableConfig['callbacks'] | undefined)[]
): NonNullable<RunnableConfig['callbacks']> {
  let manager: CallbackManager | undefined;
  const list: CallbackItem[] = [handler];
  const push = (item: CallbackItem) => {
    if (!list.includes(item)) list.push(item);
  };
  for (const src of sources) {
    if (src === undefined) continue;
    if (Array.isArray(src)) {
      for (const item of src) push(item);
    } else if (typeof src.copy === 'function') {
      if (manager === undefined) {
        manager = src;
      } else {
        for (const item of src.handlers) push(item);
      }
    }
  }
  if (manager === undefined) return list;
  const extra = list.map(ensureHandler).filter((h) => !manager.handlers.includes(h));
  return manager.copy(extra, true);
}

function buildConfig(
  ctx: restate.ActorContext,
  handler: SpanHandler,
  thread: string,
  signal: AbortSignal,
  extra?: RunnableConfig & Record<string, unknown>,
  callbacks: NonNullable<RunnableConfig['callbacks']> = mergeCallbacks(handler, extra?.callbacks),
): RunnableConfig & { durability: 'sync'; callbacks: NonNullable<RunnableConfig['callbacks']> } {
  return {
    ...extra,
    configurable: { ...extra?.configurable, thread_id: thread, [CONTEXT]: ctx },
    durability: 'sync',
    signal,
    callbacks,
  };
}

function isCompilable<App extends CompiledGraphLike>(value: App | CompilableGraph<App>): value is CompilableGraph<App> {
  return typeof (value as CompilableGraph<App>).compile === 'function';
}

function toTranscript(thread: readonly BaseMessage[]): TranscriptEntry[] {
  const rows: TranscriptEntry[] = [];
  for (const message of thread) {
    if (HumanMessage.isInstance(message)) {
      rows.push({ role: 'user', text: message.text });
      continue;
    }
    if (!AIMessage.isInstance(message)) continue;
    if (message.text !== '') {
      rows.push({ role: 'assistant', text: message.text });
    }
    for (const call of message.tool_calls ?? []) {
      rows.push({ role: 'tool call', text: call.name });
    }
  }
  return rows;
}

/** Read a thread's stored messages in a handler or a view; returns `[]` for a thread never written. */
export async function messages(target: DbOrContext, thread = 'main'): Promise<BaseMessage[]> {
  const tuple = await new SqlCheckpointSaver(dbOf(target)).getTuple({ configurable: { thread_id: thread } });
  return (tuple?.checkpoint.channel_values.messages as BaseMessage[] | undefined) ?? [];
}

/** Read a thread as plain `{ role, text }` transcript rows in a handler or view (`[]` for a thread never written). */
export async function transcript(target: DbOrContext, thread = 'main'): Promise<TranscriptEntry[]> {
  return toTranscript(await messages(target, thread));
}

/** Configure a LangGraph agent once at module scope for use in Restate actor handlers and views. */
export function langgraph<App extends CompiledGraphLike = CompiledGraphLike>(
  graphOrApp: App | CompilableGraph<App>,
  options?: LangGraphOptions,
): LangGraphAgent<App> {
  const defaultThread = options?.thread ?? 'main';
  const app: App = isCompilable(graphOrApp)
    ? graphOrApp.compile({ checkpointer: new SqlCheckpointSaver(undefined, options?.serde) })
    : graphOrApp;

  function open(rawCtx: restate.ActorContext, openOptions?: OpenOptions): LangGraphSession<App> {
    const ctx = unwrapContext(rawCtx);
    const thread = openOptions?.thread ?? defaultThread;
    const signal = openOptions?.signal ?? ctx.invocation.cancelSignal;
    const handler = new SpanHandler(ctx, signal);
    const baseConfig = buildConfig(ctx, handler, thread, signal, openOptions?.config);

    const mergeExtra = (extra?: RunnableConfig & Record<string, unknown>) =>
      extra === undefined
        ? baseConfig
        : buildConfig(
            ctx,
            handler,
            thread,
            signal,
            {
              ...openOptions?.config,
              ...extra,
              configurable: { ...openOptions?.config?.configurable, ...extra.configurable },
            },
            mergeCallbacks(handler, openOptions?.config?.callbacks, extra.callbacks),
          );

    const invoke = (async (
      input: Parameters<App['invoke']>[0],
      extra?: RunnableConfig & Record<string, unknown>,
    ): Promise<Awaited<ReturnType<App['invoke']>>> => {
      try {
        return (await runWithContext(ctx, () => app.invoke(input, mergeExtra(extra)))) as Awaited<
          ReturnType<App['invoke']>
        >;
      } catch (error) {
        throw terminalOf(error, handler.llmErrors) ?? error;
      }
    }) as LangGraphSession<App>['invoke'];

    const askInSession = async (
      message: string,
      askOpts?: { requestId?: string; config?: RunnableConfig & Record<string, unknown> },
    ): Promise<string> => {
      const requestId = askOpts?.requestId ?? ctx.invocation.id;
      if (signal.aborted) throw signal.reason;
      const runCfg = mergeExtra(askOpts?.config);
      try {
        const state = await app.getState(runCfg);
        if (signal.aborted) throw signal.reason;
        const said = (state.values.messages ?? []) as BaseMessage[];
        const at = said.findIndex((m) => m.getType() === 'human' && m.id === requestId);
        const last = said.findLastIndex((m) => m.getType() === 'human');
        if (at >= 0 && at === last && state.tasks.length > 0) {
          const result = (await runWithContext(ctx, () => app.invoke(null, runCfg))) as { messages: BaseMessage[] };
          return lastMessageText(result.messages);
        }
        if (at >= 0) {
          const next = said.findIndex((m, i) => i > at && m.getType() === 'human');
          const reply = next < 0 ? said.at(-1) : said[next - 1];
          if (reply === undefined) throw new restate.TerminalError('graph stored no reply');
          return reply.text;
        }
        const input = {
          messages: [...answersToOpenCalls(said), new HumanMessage({ id: requestId, content: message })],
        };
        const result = (await runWithContext(ctx, () => app.invoke(input, runCfg))) as { messages: BaseMessage[] };
        return lastMessageText(result.messages);
      } catch (error) {
        throw terminalOf(error, handler.llmErrors) ?? error;
      }
    };

    const close = () => handler.close();

    return {
      app,
      config: baseConfig,
      ask: askInSession,
      invoke,
      getState: (extra) => app.getState(mergeExtra(extra)),
      close,
      [Symbol.asyncDispose]: close,
    };
  }

  return {
    app,
    open,
    async ask(ctx, message, askOptions) {
      await using session = open(ctx, { thread: askOptions?.thread, config: askOptions?.config });
      return await session.ask(message, { requestId: askOptions?.requestId });
    },
    messages: (target, thread = defaultThread) => messages(target, thread),
    transcript: (target, thread = defaultThread) => transcript(target, thread),
    deleteThread: (target, thread = defaultThread) => new SqlCheckpointSaver(writerOf(target)).deleteThread(thread),
  };
}
