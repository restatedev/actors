import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type HarnessOptions,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import * as restate from '@restatedev/actors';
import { withSessionWrites } from '@restatedev/actors/internal';
import { describe, expect, it, vi } from 'vitest';
import { messages, pi, type PiOptions, transcript } from '@restatedev/agents/pi';
import { openStorage } from '../src/pi/storage.ts';
import { createTelemetry } from '../src/pi/telemetry.ts';
import { bankDyingIn, actorOf, type Span, until } from './attempt.ts';
import { callTools, fakeProvider, say, teller, textOf, unavailable } from './fakes/pi.ts';

const bank = restate.actor({ name: 'pi_bank', handlers: {} });
const books = restate.actor({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const MODEL = { provider: 'teller', modelId: 'teller' };
const FAST_RETRY = { retry: { enabled: true, maxRetries: 3, baseDelayMs: 10, maxAgentDelayMs: 50 } };
const NO_RETRY = { retry: { enabled: false } };

const transferTool = (replay: 'safe' | 'unsafe' = 'safe') =>
  defineTool({
    name: 'transfer',
    description: 'Move money between accounts.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay,
    execute: async (move, { callId }) => {
      return {
        output: [
          {
            type: 'text',
            text: await restate.ctx
              .rpc(books, 'main', { idempotencyKey: `${restate.ctx.key}:${callId}` })
              .transfer(move),
          },
        ],
      };
    },
  });

const emptyTool = (
  name: string,
  execute: Parameters<typeof defineTool>[0]['execute'],
  replay: 'safe' | 'unsafe' = 'safe',
) => defineTool({ name, description: name, parameters: obj({}), replay, execute });

function tellerModels() {
  const asked: string[] = [];
  const models = createModels();
  models.setProvider(
    fakeProvider('teller', 'teller', (context) => {
      asked.push(textOf(context.messages.at(-1)!.content));
      return teller(context);
    }),
  );
  return { models, asked };
}

function scripted(
  respond: (
    context: TranscriptContext,
    signal: AbortSignal | undefined,
    n: number,
    modelId: string,
  ) => Promise<AssistantMessage>,
) {
  const requests: { last: string; how?: string }[] = [];
  const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }, { id: 'brisk' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options, _state, model) => {
    faux.appendResponses([reply]);
    const request: { last: string; how?: string } = { last: textOf(context.messages.at(-1)!.content) };
    requests.push(request);
    try {
      const message = await respond(context, options?.signal, requests.length, model.id);
      request.how = 'answered';
      return message;
    } catch {
      request.how = 'aborted';
      return say('');
    }
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, requests };
}

const waitAbort = (signal: AbortSignal | undefined) =>
  new Promise<AssistantMessage>((_resolve, reject) => {
    const stop = () => reject((signal?.reason as Error | undefined) ?? new Error('aborted'));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });

async function killInModel(respond: (n: number) => AssistantMessage) {
  const inModel = Promise.withResolvers<void>();
  const { models, requests } = scripted((_context, signal, n) => {
    if (n === 1) {
      inModel.resolve();
      return waitAbort(signal);
    }
    return Promise.resolve(respond(n));
  });
  const actor = actorOf(bank, async () => undefined);
  const agent = agentOf(models, [], { settings: FAST_RETRY });
  const left = actor.run('inv-left', (ctx) => agent.ask(ctx, 'First'));
  await inModel.promise;
  left.kill();
  await until(() => requests[0]!.how !== undefined, 'first request aborted');
  return { actor, models, requests };
}

/** `tool`, catching what its `execute` throws and returning it as an error result, as many tools do. */
const returning = (tool: ToolRegistration): ToolRegistration => ({
  ...tool,
  execute: async (...args: Parameters<ToolRegistration['execute']>) => {
    try {
      return await tool.execute(...args);
    } catch (error) {
      return { isError: true, output: [{ type: 'text', text: `failed: ${String(error)}` }] };
    }
  },
});

const agentOf = (
  models: ReturnType<typeof createModels>,
  tools: PiOptions['tools'] = [transferTool()],
  extra: Partial<PiOptions> = {},
) => pi({ models, agent: { model: MODEL }, tools, ...extra });

/** Tracks every timer pi arms through `HarnessOptions.setTimer` and reports how many remain live. */
function timerTracker() {
  const live = new Set<ReturnType<typeof setTimeout>>();
  const setTimer: NonNullable<HarnessOptions['setTimer']> = (callback, delayMs) => {
    const handle = setTimeout(() => {
      live.delete(handle);
      callback();
    }, delayMs);
    live.add(handle);
    return () => {
      clearTimeout(handle);
      live.delete(handle);
    };
  };
  return { setTimer, live: () => live.size };
}

async function captureUnhandled(work: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const onReject = (reason: unknown) => void reasons.push(reason);
  process.on('unhandledRejection', onReject);
  try {
    await work();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onReject);
    for (const listener of saved) process.on('unhandledRejection', listener);
  }
  return reasons;
}

describe('ask: turns, storage, and retries', () => {
  it('[T-2][T-6][T-7][T-8][T-9][T-11] answers a new message, stores the conversation, and reads it with messages()', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls } = bankDyingIn(bank, []);
    expect(await actor.run('empty', (ctx) => agent.messages(ctx)).result).toEqual([]);

    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);

    const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    expect(
      stored.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => [m.role, textOf(m.content)]),
    ).toEqual([
      ['user', 'Please move 5 from 1 to 2'],
      ['assistant', 'On it.'],
      ['assistant', 'Done: moved 5'],
    ]);
  });

  it('[T-2][T-12][T-13][A-18] retries after a kill in the model request and answers once', async () => {
    const inModel = Promise.withResolvers<void>();
    const { models, requests } = scripted((context, signal, n) => {
      if (n === 1) {
        inModel.resolve();
        return waitAbort(signal);
      }
      return Promise.resolve(teller(context));
    });
    const agent = agentOf(models, [], { settings: FAST_RETRY });
    const actor = actorOf(bank, async () => undefined);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello'));
    await inModel.promise;
    first.kill();
    await until(() => requests[0]!.how !== undefined, 'first request aborted');
    expect(requests[0]!.how).toBe('aborted');

    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result).toContain('Ask me');
    const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    expect(stored.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('[T-12][T-14][U-3][A-16][A-32] retries after a kill in a replay-safe tool call under the same call id without re-asking the model', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();

    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-14][A-16] answers an unsafe tool call cut off by a kill as interrupted without running it again', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models, [transferTool('unsafe')]);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const run = (ctx: restate.ActorContext) => agent.ask(ctx, 'Please move 5 from 1 to 2');
    const first = actor.run('inv1', run);
    await inTool(1);
    first.kill();

    expect(await actor.run('inv1', run).result).toContain('interrupted');
    expect(calls).toHaveLength(1);
    expect(asked[1]).toContain('interrupted');
  });

  it('[T-2][T-12][A-15] retries after the run ended: returns the stored answer without a model request', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    const first = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result;
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result).toBe(first);
    expect(asked).toEqual(['Hello']);
  });

  it('[T-3][A-15] asking the same request id twice in one attempt or across invocations returns the first answer', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    const [a, b] = await actor.run('inv1', async (ctx) => [
      await agent.ask(ctx, 'First'),
      await agent.ask(ctx, 'Ignored second'),
    ]).result;
    expect(b).toBe(a);
    expect(await actor.run('inv2', (ctx) => agent.ask(ctx, 'Ignored third', { requestId: 'inv1' })).result).toBe(a);
    expect(asked).toEqual(['First']);
  });

  it('[T-2][T-3][T-12] two different request ids in one invocation both run and survive a crash in the second', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const run = async (ctx: restate.ActorContext) => {
      await using session = await agent.open(ctx);
      return [
        await session.ask('Hello', { requestId: `${ctx.invocation.id}:1` }),
        await session.ask('Please move 3 from 1 to 2', { requestId: `${ctx.invocation.id}:2` }),
      ];
    };
    const first = actor.run('inv1', run);
    await inTool(1);
    first.kill();
    const [one, two] = await actor.run('inv1', run).result;
    expect(one).toContain('Ask me');
    expect(two).toBe('Done: moved 3');
    expect(asked).toEqual(['Hello', 'Please move 3 from 1 to 2', 'moved 3']);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-11][T-15] an unanswered turn rejects with a TerminalError naming pi reason only, not provider detail', async () => {
    const secret = 'provider error echoing secret-prompt-token';
    const { models } = scripted(async () => unavailable(secret));
    const agent = agentOf(models, [], { settings: NO_RETRY });
    const spans: Span[] = [];
    const error = await actorOf(bank, async () => undefined)
      .run('inv1', (ctx) => agent.ask(ctx, 'Hello'), { spans })
      .result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect((error as Error).message).toBe('unanswered: model_error');
    expect((error as Error).message).not.toContain(secret);
    expect(spans).toEqual([{ name: 'model teller/teller', failure: secret }]);
  });

  it('[T-11][A-17] sets restartLimit to Infinity by default, and honours a caller restartLimit', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const { actor, inTool } = bankDyingIn(bank, [1, 2, 3, 4, 5, 6]);
    const move = (ctx: restate.ActorContext) => agent.ask(ctx, 'Please move 5 from 1 to 2');
    for (let i = 1; i <= 6; i++) {
      const attempt = actor.run('inv1', move);
      await inTool(i);
      attempt.kill();
    }
    expect(await actor.run('inv1', move).result).toBe('Done: moved 5');

    const limited = tellerModels();
    const limitedAgent = agentOf(limited.models, [transferTool()], { settings: { restartLimit: 1 } });
    const { actor: o2, calls: c2, inTool: inTool2 } = bankDyingIn(bank, [1]);
    const moveLimited = (ctx: restate.ActorContext) => limitedAgent.ask(ctx, 'Please move 5 from 1 to 2');
    const cut = o2.run('inv1', moveLimited);
    await inTool2(1);
    cut.kill();
    expect(await o2.run('inv1', moveLimited).result).toContain('interrupted');
    expect(c2).toHaveLength(1);
  });

  it('[T-11][A-46] keeps the agent a conversation was created with until Harness.root().configure changes it', async () => {
    const seen: string[] = [];
    const { models } = scripted(async (_ctx, _signal, _n, modelId) => {
      seen.push(modelId);
      return say(`by ${modelId}`);
    });
    const actor = actorOf(bank, async () => undefined);
    const brisk = { provider: 'teller', modelId: 'brisk' };
    const firstAgent = pi({ models, agent: { model: MODEL } });
    const secondAgent = pi({ models, agent: { model: brisk } });
    expect(await actor.run('inv1', (ctx) => firstAgent.ask(ctx, 'Hi')).result).toBe('by teller');
    expect(await actor.run('inv2', (ctx) => secondAgent.ask(ctx, 'Hi')).result).toBe('by teller');

    await actor.run('cfg', async (ctx) => {
      await using session = await firstAgent.open(ctx);
      await (await session.root()).configure({ model: brisk }, session.context);
    }).result;
    expect(await actor.run('inv3', (ctx) => pi({ models }).ask(ctx, 'Hi')).result).toBe('by brisk');
    expect(seen).toEqual(['teller', 'teller', 'brisk']);
  });

  it('[T-12][T-14][A-17][A-32] a run left by a killed invocation finishes when the next message arrives, reusing ${ctx.key}:${callId}', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const left = actor.run('inv-left', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    left.kill();

    expect(await actor.run('inv-next', (ctx) => agent.ask(ctx, 'Hello')).result).toContain('Ask me');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5', 'Hello']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-11][T-12][A-17] a run left by a killed invocation that fails on resume still answers the next message', async () => {
    const { actor, models, requests } = await killInModel((n) =>
      n === 2 ? unavailable('400 Bad Request') : say('Second answer'),
    );
    const agent = agentOf(models, [], { settings: FAST_RETRY });
    expect(await actor.run('inv-next', (ctx) => agent.ask(ctx, 'Second')).result).toBe('Second answer');
    expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Second']);

    const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    expect(
      stored.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => [m.role, textOf(m.content)]),
    ).toEqual([
      ['user', 'First'],
      ['user', 'Second'],
      ['assistant', 'Second answer'],
    ]);
  });

  it('[T-11][T-12][T-15] a run left by a killed invocation that fails on resume, followed by a failing next message, rejects with model_error', async () => {
    const { actor, models, requests } = await killInModel(() => unavailable('400 Bad Request'));
    const agent = agentOf(models, [], { settings: () => FAST_RETRY });
    const error = await actor.run('inv-next', (ctx) => agent.ask(ctx, 'Second')).result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect((error as Error).message).toBe('unanswered: model_error');
    expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Second']);
  });

  it('[T-11][T-12][A-17] honours a caller afterFailedRun', async () => {
    for (const asFn of [false, true]) {
      const withdraw = { ...FAST_RETRY, afterFailedRun: 'withdraw' as const };
      const settings: HarnessOptions['settings'] = asFn ? () => withdraw : withdraw;
      const { actor, models, requests } = await killInModel((n) =>
        n === 2 ? unavailable('400 Bad Request') : say('Third answer'),
      );
      const agent = agentOf(models, [], { settings });
      const error = await actor.run('inv-next', (ctx) => agent.ask(ctx, 'Second')).result.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(restate.TerminalError);
      expect((error as Error).message).toBe('unanswered: run_failed');
      expect(requests.map((r) => r.last)).toEqual(['First', 'First']);

      expect(await actor.run('inv-third', (ctx) => agent.ask(ctx, 'Third')).result).toBe('Third answer');
      expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Third']);
    }
  });
});

describe('keep-alive of model requests and tools', () => {
  it.each([false, true])(
    '[U-1][U-2] keeps each model request alive and leaves the tool body at 0 so a plain ctx.rpc suspends (flaky model retry = %s)',
    async (flaky) => {
      const inModel: number[] = [];
      const inTool: number[] = [];
      const actor = actorOf(bank, async () => 'audited');
      const { models } = scripted(async (context, _signal, n) => {
        inModel.push(actor.open());
        if (flaky && n === 1) return unavailable('503 Service Unavailable');
        const last = context.messages.at(-1)!;
        return last.role === 'toolResult' ? say(`Done: ${textOf(last.content)}`) : callTools([['audit', {}]]);
      });
      const audit = emptyTool('audit', async () => {
        inTool.push(actor.open());
        await restate.ctx
          .rpc(books, 'main', { idempotencyKey: `${restate.ctx.key}:audit` })
          .transfer({ from: 1, to: 2, amount: 1 });
        await restate.ctx.working(async () => {
          inTool.push(actor.open());
        });
        inTool.push(actor.open());
        return { output: [{ type: 'text', text: 'audited' }] };
      });
      const agent = agentOf(models, [audit], { settings: FAST_RETRY });
      expect(await actor.run(`inv-${flaky}`, (ctx) => agent.ask(ctx, 'audit please')).result).toBe('Done: audited');
      expect(inModel).toEqual(flaky ? [1, 1, 1] : [1, 1]);
      expect(inTool).toEqual([0, 1, 0]);
      expect(actor.open()).toBe(0);
    },
  );

  it('[U-1][U-7] a tool is kept alive only when it wraps its work in ctx.working, beside a sibling awaiting ctx.rpc', async () => {
    for (const wrapped of [false, true]) {
      const waiterReady = Promise.withResolvers<void>();
      const releaseWaiter = Promise.withResolvers<void>();
      let openDuringWorker = -1;
      const { models } = scripted(async (context) =>
        context.messages.some((m) => m.role === 'toolResult')
          ? say('done')
          : callTools([
              ['waiter', {}],
              ['worker', {}],
            ]),
      );
      const actor = actorOf(bank, async () => undefined);
      const doWork = async () => {
        await waiterReady.promise;
        openDuringWorker = actor.open();
        releaseWaiter.resolve();
        return { output: [{ type: 'text' as const, text: 'worked' }] };
      };
      const agent = agentOf(models, [
        emptyTool('waiter', async () => {
          waiterReady.resolve();
          await releaseWaiter.promise;
          return { output: [{ type: 'text', text: 'waited' }] };
        }),
        emptyTool('worker', () => (wrapped ? restate.ctx.working(doWork) : doWork())),
      ]);
      await actor.run(`inv-${wrapped}`, (ctx) => agent.ask(ctx, 'run both')).result;
      expect(openDuringWorker).toBe(wrapped ? 1 : 0);
    }
  });
});

describe('cancellation, shutdown, timers, and unhandled rejections', () => {
  it('[C-7][C-8][C-10] cancellation already known when ask starts stores pi abort so the next message does not resume the run', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const attempt1 = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    attempt1.kill();

    const attempt2 = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), {
      cancelled: true,
    });
    await expect(attempt2.result).rejects.toBeInstanceOf(restate.CancelledError);

    expect(await actor.run('inv2', (ctx) => agent.ask(ctx, 'Hello')).result).toContain('Ask me');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
  });

  it('[C-7][C-8][T-12] a ctx.db call before ask succeeds on a cancelled retry so ask still stores pi abort; an earlier ctx.rpc takes the cancellation before ask and leaves pi un-aborted', async () => {
    // 1. ctx.db before ask: succeeds, ask still aborts pi, next message does not resume the run.
    {
      const { models, asked } = tellerModels();
      const agent = agentOf(models);
      const { actor, inTool } = bankDyingIn(bank, [2]);
      await actor.run('init', (ctx) => ctx.db.execute('CREATE TABLE turns (id TEXT PRIMARY KEY)')).result;
      const chat = async (ctx: restate.ActorContext, message: string) => {
        await ctx.db.execute('INSERT OR IGNORE INTO turns (id) VALUES (?)', [ctx.invocation.id]);
        return agent.ask(ctx, message);
      };

      const attempt1 = actor.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
      await inTool(2);
      attempt1.kill();

      const attempt2 = actor.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), { cancelled: true });
      await expect(attempt2.result).rejects.toBeInstanceOf(restate.CancelledError);

      expect(await actor.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toContain('Ask me');
      expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
    }

    // 2. ctx.rpc before ask: rejects with CancelledError before ask runs, so the next message finishes the run first.
    {
      const { models, asked } = tellerModels();
      const agent = agentOf(models);
      const { actor, calls, inTool } = bankDyingIn(bank, [1]);
      const chat = async (ctx: restate.ActorContext, message: string, preRpc = false) => {
        if (preRpc) await ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 1 });
        return agent.ask(ctx, message);
      };

      const attempt1 = actor.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
      await inTool(1);
      attempt1.kill();

      const attempt2 = actor.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2', true), { cancelled: true });
      await expect(attempt2.result).rejects.toBeInstanceOf(restate.CancelledError);

      expect(await actor.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toContain('Ask me');
      expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5', 'Hello']);
      expect(calls).toHaveLength(2);
      expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    }
  });

  it('[C-1] a rejection from pi abort during cancellation still closes the Harness and ends with CancelledError', async () => {
    const timers = timerTracker();
    const inModel = Promise.withResolvers<void>();
    const { models } = scripted((_context, signal) => {
      inModel.resolve();
      return waitAbort(signal);
    });
    const agent = agentOf(models, [], { settings: FAST_RETRY, setTimer: timers.setTimer });
    const realOpen = Harness.open.bind(Harness);
    let closeCalls = 0;
    const openSpy = vi.spyOn(Harness, 'open').mockImplementationOnce(async (...args) => {
      const harness = await realOpen(...args);
      const realClose = harness.close.bind(harness);
      vi.spyOn(harness, 'close').mockImplementation((ctx) => {
        closeCalls++;
        return realClose(ctx);
      });
      const realConversation = harness.conversation.bind(harness);
      vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
        const conv = await realConversation(id, ctx);
        if (conv) vi.spyOn(conv, 'abort').mockRejectedValueOnce(new Error('abort failed'));
        return conv;
      });
      return harness;
    });
    try {
      const run = actorOf(bank, async () => undefined).run('inv1', (ctx) => agent.ask(ctx, 'Hello'));
      await inModel.promise;
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      expect(closeCalls).toBe(1);
      expect(timers.live()).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('[C-6] cancellation delivered while pi commits tool intent does not run the tool or issue its ctx.rpc', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    let cancelled = false;
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), {
      spans,
      onSync: async () => {
        // The commit right after the tool span opens is pi's tool-intent commit, just before `tool.execute`.
        if (!cancelled && spans.some((s) => s.name === 'tool transfer')) {
          cancelled = true;
          run.cancel();
        }
      },
    });
    const outcome = await Promise.race([
      run.result.then(
        () => 'resolved',
        (error: unknown) => (error instanceof restate.CancelledError ? 'cancelled' : String(error)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
    ]);
    expect(cancelled).toBe(true);
    expect(outcome).toBe('cancelled');
    expect(calls).toHaveLength(0);
    expect(asked).toEqual(['Please move 5 from 1 to 2']);
  });

  it.each([
    ['throws', () => transferTool()],
    ['catches the failure and returns it as its result', () => returning(transferTool())],
  ] as const)(
    '[C-6] cancellation during a tool ctx.rpc, in a tool that %s: pi does not answer it to the model',
    async (_how, toolOf) => {
      const { models, asked } = tellerModels();
      const agent = agentOf(models, [toolOf()]);
      const { actor, inTool } = bankDyingIn(bank, [1]);
      const realOpen = Harness.open.bind(Harness);
      const openSpy = vi.spyOn(Harness, 'open').mockImplementationOnce(async (...args) => {
        const harness = await realOpen(...args);
        const realConversation = harness.conversation.bind(harness);
        vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return realConversation(id, ctx);
        });
        return harness;
      });
      try {
        const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
        await inTool(1);
        run.cancel();
        await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
        expect(asked).toEqual(['Please move 5 from 1 to 2']);
        const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
        expect(stored.filter((m) => m.role === 'assistant').map((m) => textOf(m.content))).toEqual(['On it.']);
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('[C-9] cancellation after ask returned leaves ctx.db working, rejects the next ctx.rpc, and returning still answers', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const afterAsk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let rpcError: unknown;
    const run = actorOf(bank, async () => undefined).run('inv1', async (ctx) => {
      const answer = await agent.ask(ctx, 'Hello');
      afterAsk.resolve();
      await release.promise;
      expect(ctx.invocation.cancelSignal.aborted).toBe(true);
      await ctx.db.get('SELECT 1');
      try {
        await ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 1 });
      } catch (error) {
        rpcError = error;
      }
      return answer;
    });
    await afterAsk.promise;
    run.cancel();
    release.resolve();
    expect(await run.result).toContain('Ask me');
    expect(rpcError).toBeInstanceOf(restate.CancelledError);
  });

  it.each([
    ['cancel', 'model'],
    ['kill', 'model'],
    ['kill', 'backoff'],
    ['cancel', 'backoff'],
  ] as const)('[C-1][C-4] %s during %s leaves no unhandled rejection and no pi timer running', async (how, phase) => {
    const timers = timerTracker();
    const ready = Promise.withResolvers<void>();
    const { models } = scripted((_context, signal) => {
      if (phase === 'backoff') return Promise.resolve(unavailable('503 Service Unavailable'));
      ready.resolve();
      return waitAbort(signal);
    });
    const settings =
      phase === 'backoff'
        ? { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000, maxAgentDelayMs: 60_000 } }
        : FAST_RETRY;
    const agent = agentOf(models, [], { settings, setTimer: timers.setTimer });
    const actor = actorOf(bank, async () => undefined);
    const unhandled = await captureUnhandled(async () => {
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello'));
      if (phase === 'backoff') await until(() => timers.live() > 0, 'pi backoff timer armed', 2_000);
      else await ready.promise;
      if (how === 'cancel') run.cancel();
      else run.kill();
      await run.result.catch(() => undefined);
      await until(() => timers.live() === 0, 'all pi timers disarmed', 2_000);
    });
    expect(unhandled).toEqual([]);
    expect(timers.live()).toBe(0);
  });
});

describe('spans', () => {
  it('[T-39] records model and tool spans in order, records errors and aborted, and produces the same turn with and without spans', async () => {
    const results: { answer: string; asked: string[]; commits: number }[] = [];
    let observedSpans: Span[] = [];
    for (const withSpans of [true, false]) {
      const { models, asked } = tellerModels();
      const agent = agentOf(models, [transferTool()]);
      const { actor } = bankDyingIn(bank, []);
      const spans: Span[] = [];
      let commits = 0;
      const answer = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), {
        ...(withSpans ? { spans } : {}),
        onSync: async () => void commits++,
      }).result;
      results.push({ answer, asked, commits });
      if (withSpans) observedSpans = spans;
    }
    expect(results[0]).toEqual(results[1]);
    expect(observedSpans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool transfer' },
      { name: 'model teller/teller' },
    ]);

    // Tool that throws: tool span ends with failure; turn completes.
    const brokenSpans: Span[] = [];
    const { models: brokenModels } = scripted(async (context) =>
      context.messages.some((m) => m.role === 'toolResult') ? say('recovered') : callTools([['broken', {}]]),
    );
    const brokenTool = emptyTool('broken', async () => {
      throw new Error('boom');
    });
    expect(
      await actorOf(bank, async () => undefined).run(
        'inv1',
        (ctx) => agentOf(brokenModels, [brokenTool]).ask(ctx, 'go'),
        { spans: brokenSpans },
      ).result,
    ).toBe('recovered');
    expect(brokenSpans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool broken', failure: 'Tool broken threw' },
      { name: 'model teller/teller' },
    ]);

    // Cancelled during a model request: model span ends as 'aborted'.
    const cancelSpans: Span[] = [];
    const inReq = Promise.withResolvers<void>();
    const { models: cancelModels } = scripted((_ctx, signal) => {
      inReq.resolve();
      return waitAbort(signal);
    });
    const run = actorOf(bank, async () => undefined).run('inv1', (ctx) => agentOf(cancelModels, []).ask(ctx, 'wait'), {
      spans: cancelSpans,
    });
    await inReq.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(cancelSpans).toEqual([{ name: 'model teller/teller', failure: 'aborted' }]);

    // Cancelled during a tool's work: tool span ends as 'aborted'.
    const toolCancelSpans: Span[] = [];
    const inWork = Promise.withResolvers<void>();
    const { models: toolCancelModels } = scripted(async () => callTools([['slow_work', {}]]));
    const slowWork = emptyTool('slow_work', async (_args, _api, context) => {
      inWork.resolve();
      await waitAbort(context.abortSignal);
      return { output: [] };
    });
    const toolRun = actorOf(bank, async () => undefined).run(
      'inv1',
      (ctx) => agentOf(toolCancelModels, [slowWork]).ask(ctx, 'go'),
      { spans: toolCancelSpans },
    );
    await inWork.promise;
    toolRun.cancel();
    await expect(toolRun.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(toolCancelSpans).toEqual([{ name: 'model teller/teller' }, { name: 'tool slow_work', failure: 'aborted' }]);
  });
});

describe('pi() ergonomics: restate.ctx, extensions, open(), messages(), and telemetry composition', () => {
  it('restate.ctx throws outside a handler and returns the current invocation context inside tools', async () => {
    expect(() => restate.ctx.key).toThrow(/only available inside an actor handler/);

    const seen: { key: string; id: string }[] = [];
    const { models } = scripted(async (context) =>
      context.messages.some((m) => m.role === 'toolResult') ? say('done') : callTools([['inspect', {}]]),
    );
    const inspect = emptyTool('inspect', async () => {
      seen.push({ key: restate.ctx.key, id: restate.ctx.invocation.id });
      return { output: [{ type: 'text', text: `${restate.ctx.key}:${restate.ctx.invocation.id}` }] };
    });
    const agent = agentOf(models, [inspect]);
    const actor = actorOf(bank, async () => undefined, 'alice');
    expect(await actor.run('inv-42', (ctx) => agent.ask(ctx, 'go')).result).toBe('done');
    expect(seen).toEqual([{ key: 'alice', id: 'inv-42' }]);
  });

  it('supports static and per-invocation extensions and guards tools inside extensions on cancellation', async () => {
    const { models, asked } = tellerModels();
    const ext = defineExtension({ name: 'banking', tools: [transferTool()] });
    const agent = pi({ models, agent: { model: MODEL }, extensions: [ext] });
    const { actor, calls } = bankDyingIn(bank, []);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);

    // Cancellation while pi commits tool intent guards tools installed via `extensions`.
    const { models: cancelModels, asked: cancelAsked } = tellerModels();
    const cancelAgent = pi({
      models: cancelModels,
      agent: { model: MODEL },
      extensions: () => [defineExtension({ name: 'banking', tools: [transferTool()] })],
    });
    const { actor: cancelActor, calls: cancelCalls } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    let cancelled = false;
    const run = cancelActor.run('inv-cancel', (ctx) => cancelAgent.ask(ctx, 'Please move 5 from 1 to 2'), {
      spans,
      onSync: async () => {
        if (!cancelled && spans.some((s) => s.name === 'tool transfer')) {
          cancelled = true;
          run.cancel();
        }
      },
    });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(cancelled).toBe(true);
    expect(cancelCalls).toHaveLength(0);
    expect(cancelAsked).toEqual(['Please move 5 from 1 to 2']);
  });

  it('messages(ctx) and fresh-cancelled ask() do not create tables on an empty key', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models, []);
    const actor = actorOf(bank, async () => undefined);

    expect(await actor.run('read-empty', (ctx) => messages(ctx)).result).toEqual([]);
    expect(await actor.run('agent-read-empty', (ctx) => agent.messages(ctx)).result).toEqual([]);

    const cancelled = actor.run('cancel-empty', (ctx) => agent.ask(ctx, 'never'), { cancelled: true });
    await expect(cancelled.result).rejects.toBeInstanceOf(restate.CancelledError);

    const tables = await actor.run('check', (ctx) =>
      ctx.db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"),
    ).result;
    expect(tables).toEqual([]);
  });

  it('open(ctx) keeps Harness wired across multiple turns, messages(), and root() operations with await using', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    const result = await actor.run('inv1', async (ctx) => {
      await using session = await agent.open(ctx);
      expect(await session.messages()).toEqual([]);
      const first = await session.ask('Hello');
      const second = await session.ask('Please move 2 from 1 to 3', { requestId: `${ctx.invocation.id}:2` });
      const stored = await session.messages();
      return { first, second, count: stored.filter((m) => m.role === 'user').length };
    }).result;
    expect(result).toEqual({ first: expect.stringContaining('Ask me'), second: 'Done: moved 2', count: 2 });
    expect(asked).toEqual(['Hello', 'Please move 2 from 1 to 3', 'moved 2']);
  });

  it('composes caller telemetry with Restate UI spans and model keep-alive', async () => {
    const { models } = tellerModels();
    const { actor } = bankDyingIn(bank, []);
    const customSpans: string[] = [];
    type StartSpan = NonNullable<HarnessOptions['telemetry']>['startSpan'];
    const startSpan: StartSpan = (options, callback) => {
      customSpans.push(options.name);
      return Promise.resolve(
        callback({
          startSpan,
          addLink() {},
          addEvent() {},
          setAttributes() {},
          setStatus() {},
        }),
      );
    };
    const customTelemetry: NonNullable<HarnessOptions['telemetry']> = { startSpan };
    const agent = agentOf(models, [transferTool()], { telemetry: customTelemetry });
    const restateSpans: Span[] = [];
    expect(
      await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), { spans: restateSpans }).result,
    ).toBe('Done: moved 5');
    expect(restateSpans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool transfer' },
      { name: 'model teller/teller' },
    ]);
    expect(customSpans).toContain('pi.ai.request');
    expect(customSpans).toContain('pi.durable.phase');
  });

  it('accepts ambient restate.ctx in ask() without recursing', async () => {
    const { models } = tellerModels();
    const { actor, calls } = bankDyingIn(bank, []);
    const agent = agentOf(models);
    const reply = await actor.run('inv-ambient', () => agent.ask(restate.ctx, 'Please move 5 from 1 to 2')).result;
    expect(reply).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
  });

  it('preserves caller telemetry metrics, propagation (inject/extract), and unwrapped span links', async () => {
    const actor = actorOf(bank, async () => undefined);
    const restateSpans: Span[] = [];
    const seenInjected: unknown[] = [];
    const seenLinks: unknown[] = [];
    let workingCalls = 0;

    type Inner = NonNullable<HarnessOptions['telemetry']>;
    const metrics: NonNullable<Inner['metrics']> = {
      counter: () => ({ add() {} }),
      upDownCounter: () => ({ add() {} }),
      histogram: () => ({ record() {} }),
    };
    const makeInner = (tag: string): Inner => {
      const inner: Inner = {
        metrics,
        propagation: {
          inject: (context) => {
            seenInjected.push(context);
            return { traceparent: tag };
          },
          extract: (carrier) => makeInner(`extracted:${carrier?.traceparent ?? ''}`),
        },
        startSpan: (options, callback) => {
          if (options.links) seenLinks.push(...options.links.map((l) => l.context));
          const span: Parameters<typeof callback>[0] = {
            metrics,
            propagation: inner.propagation,
            startSpan: (opts, cb) => inner.startSpan(opts, cb),
            addLink: (link) => {
              seenLinks.push(link.context);
            },
            addEvent() {},
            setAttributes() {},
            setStatus() {},
          };
          return Promise.resolve(callback(span));
        },
      };
      return inner;
    };

    const rootInner = makeInner('root');
    await actor.run(
      'inv-telemetry',
      async (ctx) => {
        const trackedCtx: restate.ActorContext = {
          ...ctx,
          working: (fn) => {
            workingCalls++;
            return ctx.working(fn);
          },
        };
        const wrapped = createTelemetry(trackedCtx, ctx.invocation.cancelSignal, rootInner);
        expect(wrapped.metrics).toBe(metrics);
        expect(wrapped.propagation).toBeDefined();

        // inject unwraps the wrapped context before calling inner.propagation.inject
        const carrier = wrapped.propagation!.inject(wrapped);
        expect(carrier).toEqual({ traceparent: 'root' });
        expect(seenInjected).toEqual([rootInner]);

        // extract re-wraps the extracted context so model spans still keep-alive and record Restate spans
        const extracted = wrapped.propagation!.extract(carrier);
        expect(extracted.metrics).toBe(metrics);
        await extracted.startSpan(
          {
            name: 'pi.ai.request',
            attributes: { provider: 'teller', model: 'teller' },
            links: [{ context: wrapped }],
          },
          async (span) => {
            span.addLink({ context: extracted });
            // inject on a wrapped span unwraps to the inner span
            const spanCarrier = span.propagation!.inject(span);
            expect(spanCarrier).toEqual({ traceparent: 'extracted:root' });
          },
        );
      },
      { spans: restateSpans },
    ).result;

    expect(workingCalls).toBe(1);
    expect(restateSpans).toEqual([{ name: 'model teller/teller' }]);
    // Links passed to inner received unwrapped contexts, not our wrapper objects
    expect(seenLinks[0]).toBe(rootInner);
    expect(seenLinks).toHaveLength(2);
    expect(seenInjected).toHaveLength(2);
    expect(seenInjected[1]).not.toBe(rootInner);
  });

  it('accepts model as "provider/modelId", instructions shorthand, and defaults models to builtinModels()', async () => {
    expect(() => pi({ model: 'missing-slash' as `${string}/${string}` })).toThrow(/Invalid model/);
    expect(() => pi({ model: '/model' })).toThrow(/Invalid model/);
    expect(() => pi({ model: 'provider/' })).toThrow(/Invalid model/);

    const { models } = tellerModels();
    const { actor } = bankDyingIn(bank, []);
    const stringModelAgent = pi({
      models,
      model: 'teller/teller',
      instructions: 'Answer briefly.',
      tools: [transferTool()],
    });
    expect(await actor.run('inv-str', (ctx) => stringModelAgent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe(
      'Done: moved 5',
    );
    const configured = await actor.run('inv-inspect', async (ctx) => {
      await using session = await stringModelAgent.open(ctx);
      const root = await session.root();
      return root.agent(session.context);
    }).result;
    expect(configured.model).toEqual({ provider: 'teller', modelId: 'teller' });
    expect(configured.instructions).toBe('Answer briefly.');

    // Multi-slash model ids split on the first slash (e.g. OpenRouter ids).
    const multiSlash = pi({ model: 'openrouter/anthropic/claude-sonnet-4-5' });
    const multiConfigured = await actorOf(bank, async () => undefined).run('inv-multi', async (ctx) => {
      await using session = await multiSlash.open(ctx);
      const root = await session.root();
      return root.agent(session.context);
    }).result;
    expect(multiConfigured.model).toEqual({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4-5' });

    // Omitting `models` defaults to pi-ai's built-in provider registry.
    const defaultAgent = pi({ model: 'openai/gpt-6-sol' });
    const defaultCheck = await actorOf(bank, async () => undefined).run('inv-default', async (ctx) => {
      await using session = await defaultAgent.open(ctx);
      const root = await session.root();
      const agentState = await root.agent(session.context);
      return {
        model: agentState.model,
        hasOpenAi: session.harness !== undefined,
      };
    }).result;
    expect(defaultCheck).toEqual({ model: { provider: 'openai', modelId: 'gpt-6-sol' }, hasOpenAi: true });
  });
});

/** The actor's state as stored, for comparing byte for byte. */
const storedState = (map: Map<string, Uint8Array>) =>
  new Map([...map].map(([k, v]) => [k, Buffer.from(v).toString('hex')]));

/** The user and assistant messages as [role, text], and the tool calls and results by name. */
const shape = (all: readonly { role: string; content: unknown }[]) =>
  all.map((m) =>
    m.role === 'toolResult'
      ? ['toolResult', textOf(m.content as never)]
      : m.role === 'assistant'
        ? [
            'assistant',
            textOf(m.content as never),
            ...(m.content as { type: string; name?: string }[]).flatMap((c) => (c.type === 'toolCall' ? [c.name] : [])),
          ]
        : [m.role, textOf(m.content as never)],
  );

/** Every statement through `db`, and through its transactions, given to `log`. */
function traced(db: restate.Database, log: (sql: string) => void): restate.Database {
  const over = (target: restate.DatabaseWriter): restate.DatabaseWriter => ({
    query: (sql, params) => (log(sql), target.query(sql, params)),
    get: (sql, params) => (log(sql), target.get(sql, params)),
    values: (sql, params) => (log(sql), target.values(sql, params)),
    execute: (sql, params) => (log(sql), target.execute(sql, params)),
  });
  return { ...over(db), transaction: (body) => db.transaction((tx) => body({ ...over(tx), send: tx.send })) };
}

const isRead = (sql: string) => /^\s*(SELECT|WITH)\b/i.test(sql);

/** pi's tables as a key at pi-durable's schema version 1 has them: the table `tasks` before 2, the strings before 3. */
const DOWNGRADE_TO_1 = [
  `CREATE TABLE restate_pi_tasks_v1 (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'completing', 'terminal')),
    abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
    background INTEGER NOT NULL CHECK (background IN (0, 1)),
    record TEXT NOT NULL CHECK (json_valid(record))
  ) STRICT`,
  `INSERT INTO restate_pi_tasks_v1 SELECT id, conversation_id, json_quote(kind), status, abort_requested, background, record
    FROM restate_pi_tasks`,
  'DROP TABLE restate_pi_tasks',
  'ALTER TABLE restate_pi_tasks_v1 RENAME TO restate_pi_tasks',
  'CREATE INDEX restate_pi_tasks_by_status ON restate_pi_tasks (status, id)',
  'CREATE INDEX restate_pi_tasks_by_conversation ON restate_pi_tasks (conversation_id, id)',
  'CREATE INDEX restate_pi_tasks_by_kind ON restate_pi_tasks (kind, id)',
  'CREATE INDEX restate_pi_tasks_by_abort_requested ON restate_pi_tasks (abort_requested, id)',
  'CREATE INDEX restate_pi_tasks_by_background ON restate_pi_tasks (background, id)',
  'UPDATE restate_pi_submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL',
  'UPDATE restate_pi_documents SET kind = json_quote(kind), key_value = json_quote(key_value)',
  'UPDATE restate_pi_durable_schema SET version = 1',
];

const VERSION = 'SELECT version FROM restate_pi_durable_schema';

describe('messages() and transcript() in a view', () => {
  it('[T-6][T-7] a key never written: [] in a view, and the key stays empty', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const actor = actorOf(bank, async () => undefined);
    expect(await actor.read((view) => agent.messages(view))).toEqual([]);
    expect(await actor.read((view) => agent.transcript(view))).toEqual([]);
    expect(await actor.read((view) => messages(view))).toEqual([]);
    expect(actor.map.size).toBe(0);
  });

  it('[T-6][T-7][S-47] a finished turn with a tool call: the view reads what the handler reads, and stores nothing', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    const inHandler = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    const before = storedState(actor.map);
    const inView = await actor.read((view) => agent.messages(view));
    expect(inView).toEqual(inHandler);
    // pi's context starts with the system prompt, empty here, when the agent has tools.
    expect(shape(inView)).toEqual([
      ['system', ''],
      ['user', 'Please move 5 from 1 to 2'],
      ['assistant', 'On it.', 'transfer'],
      ['toolResult', 'moved 5'],
      ['assistant', 'Done: moved 5'],
    ]);
    expect(await actor.read((view) => transcript(view))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);
    expect(storedState(actor.map)).toEqual(before);
  });

  it('[T-49] a turn inside its model request: the view answers at once with the user message, and the turn goes on unchanged', async () => {
    const inModel = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { models, requests } = scripted(async (context, _signal, n) => {
      if (n === 1) {
        inModel.resolve();
        await release.promise;
      }
      return teller(context);
    });
    const agent = agentOf(models, [], { settings: NO_RETRY });
    const actor = actorOf(bank, async () => undefined);
    const turn = actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello'));
    await inModel.promise;
    const before = storedState(actor.map);
    // Answers while the model request is held: it does not wait for the turn.
    const during = await actor.read((view) => agent.messages(view));
    expect(storedState(actor.map)).toEqual(before);
    expect(shape(during)).toEqual([['user', 'Hello']]);
    release.resolve();
    expect(await turn.result).toContain('Ask me');
    expect(requests).toHaveLength(1);
    const after = await actor.read((view) => agent.messages(view));
    expect(shape(after)).toEqual([
      ['user', 'Hello'],
      ['assistant', 'Ask me to "move 5 from 1 to 2", or to "audit" the books.'],
    ]);
  });

  it('[T-49] a turn inside its tool: the view answers at once with the user message and the tool call, whose result pi gives as unavailable', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const inTool = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const actor = actorOf(bank, async (call) => {
      inTool.resolve();
      await release.promise;
      return `moved ${(call.parameter as { amount: number }).amount}`;
    });
    const turn = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool.promise;
    const before = storedState(actor.map);
    const during = await actor.read((view) => agent.messages(view));
    expect(storedState(actor.map)).toEqual(before);
    // pi's context() closes the call that has no result yet with a placeholder of its own, which is not stored.
    expect(shape(during)).toEqual([
      ['system', ''],
      ['user', 'Please move 5 from 1 to 2'],
      ['assistant', 'On it.', 'transfer'],
      ['toolResult', 'Tool result unavailable: history ends before this call completed.'],
    ]);
    expect(await actor.read((view) => agent.transcript(view))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
    ]);
    release.resolve();
    expect(await turn.result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
  });

  it('[T-49] a turn cut off by a kill in its tool: the view reads it without resuming it, asks nothing, stores nothing; the next handler resumes it', async () => {
    const { models, asked } = tellerModels();
    const agent = agentOf(models);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});
    const before = storedState(actor.map);
    expect(await actor.read((view) => agent.transcript(view))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
    ]);
    expect(storedState(actor.map)).toEqual(before);
    expect(asked).toEqual(['Please move 5 from 1 to 2']);
    expect(calls).toHaveLength(1);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
  });

  it('[T-6][S-47] a key at pi schema version 1: the view migrates in its session (2, 3) and reads, storing nothing; the next handler migrates', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result;
    const current = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    await actor.run('downgrade', (ctx) =>
      ctx.db.transaction(async (tx) => {
        for (const statement of DOWNGRADE_TO_1) await tx.execute(statement);
      }),
    ).result;
    const before = storedState(actor.map);
    const seen = await actor.read(async (view) => ({
      messages: await agent.messages(view),
      // The view's session holds pi's tables as migrated.
      version: await view.db.values(VERSION),
    }));
    expect(seen).toEqual({ messages: current, version: [[3]] });
    expect(storedState(actor.map)).toEqual(before);
    expect(await actor.read((view) => view.db.values(VERSION))).toEqual([[1]]);
    // A handler migrates for real.
    expect(await actor.run('read-again', (ctx) => agent.messages(ctx)).result).toEqual(current);
    expect(await actor.read((view) => view.db.values(VERSION))).toEqual([[3]]);
    expect(await actor.read((view) => agent.messages(view))).toEqual(current);
  });

  it('[T-6] a key at a pi schema version newer than supported: the view rejects with pi-durable plain Error, as a handler does', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result;
    await actor.run('future', (ctx) => ctx.db.execute('UPDATE restate_pi_durable_schema SET version = 99')).result;
    const before = storedState(actor.map);
    const inView = await actor.read((view) => agent.messages(view)).catch((e: Error) => e);
    const inHandler = await actor.run('read', (ctx) => agent.messages(ctx)).result.catch((e: Error) => e);
    for (const failure of [inView, inHandler]) {
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(restate.TerminalError);
      expect((failure as Error).message).toBe('SQLite schema version 99 is newer than supported version 3');
    }
    expect(storedState(actor.map)).toEqual(before);
  });

  it('[T-6][S-47] the read-only Harness and the root conversation write nothing once pi storage is open: only its open writes', async () => {
    const { models } = tellerModels();
    const agent = agentOf(models);
    const { actor } = bankDyingIn(bank, []);
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result;
    const opening: string[] = [];
    const reading: string[] = [];
    let log = opening;
    const count = await actor.read(async (view) => {
      const storage = await withSessionWrites(view.db, (db) => openStorage(traced(db, (sql) => log.push(sql))));
      log = reading;
      const harness = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry(), readOnly: true },
        BACKGROUND_CONTEXT,
      );
      const root = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
      const all = (await root!.context(BACKGROUND_CONTEXT)).messages;
      // Not caught, unlike in messages(): a write in close would fail here.
      await harness.close(BACKGROUND_CONTEXT);
      return all.length;
    });
    expect(count).toBe(5);
    expect(opening.filter((sql) => !isRead(sql)).map((sql) => sql.trim().split(/\s+/).slice(0, 3).join(' '))).toEqual([
      'CREATE TABLE IF',
      'INSERT OR IGNORE',
    ]);
    expect(reading.length).toBeGreaterThan(0);
    expect(reading.filter((sql) => !isRead(sql))).toEqual([]);
  });
});
