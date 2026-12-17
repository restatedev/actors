import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
// pi-ai's subpaths: its root index loads every provider.
import { createModels } from '@earendil-works/pi-ai/models';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type AgentChange,
  type Conversation,
  createRegistry,
  defineExtension,
  type Extension,
  Harness,
  type HarnessOptions,
  type HarnessSettings,
  type ModelRef,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
  type UserInput,
} from '@earendil-works/pi-durable';
import * as restate from '@restatedev/actors';
import { runWithContext, unwrapContext, withSessionWrites } from '@restatedev/actors/internal';
import { DEFAULT_PREFIX, hasStorageTables, openStorage } from './storage.ts';
import { createTelemetry } from './telemetry.ts';
import type { TranscriptEntry } from '../transcript.ts';

export type { TranscriptEntry };

const EMPTY_MODELS = createModels();

let cachedDefaultModels: HarnessOptions['models'] | undefined;

async function getDefaultModels(): Promise<HarnessOptions['models']> {
  if (cachedDefaultModels !== undefined) return cachedDefaultModels;
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  return (cachedDefaultModels ??= builtinModels());
}

/**
 * Model identifier: `'provider/modelId'` (such as `'anthropic/claude-opus-4-7'` or `'openai/gpt-6-sol'`)
 * or `{ provider, modelId }`.
 */
export type ModelSpec = `${string}/${string}` | ModelRef;

/** Root conversation configuration, accepting `'provider/modelId'` strings as well as `ModelRef`. */
export type PiAgentConfig = Omit<AgentChange, 'model'> & {
  readonly model?: ModelSpec | null;
};

function parseModel(spec: ModelSpec): ModelRef {
  if (typeof spec !== 'string') return spec;
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) {
    throw new Error(`Invalid model "${spec}": expected "provider/modelId" (for example "openai/gpt-6-sol")`);
  }
  return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

function resolveAgent(
  model: ModelSpec | undefined,
  instructions: string | undefined,
  agent: PiAgentConfig | undefined,
): AgentChange | undefined {
  if (model === undefined && instructions === undefined && agent === undefined) return undefined;
  const { model: agentModel, ...rest } = agent ?? {};
  const rawModel = model ?? agentModel;
  return {
    ...rest,
    ...(rawModel !== undefined ? { model: rawModel === null ? null : parseModel(rawModel) } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise.catch(() => undefined), aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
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
function guardTools<Tool extends ToolRegistration>(
  tools: readonly Tool[],
  ctx: restate.ActorContext,
  signal: AbortSignal,
): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    execute: (async (args, api, context) => {
      if (signal.aborted) {
        await waitAbort(context.abortSignal);
        throw signal.reason;
      }
      try {
        return await runWithContext(ctx, () => tool.execute(args, api, context));
      } finally {
        if (signal.aborted) await waitAbort(context.abortSignal);
      }
    }) as Tool['execute'],
  }));
}

function guardExtension<Tool extends ToolRegistration>(
  extension: Extension<Tool>,
  ctx: restate.ActorContext,
  signal: AbortSignal,
): Extension<Tool> {
  return extension.tools === undefined ? extension : { ...extension, tools: guardTools(extension.tools, ctx, signal) };
}

const defaultSettings = (given: HarnessSettings | undefined): HarnessSettings => ({
  ...given,
  restartLimit: given?.restartLimit ?? Infinity,
  afterFailedRun: given?.afterFailedRun ?? 'continue',
});

/**
 * Default settings unless the caller sets them: `restartLimit: Infinity` (every attempt end looks like a restart to
 * pi) and `afterFailedRun: 'continue'` (if a run left by an earlier invocation fails, pi starts the next run with the
 * queued message instead of keeping it queued while the handler holds the key).
 */
function withDefaultSettings(settings: HarnessOptions['settings']): HarnessOptions['settings'] {
  return typeof settings === 'function' ? () => defaultSettings(settings()) : defaultSettings(settings);
}

export type PiOptions<Tool extends ToolRegistration = ToolRegistration> = Omit<
  HarnessOptions<Tool>,
  'models' | 'registry' | 'readOnly'
> & {
  /**
   * Model registry. Default: pi-ai's built-in providers (`builtinModels()`), reading API keys from the process
   * environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …). Pass your own `Models` for custom
   * providers or tests.
   */
  models?: HarnessOptions<Tool>['models'];
  /**
   * Model for new conversations, as `'provider/modelId'` (for example `'anthropic/claude-opus-4-7'` or
   * `'openai/gpt-6-sol'`) or `{ provider, modelId }`. Shorthand for `agent.model`.
   */
  model?: ModelSpec;
  /** System instructions for new conversations. Shorthand for `agent.instructions`. */
  instructions?: string;
  /**
   * Tools installed in the Harness's registry as the extension `'tools'`.
   * Define tools statically at module scope using `restate.ctx`, or pass `(ctx) => [...]`.
   */
  tools?: readonly Tool[] | ((ctx: restate.ActorContext) => readonly Tool[]);
  /**
   * pi-durable extensions installed in the Harness's registry (tools, prompt sections, hooks, wraps, custom tasks).
   * Define statically at module scope using `restate.ctx`, or pass `(ctx) => [...]`.
   */
  extensions?: readonly Extension<Tool>[] | ((ctx: restate.ActorContext) => readonly Extension<Tool>[]);
  /** Full pi-durable agent configuration used when creating the root conversation on a key's first turn. */
  agent?: PiAgentConfig;
  /** SQLite table prefix in `ctx.db`. Default: `'restate_pi_'`. */
  prefix?: string;
};

export interface AskOptions {
  /** Submission request id. Default: `ctx.invocation.id`. */
  requestId?: string;
}

/** An open, Restate-wired pi-durable Harness for one actor handler invocation. */
export interface PiSession extends AsyncDisposable {
  /** The underlying pi-durable Harness, wired to `ctx.db`, `ctx.working`, and `ctx.span`. */
  readonly harness: Harness;
  /** Chord Context for direct pi-durable calls (such as `root.configure(...)`). */
  readonly context: Context;
  /** Return the root conversation, creating it with `options.agent` when absent. */
  root(): Promise<Conversation>;
  /** Run one retry-safe turn on the root conversation and return the answer's text. */
  ask(message: UserInput, options?: AskOptions): Promise<string>;
  /** Read the root conversation's messages (`[]` before its first turn). */
  messages(): Promise<readonly Message[]>;
  /** Read the root conversation as plain `{ role, text }` transcript rows (`[]` before its first turn). */
  transcript(): Promise<TranscriptEntry[]>;
  /** Close the Harness cleanly, aborting the root conversation on cancellation and leaving it resumable on attempt end. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** A pi-durable agent configured once at module scope and used inside actor handlers. */
export interface PiAgent {
  /** Run one retry-safe turn on pi's root conversation and return the answer's text. */
  ask(ctx: restate.ActorContext, message: UserInput, options?: AskOptions): Promise<string>;
  /** Open a Restate-wired pi Harness on `ctx.db` (`await using session = await agent.open(ctx)`). */
  open(ctx: restate.ActorContext): Promise<PiSession>;
  /** Read the root conversation's messages (`[]` before its first turn) without resuming any work, in a handler or a view. */
  messages(ctx: restate.ActorContext | restate.ViewContext): Promise<readonly Message[]>;
  /** Read the root conversation as plain `{ role, text }` transcript rows (`[]` before its first turn), in a handler or a view. */
  transcript(ctx: restate.ActorContext | restate.ViewContext): Promise<TranscriptEntry[]>;
}

async function runTurn(
  harness: Harness,
  message: UserInput,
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

function toTranscript(conversation: readonly Message[]): TranscriptEntry[] {
  const rows: TranscriptEntry[] = [];
  for (const message of conversation) {
    if (message.role === 'user') {
      rows.push({ role: 'user', text: contentText(message.content, '') });
      continue;
    }
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== '') {
        rows.push({ role: 'assistant', text: part.text });
      } else if (part.type === 'toolCall') {
        rows.push({ role: 'tool call', text: part.name });
      }
    }
  }
  return rows;
}

/**
 * Read the root conversation's messages (`[]` before its first turn) without resuming any work. In a view, pi's
 * migrations, which run as its storage opens, stay in the view's session and are never stored.
 */
export async function messages(
  ctx: restate.ActorContext | restate.ViewContext,
  options?: { prefix?: string },
): Promise<readonly Message[]> {
  const prefix = options?.prefix ?? DEFAULT_PREFIX;
  if (!(await hasStorageTables(ctx.db, prefix))) return [];
  const harness = await Harness.open(
    await withSessionWrites(ctx.db, (db) => openStorage(db, prefix)),
    { models: EMPTY_MODELS, registry: createRegistry(), readOnly: true },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    return root ? (await root.context(BACKGROUND_CONTEXT)).messages : [];
  } finally {
    await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
  }
}

/** Read the root conversation as plain `{ role, text }` transcript rows (`[]` before its first turn), in a handler or a view. */
export async function transcript(
  ctx: restate.ActorContext | restate.ViewContext,
  options?: { prefix?: string },
): Promise<TranscriptEntry[]> {
  return toTranscript(await messages(ctx, options));
}

/** Configure a pi-durable agent once at module scope for use in Restate actor handlers. */
export function pi<Tool extends ToolRegistration = ToolRegistration>(options: PiOptions<Tool> = {}): PiAgent {
  const { models, model, instructions, tools, extensions, agent, prefix = DEFAULT_PREFIX, ...harnessOptions } = options;
  const resolvedAgent = resolveAgent(model, instructions, agent);

  async function open(rawCtx: restate.ActorContext): Promise<PiSession> {
    const ctx = unwrapContext(rawCtx);
    const signal = ctx.invocation.cancelSignal;
    if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
    const context = BACKGROUND_CONTEXT;
    const registry = createRegistry<Tool>();
    const resolvedTools = typeof tools === 'function' ? tools(ctx) : tools;
    if (resolvedTools !== undefined) {
      registry.install(defineExtension({ name: 'tools', tools: guardTools(resolvedTools, ctx, signal) }));
    }
    const resolvedExtensions = typeof extensions === 'function' ? extensions(ctx) : extensions;
    if (resolvedExtensions !== undefined) {
      for (const ext of resolvedExtensions) registry.install(guardExtension(ext, ctx, signal));
    }
    const resolvedModels = models ?? (await getDefaultModels());
    const harness = await runWithContext(ctx, async () =>
      Harness.open(
        await openStorage(ctx.db, prefix),
        {
          ...harnessOptions,
          models: resolvedModels,
          registry,
          settings: withDefaultSettings(harnessOptions.settings),
          telemetry: createTelemetry(ctx, signal, harnessOptions.telemetry),
        },
        context,
      ),
    );

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (!signal.aborted) {
        await harness.close(context);
        return;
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
        // Attempt ended: store nothing, close without waiting, return at once.
        void harness.close(context).catch(() => undefined);
      }
    };

    const askInSession = async (message: UserInput, askOptions?: AskOptions): Promise<string> => {
      const requestId = askOptions?.requestId ?? ctx.invocation.id;
      const stopped = Promise.withResolvers<never>();
      const onAbort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (signal.aborted) throw signal.reason;
        const running = runWithContext(ctx, () => runTurn(harness, message, requestId, resolvedAgent, context));
        running.catch(() => undefined);
        return await Promise.race([running, stopped.promise]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const messagesInSession = async (): Promise<readonly Message[]> => {
      const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
      return root ? (await root.context(context)).messages : [];
    };

    return {
      harness,
      context,
      root: () => harness.root(context, { agent: resolvedAgent }),
      ask: askInSession,
      messages: messagesInSession,
      transcript: async () => toTranscript(await messagesInSession()),
      close,
      [Symbol.asyncDispose]: close,
    };
  }

  return {
    open,
    async ask(ctx, message, askOptions) {
      const signal = ctx.invocation.cancelSignal;
      if (signal.aborted && !(signal.reason instanceof restate.CancelledError)) throw signal.reason;
      if (signal.aborted && !(await hasStorageTables(ctx.db, prefix))) throw signal.reason;
      const session = await open(ctx);
      try {
        const answer = await session.ask(message, askOptions);
        await session.close();
        return answer;
      } catch (error) {
        await session.close().catch(() => undefined);
        throw error;
      }
    },
    messages: (ctx) => messages(ctx, { prefix }),
    transcript: (ctx) => transcript(ctx, { prefix }),
  };
}
