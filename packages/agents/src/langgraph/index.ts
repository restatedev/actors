import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { ContextOverflowError } from '@langchain/core/errors';
import { type AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError, type StateSnapshot } from '@langchain/langgraph';
import * as restate from '@restatedev/actors';
import { CONTEXT, SqlCheckpointSaver, actorContext } from './checkpointer.ts';

export { SqlCheckpointSaver, actorContext };

const CUT_OFF = 'This tool call was cancelled before it finished.';
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);
const ABORTED = 'aborted';

export interface AskOptions {
  /** Message id (`HumanMessage.id`). Default: `ctx.invocation.id`. */
  requestId?: string;
  /** Thread id. Default: `'main'`. */
  thread?: string;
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

/** Run config for a compiled graph: thread, actor context, sync durability, cancel signal, model keep-alive, and spans. */
export function runConfig(
  ctx: restate.ActorContext,
  options?: { thread?: string; signal?: AbortSignal },
): RunnableConfig & { durability: 'sync'; callbacks: BaseCallbackHandler[] } {
  const signal = options?.signal ?? ctx.invocation.cancelSignal;
  const configurable = { thread_id: options?.thread ?? 'main', [CONTEXT]: ctx };
  return {
    configurable,
    durability: 'sync',
    signal,
    callbacks: [new SpanHandler(ctx, signal)],
  };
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

/** Run one retry-safe turn on `app` and return the text of the run's last message. */
export async function ask(
  ctx: restate.ActorContext,
  app: {
    getState(config: RunnableConfig): Promise<StateSnapshot>;
    invoke(input: { messages: BaseMessage[] } | null, config: RunnableConfig): Promise<{ messages: BaseMessage[] }>;
  },
  message: string,
  options?: AskOptions,
): Promise<string> {
  const signal = ctx.invocation.cancelSignal;
  const requestId = options?.requestId ?? ctx.invocation.id;
  if (signal.aborted) throw signal.reason;
  const config = runConfig(ctx, { thread: options?.thread, signal });
  const handler = config.callbacks[0] as SpanHandler;
  try {
    const state = await app.getState(config);
    if (signal.aborted) throw signal.reason;
    const said = (state.values.messages ?? []) as BaseMessage[];
    const at = said.findIndex((m) => m.getType() === 'human' && m.id === requestId);
    const last = said.findLastIndex((m) => m.getType() === 'human');
    if (at >= 0 && at === last && state.tasks.length > 0) {
      return lastMessageText((await app.invoke(null, config)).messages);
    }
    if (at >= 0) {
      const next = said.findIndex((m, i) => i > at && m.getType() === 'human');
      const reply = next < 0 ? said.at(-1) : said[next - 1];
      if (reply === undefined) throw new restate.TerminalError('graph stored no reply');
      return reply.text;
    }
    const input = { messages: [...answersToOpenCalls(said), new HumanMessage({ id: requestId, content: message })] };
    return lastMessageText((await app.invoke(input, config)).messages);
  } catch (error) {
    throw terminalOf(error, handler.llmErrors) ?? error;
  } finally {
    await handler.close();
  }
}

/** Read a thread's stored messages in a handler or a view; returns `[]` for a thread never written. */
export async function messages(db: restate.Database | restate.DatabaseReader, thread = 'main'): Promise<BaseMessage[]> {
  const tuple = await new SqlCheckpointSaver(db).getTuple({ configurable: { thread_id: thread } });
  return (tuple?.checkpoint.channel_values.messages as BaseMessage[] | undefined) ?? [];
}
