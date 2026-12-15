import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
// pi-ai's subpath: its root index loads every provider.
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type AgentChange,
  createRegistry,
  defineExtension,
  Harness,
  type HarnessOptions,
  type HarnessSettings,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import * as restate from '@restatedev/actors';
import { openStorage } from './storage.ts';

export { openStorage, SqlDatabase } from './storage.ts';

const ABORTED = 'aborted';
const DETAIL_LIMIT = 1000;
const isModelSpan = (name: string) => name === 'pi.ai.request' || name === 'pi.ai.poll';

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise.catch(() => undefined), aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

type TelemetryContext = NonNullable<HarnessOptions['telemetry']>;
type TelemetrySpan = Parameters<Parameters<TelemetryContext['startSpan']>[1]>[0];

export type PiOptions<Tool extends ToolRegistration = ToolRegistration> = Omit<
  HarnessOptions<Tool>,
  'registry' | 'readOnly'
> & {
  /** Tools installed in the Harness's registry as the extension `'tools'`. */
  tools?: readonly Tool[];
  /** Agent used when creating the root conversation on a key's first turn. */
  agent?: AgentChange;
  /** Chord context of pi's calls. Default: `BACKGROUND_CONTEXT`. */
  context?: Context;
};

export interface AskOptions {
  /** Submission request id. Default: `ctx.invocation.id`. */
  requestId?: string;
}

/** Telemetry adapter that observes pi's model requests and tool calls as Restate spans. */
export function spans(ctx: restate.ActorContext, signal: AbortSignal = ctx.invocation.cancelSignal): TelemetryContext {
  const open = (name: string) => {
    const done = Promise.withResolvers<void>();
    ctx.span(name, () => done.promise).catch(() => undefined);
    return done;
  };
  const noop: TelemetrySpan = {
    startSpan: (options, callback) => telemetry.startSpan(options, callback),
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
  };
  const telemetry: TelemetryContext = {
    async startSpan(options, callback) {
      const attrs = options.attributes;
      const isModel = isModelSpan(options.name);
      const isTool = options.name === 'pi.durable.phase' && attrs?.['task.name'] === 'pi.tool' && attrs?.kind === 'run';
      if (!isModel && !isTool) return callback(noop);

      let done = isModel ? open(`model ${String(attrs?.provider)}/${String(attrs?.model)}`) : undefined;
      let failure: string | undefined;
      try {
        return await callback({
          ...noop,
          setAttributes(next) {
            if (isTool && done === undefined && typeof next['tool.name'] === 'string') {
              done = open(`tool ${next['tool.name']}`);
            }
            if (next.stop === ABORTED || next.outcome === ABORTED) failure = ABORTED;
          },
          setStatus(status) {
            if (status.status === 'error') failure = status.error?.message || status.error?.name || 'error';
          },
        });
      } catch (error) {
        if (failure === undefined) {
          failure = error instanceof Error ? error.message || error.name : String(error);
        }
        throw error;
      } finally {
        const cancelled = signal.aborted && signal.reason instanceof restate.CancelledError;
        if (cancelled) {
          done?.reject(new Error(ABORTED));
        } else if (!ctx.invocation.abortSignal.aborted) {
          if (failure === undefined) {
            done?.resolve();
          } else {
            const bounded = failure.length > DETAIL_LIMIT ? `${failure.slice(0, DETAIL_LIMIT)}…` : failure;
            done?.reject(new Error(bounded));
          }
        }
      }
    },
  };
  return telemetry;
}

/** Wrap `inner` so every pi model request (`pi.ai.request` / `pi.ai.poll`) runs inside `ctx.working`. */
function keepModelsAlive(ctx: restate.ActorContext, inner: TelemetryContext): TelemetryContext {
  const wrap = (span: TelemetrySpan): TelemetrySpan => ({
    ...span,
    startSpan: (options, callback) => run(span, options, callback),
  });
  const run = <T>(
    target: { startSpan: TelemetryContext['startSpan'] },
    options: Parameters<TelemetryContext['startSpan']>[0],
    callback: Parameters<TelemetryContext['startSpan']>[1],
  ): Promise<T> => {
    const start = () => target.startSpan(options, (span) => callback(wrap(span)));
    return (isModelSpan(options.name) ? ctx.working(start) : start()) as Promise<T>;
  };
  return { ...inner, startSpan: (options, callback) => run(inner, options, callback) };
}

const defaultSettings = (given: HarnessSettings | undefined): HarnessSettings => ({
  ...given,
  restartLimit: given?.restartLimit ?? Infinity,
  afterFailedRun: given?.afterFailedRun ?? 'continue',
});

/**
 * `ask`'s default settings, each unless the caller sets it: `restartLimit: Infinity` (every attempt end looks like a
 * restart to pi) and `afterFailedRun: 'continue'` (if a run left by an earlier invocation fails, pi starts the next
 * run with the queued message instead of keeping it queued while `ask` holds the key).
 */
function withDefaultSettings(settings: HarnessOptions['settings']): HarnessOptions['settings'] {
  return typeof settings === 'function' ? () => defaultSettings(settings()) : defaultSettings(settings);
}

function waitAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/**
 * Guard a tool's `execute` against the stop signal: never start `execute` once the turn is stopped (so a tool cannot
 * issue an uncancelled `ctx.rpc` after cancellation was delivered), and if `execute` ends after the turn stopped, wait
 * for pi's own abort signal so pi aborts the tool instead of giving its result or its error to the model.
 */
function guardTools<Tool extends ToolRegistration>(tools: readonly Tool[], signal: AbortSignal): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    execute: (async (args, api, context) => {
      if (signal.aborted) {
        await waitAbort(context.abortSignal);
        throw signal.reason;
      }
      try {
        return await tool.execute(args, api, context);
      } finally {
        if (signal.aborted) await waitAbort(context.abortSignal);
      }
    }) as Tool['execute'],
  }));
}

async function turn(
  harness: Harness,
  message: string,
  requestId: string,
  agent: AgentChange | undefined,
  context: Context,
): Promise<string> {
  const root = await harness.root(context, { agent });
  const submission = await root.submit({ type: 'input', content: message, requestId }, context);
  const settled = await submission.wait(context);
  if (settled.type !== 'input' || settled.status !== 'done') {
    throw new restate.TerminalError(`unanswered: ${settled.reason ?? settled.status}`);
  }
  const { items } = await root.entries(
    { minEntryId: settled.answer, maxEntryId: settled.answer },
    1,
    undefined,
    context,
  );
  const reply = items[0]?.model?.findLast((m) => m.role === 'assistant');
  if (reply === undefined) {
    throw new restate.TerminalError(`pi stored no reply as the answer ${settled.answer}`);
  }
  return contentText(reply.content, '');
}

/** Run one retry-safe turn on pi's root conversation and return the answer's text. */
export async function ask<Tool extends ToolRegistration = ToolRegistration>(
  ctx: restate.ActorContext,
  options: PiOptions<Tool>,
  message: string,
  askOptions?: AskOptions,
): Promise<string> {
  const signal = ctx.invocation.cancelSignal;
  const requestId = askOptions?.requestId ?? ctx.invocation.id;
  const { tools, agent, context = BACKGROUND_CONTEXT, ...open } = options;
  if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
  const registry = createRegistry<Tool>();
  if (tools !== undefined) registry.install(defineExtension({ name: 'tools', tools: guardTools(tools, signal) }));
  const harness = await Harness.open(
    await openStorage(ctx.db),
    {
      ...open,
      registry,
      settings: withDefaultSettings(open.settings),
      telemetry: keepModelsAlive(ctx, open.telemetry ?? spans(ctx, signal)),
    },
    context,
  );

  const stopped = Promise.withResolvers<never>();
  const onAbort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) throw signal.reason;
    const running = turn(harness, message, requestId, agent, context);
    running.catch(() => undefined);
    const answer = await Promise.race([running, stopped.promise]);
    await harness.close(context);
    return answer;
  } catch (error) {
    if (!signal.aborted) {
      await harness.close(context).catch(() => undefined);
      throw error;
    }
    if (signal.reason instanceof restate.CancelledError) {
      // Cancellation: store pi's abort so no later invocation resumes the turn, raced against attempt end.
      await raceWithAbort(
        (async () => {
          await harness
            .conversation(ROOT_CONVERSATION_ID, context)
            .then((root) => root?.abort(context))
            .catch(() => undefined);
          await harness.close(context).catch(() => undefined);
        })(),
        ctx.invocation.abortSignal,
      );
    } else {
      // Attempt ended: store nothing, close without waiting, reject at once.
      void harness.close(context).catch(() => undefined);
    }
    throw signal.reason;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Read the root conversation's messages (`[]` before its first turn) without resuming any work. */
export async function messages<Tool extends ToolRegistration = ToolRegistration>(
  ctx: restate.ActorContext,
  options: PiOptions<Tool>,
): Promise<readonly Message[]> {
  const { tools: _tools, agent: _agent, context = BACKGROUND_CONTEXT, ...open } = options;
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { ...open, registry: createRegistry<Tool>(), readOnly: true },
    context,
  );
  try {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    return root ? (await root.context(context)).messages : [];
  } finally {
    await harness.close(context).catch(() => undefined);
  }
}
