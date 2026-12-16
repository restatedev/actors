import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { CallbackManager } from '@langchain/core/callbacks/manager';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ContextOverflowError } from '@langchain/core/errors';
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import type { RunnableConfig } from '@langchain/core/runnables';
import { tool } from '@langchain/core/tools';
import { Annotation, EmptyInputError, InvalidUpdateError, MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import * as restate from '@restatedev/actors';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { langgraph, messages, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { bankDyingIn, actorOf, type Span, until } from './attempt.ts';
import { Teller } from './fakes/langgraph.ts';

const bank = restate.actor({ name: 'langgraph_bank', handlers: {} });
const books = restate.actor({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const transfer = tool(
  async (move, config) => {
    return restate.ctx
      .rpc(books, 'main', { idempotencyKey: `${restate.ctx.key}:${config.toolCall!.id}` })
      .transfer(move);
  },
  {
    name: 'transfer',
    description: 'Move money between accounts.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
  },
);

class CountingTeller extends Teller {
  readonly asked: string[] = [];
  readonly histories: BaseMessage[][] = [];

  override reply(thread: BaseMessage[]) {
    this.asked.push(thread.at(-1)!.text);
    this.histories.push(thread);
    return super.reply(thread);
  }
}

class ScriptedModel extends BaseChatModel {
  readonly #fn: (thread: BaseMessage[], signal?: AbortSignal) => Promise<AIMessage>;

  constructor(fn: (thread: BaseMessage[], signal?: AbortSignal) => Promise<AIMessage>) {
    super({});
    this.#fn = fn;
  }

  override _llmType() {
    return 'scripted';
  }

  override getLsParams(options: this['ParsedCallOptions']) {
    return { ...super.getLsParams(options), ls_provider: 'scripted', ls_model_name: 'test' };
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(thread: BaseMessage[], options: this['ParsedCallOptions']): Promise<ChatResult> {
    const message = await this.#fn(thread, options.signal);
    return { generations: [{ text: message.text, message }] };
  }
}

function graphAgent(model: Teller | ScriptedModel, tools: ConstructorParameters<typeof ToolNode>[0] = [transfer]) {
  const bound = model.bindTools(tools);
  return langgraph(
    new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages: thread }) => ({ messages: [await bound.invoke(thread)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model'),
  );
}

function waitAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const stop = () => reject(signal?.reason ?? new Error('aborted'));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

describe('compiled-once graph: concurrency, context isolation and metadata', () => {
  it('runs two concurrent keys on one compiled app without cross-talk in storage or ctx', async () => {
    const aliceInTool = Promise.withResolvers<void>();
    const bobInTool = Promise.withResolvers<void>();
    const releaseBoth = Promise.withResolvers<void>();
    const seenKeys = new Map<string, string>();

    const gatedTransfer = tool(
      async (move, config) => {
        const key = `${restate.ctx.key}:${config.toolCall!.id}`;
        seenKeys.set(restate.ctx.key, key);
        if (restate.ctx.key === 'alice') aliceInTool.resolve();
        else bobInTool.resolve();
        await releaseBoth.promise;
        return restate.ctx.rpc(books, 'main', { idempotencyKey: key }).transfer(move);
      },
      {
        name: 'transfer',
        description: 'Move money between accounts.',
        schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
      },
    );

    const agent = graphAgent(new Teller({}), [gatedTransfer]);
    const calls = new Map<string, string[]>();
    const makeKey = (key: string) =>
      actorOf(
        bank,
        async (call) => {
          calls.set(key, [...(calls.get(key) ?? []), call.idempotencyKey ?? '']);
          return `moved ${(call.parameter as { amount: number }).amount}`;
        },
        key,
      );
    const alice = makeKey('alice');
    const bob = makeKey('bob');

    const runAlice = alice.run('inv-a', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    const runBob = bob.run('inv-b', (ctx) => agent.ask(ctx, 'Please move 9 from 3 to 4'));
    await Promise.all([aliceInTool.promise, bobInTool.promise]);
    releaseBoth.resolve();

    expect(await runAlice.result).toBe('Done: moved 5');
    expect(await runBob.result).toBe('Done: moved 9');
    expect(calls.get('alice')).toEqual([seenKeys.get('alice')]);
    expect(calls.get('bob')).toEqual([seenKeys.get('bob')]);
    expect(calls.get('alice')![0]).toMatch(/^alice:/);
    expect(calls.get('bob')![0]).toMatch(/^bob:/);

    const aliceHistory = (await alice.read((ctx) => agent.messages(ctx))).map((m) => m.text);
    const bobHistory = (await bob.read((ctx) => agent.messages(ctx))).map((m) => m.text);
    expect(aliceHistory).toContain('Please move 5 from 1 to 2');
    expect(aliceHistory).not.toContain('Please move 9 from 3 to 4');
    expect(bobHistory).toContain('Please move 9 from 3 to 4');
    expect(bobHistory).not.toContain('Please move 5 from 1 to 2');
  });

  it('resumes a retry cut off in a tool call on the same compiled app with the new attempt ctx', async () => {
    const seen: restate.Invocation[] = [];
    const trackingTransfer = tool(
      async (move, config) => {
        seen.push(restate.ctx.invocation);
        return restate.ctx
          .rpc(books, 'main', { idempotencyKey: `${restate.ctx.key}:${config.toolCall!.id}` })
          .transfer(move);
      },
      {
        name: 'transfer',
        description: 'Move money between accounts.',
        schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
      },
    );
    const agent = graphAgent(new CountingTeller({}), [trackingTransfer]);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    let firstCtx: restate.ActorContext | undefined;
    let secondCtx: restate.ActorContext | undefined;

    const first = actor.run('inv1', (ctx) => {
      firstCtx = ctx;
      return agent.ask(ctx, 'Please move 5 from 1 to 2');
    });
    await inTool(1);
    first.kill();
    const answer = await actor.run('inv1', (ctx) => {
      secondCtx = ctx;
      return agent.ask(ctx, 'Please move 5 from 1 to 2');
    }).result;

    expect(answer).toBe('Done: moved 5');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(firstCtx!.invocation);
    expect(seen[1]).toBe(secondCtx!.invocation);
    expect(seen[1]).not.toBe(seen[0]);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('stores nothing of ctx in checkpoints or metadata, and forwards ctx into subgraphs and custom context schemas', async () => {
    const subSeen: string[] = [];
    const sub = new StateGraph(MessagesAnnotation)
      .addNode('tag', async () => {
        subSeen.push(restate.ctx.key);
        return {};
      })
      .addEdge('__start__', 'tag')
      .compile();

    const CustomContext = z.object({ tenant: z.string() });
    const customSeen: string[] = [];
    const model = new Teller({}).bindTools([transfer]);
    const agent = langgraph(
      new StateGraph(MessagesAnnotation, CustomContext)
        .addNode('sub', sub)
        .addNode('model', async ({ messages: thread }, config) => {
          if (config.context?.tenant) customSeen.push(config.context.tenant);
          return { messages: [await model.invoke(thread)] };
        })
        .addNode('tools', new ToolNode([transfer]))
        .addEdge('__start__', 'sub')
        .addEdge('sub', 'model')
        .addConditionalEdges('model', toolsCondition)
        .addEdge('tools', 'model'),
    );

    const actor = actorOf(bank, async () => 'moved 5', 'secret-actor-key');
    await actor.run('inv1', (ctx) =>
      agent.ask(ctx, 'Please move 5 from 1 to 2', { config: { context: { tenant: 'acme' } } }),
    ).result;

    expect(subSeen).toEqual(['secret-actor-key']);
    expect(customSeen).toEqual(['acme', 'acme']);

    const rows = await actor.read((ctx) =>
      ctx.db.query<{ checkpoint: Uint8Array; metadata: Uint8Array }>(
        'SELECT checkpoint, metadata FROM langgraph_checkpoints',
      ),
    );
    expect(rows.length).toBeGreaterThan(0);
    const decode = new TextDecoder();
    for (const row of rows) {
      const checkpointText = decode.decode(row.checkpoint);
      const metadataText = decode.decode(row.metadata);
      expect(checkpointText).not.toContain('secret-actor-key');
      expect(metadataText).not.toContain('secret-actor-key');
      expect(checkpointText).not.toContain('request');
      const meta = JSON.parse(metadataText) as Record<string, unknown>;
      expect(Object.keys(meta).toSorted()).toEqual(['parents', 'source', 'step']);
    }
  });

  it.each([
    [false, 'the invocation whose callback is queued before it', ['alice', 'alice']],
    [true, 'its own invocation', ['alice', 'bob']],
  ] as const)(
    '[A-24] a LangChain callback handler with awaitHandlers %s sees the restate.ctx of %s',
    async (awaitHandlers, _whose, expected) => {
      const keys: string[] = [];
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      class Watcher extends BaseCallbackHandler {
        name = 'watcher';
        override awaitHandlers = awaitHandlers;
        override async handleChatModelStart() {
          keys.push(restate.ctx.key);
          if (keys.length === 1) {
            holding.resolve();
            await release.promise;
          }
        }
      }
      const agent = graphAgent(new Teller({ callbacks: [new Watcher()] }));
      const alice = actorOf(bank, async () => undefined, 'alice').run('inv-a', (ctx) => agent.ask(ctx, 'Hello'));
      await holding.promise;
      // Bob's turn ends without waiting for a callback in the background queue.
      await actorOf(bank, async () => undefined, 'bob').run('inv-b', (ctx) => agent.ask(ctx, 'Hello')).result;
      release.resolve();
      await alice.result;
      await until(() => keys.length === 2, "bob's callback");
      expect(keys).toEqual(expected);
    },
  );

  it('throws a clear error when restate.ctx or SqlCheckpointSaver is used outside a handler', async () => {
    expect(() => restate.ctx.key).toThrow(/only available inside an actor handler/);
    await expect(new SqlCheckpointSaver().getTuple({ configurable: { thread_id: 'main' } })).rejects.toThrow(
      /no database/,
    );
  });
});

describe('langgraph() helper: auto-compile, options, open(), and deleteThread()', () => {
  it('auto-compiles an uncompiled graph and also accepts a pre-compiled graph', async () => {
    const model = new CountingTeller({});
    const bound = model.bindTools([transfer]);
    const uncompiled = new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages: thread }) => ({ messages: [await bound.invoke(thread)] }))
      .addNode('tools', new ToolNode([transfer]))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model');
    const precompiled = uncompiled.compile({ checkpointer: new SqlCheckpointSaver() });

    const fromUncompiled = langgraph(uncompiled);
    const fromCompiled = langgraph(precompiled);
    expect(fromCompiled.app).toBe(precompiled);

    const { actor } = bankDyingIn(bank, []);
    expect(await actor.run('inv1', (ctx) => fromUncompiled.ask(ctx, 'Hello')).result).toContain('Ask me');
    expect(await actor.run('inv2', (ctx) => fromCompiled.ask(ctx, 'Hello')).result).toContain('Ask me');
  });

  it('uses default thread option, passes extra config to ask(), and deletes threads via deleteThread()', async () => {
    const agent = langgraph(
      new StateGraph(MessagesAnnotation)
        .addNode('a', async () => ({ messages: [new AIMessage('loop')] }))
        .addEdge('__start__', 'a')
        .addEdge('a', 'a'),
      { thread: 'custom' },
    );
    const actor = actorOf(bank, async () => undefined);
    await expect(
      actor.run('rec', (ctx) => agent.ask(ctx, 'go', { config: { recursionLimit: 3 } })).result,
    ).rejects.toThrow(restate.TerminalError);

    const simple = langgraph(
      new StateGraph(MessagesAnnotation)
        .addNode('model', async () => ({ messages: [new AIMessage('ok')] }))
        .addEdge('__start__', 'model'),
      { thread: 'custom' },
    );
    const simpleActor = actorOf(bank, async () => undefined);
    await simpleActor.run('inv1', (ctx) => simple.ask(ctx, 'hi')).result;
    expect((await simpleActor.read((ctx) => simple.messages(ctx))).map((m) => m.text)).toEqual(['hi', 'ok']);
    expect(await simpleActor.read((ctx) => messages(ctx))).toEqual([]);
    await simpleActor.run('del', (ctx) => simple.deleteThread(ctx)).result;
    expect(await simpleActor.read((ctx) => simple.messages(ctx))).toEqual([]);
  });

  it('open() runs multiple ask/getState/invoke calls in one session and closes cleanly', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor } = bankDyingIn(bank, []);
    const out = await actor.run('inv1', async (ctx) => {
      await using session = agent.open(ctx);
      const first = await session.ask('Hello');
      const state = await session.getState();
      const second = await session.ask('Please move 2 from 1 to 2', { requestId: `${ctx.invocation.id}:2` });
      return { first, countAfterFirst: (state.values.messages as BaseMessage[]).length, second };
    }).result;
    expect(out.first).toContain('Ask me');
    expect(out.countAfterFirst).toBe(2);
    expect(out.second).toBe('Done: moved 2');
  });
});

describe('ask: turns and retries', () => {
  it('[T-2][T-21][T-25][A-21] answers a new message, stores the thread, and counts the teller turn commits', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor, calls } = bankDyingIn(bank, []);
    let commits = 0;
    const answer = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), {
      onSync: async () => void commits++,
    }).result;
    expect(answer).toBe('Done: moved 5');
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);
    expect(commits).toBe(10);
    const stored = await actor.read((ctx) => messages(ctx));
    expect(stored.map((m) => [m.getType(), m.text])).toEqual([
      ['human', 'Please move 5 from 1 to 2'],
      ['ai', 'On it.'],
      ['tool', 'moved 5'],
      ['ai', 'Done: moved 5'],
    ]);
    expect((await actor.run('read', (ctx) => messages(ctx.db)).result).map((m) => m.text)).toEqual(
      stored.map((m) => m.text),
    );
  });

  it('[T-6][T-25] messages() in a handler on a thread never written creates nothing and returns []', async () => {
    const actor = actorOf(bank, async () => undefined);
    let commits = 0;
    const found = await actor.run('read', (ctx) => messages(ctx.db), { onSync: async () => void commits++ }).result;
    expect(found).toEqual([]);
    expect(commits).toBe(0);
  });

  it('[T-2][T-21][T-22] retries after a kill in the model request and answers once', async () => {
    const inModel = Promise.withResolvers<void>();
    let n = 0;
    const agent = graphAgent(
      new ScriptedModel(async (_thread, signal) => {
        if (++n === 1) {
          inModel.resolve();
          return waitAbort(signal);
        }
        return new AIMessage('recovered');
      }),
    );
    const actor = actorOf(bank, async () => undefined);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello'));
    await inModel.promise;
    first.kill();
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result).toBe('recovered');
    expect((await actor.read((ctx) => messages(ctx))).filter((m) => m.getType() === 'human')).toHaveLength(1);
  });

  it('[T-21][T-22][T-23][U-5][A-22] retries after a kill in a tool call: reruns under the same call id without re-asking the model', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-2][T-21] retries after the run ended: returns the stored answer without a model request', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor } = bankDyingIn(bank, []);
    const first = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result;
    const retried = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result;
    expect(retried).toBe(first);
    expect(model.asked).toEqual(['Hello']);
  });

  it('[T-3][T-21] asking the same request id twice in one attempt or across invocations returns the first answer without a second turn', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor } = bankDyingIn(bank, []);
    const [a, b] = await actor.run('inv1', async (ctx) => [
      await agent.ask(ctx, 'First'),
      await agent.ask(ctx, 'Ignored second'),
    ]).result;
    const c = await actor.run('inv2', (ctx) => agent.ask(ctx, 'Ignored third', { requestId: 'inv1' })).result;
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(model.asked).toEqual(['First']);
  });

  it('[T-26][C-10][A-49] a second message after a turn cut off in a tool call answers the open call first so the provider request is valid', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const cut = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    cut.kill();
    await actor.run('inv2', (ctx) => agent.ask(ctx, 'Hello')).result;
    const secondRequest = model.histories.at(-1)!;
    const ai = secondRequest.find((m) => m.getType() === 'ai') as AIMessage;
    const toolAnswer = secondRequest.find((m) => ToolMessage.isInstance(m)) as ToolMessage;
    expect(toolAnswer).toMatchObject({ tool_call_id: ai.tool_calls![0]!.id, status: 'error' });
    expect(secondRequest.indexOf(toolAnswer)).toBeGreaterThan(secondRequest.indexOf(ai));
    expect(secondRequest.indexOf(toolAnswer)).toBeLessThan(secondRequest.findLastIndex((m) => m.getType() === 'human'));
  });

  it('[T-2][T-3][T-21] two different request ids in one invocation both run and survive a crash in the second', async () => {
    const model = new CountingTeller({});
    const agent = graphAgent(model);
    const { actor, calls, inTool } = bankDyingIn(bank, [1]);
    const run = async (ctx: restate.ActorContext) => {
      const one = await agent.ask(ctx, 'Hello', { requestId: `${ctx.invocation.id}:1` });
      const two = await agent.ask(ctx, 'Please move 3 from 1 to 2', { requestId: `${ctx.invocation.id}:2` });
      return [one, two];
    };
    const first = actor.run('inv1', run);
    await inTool(1);
    first.kill();
    const [one, two] = await actor.run('inv1', run).result;
    expect(one).toContain('Ask me');
    expect(two).toBe('Done: moved 3');
    expect(model.asked).toEqual(['Hello', 'Please move 3 from 1 to 2', 'moved 3']);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-9] keeps threads apart when `thread` is given', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor } = bankDyingIn(bank, []);
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'In alpha', { thread: 'alpha' })).result;
    await actor.run('inv2', (ctx) => agent.ask(ctx, 'In beta', { thread: 'beta' })).result;
    const alpha = (await actor.read((ctx) => agent.messages(ctx, 'alpha'))).map((m) => m.text);
    const beta = (await actor.read((ctx) => agent.messages(ctx, 'beta'))).map((m) => m.text);
    expect(alpha).toContain('In alpha');
    expect(alpha).not.toContain('In beta');
    expect(beta).toContain('In beta');
  });
});

describe('keep-alive of model requests and tools', () => {
  it('[U-2][U-4] keeps each model request alive and leaves the tool body at 0 (so a plain ctx.rpc suspends) in ask, invoke, and stream', async () => {
    const observed: Record<string, { inModel: number[]; inTool: number[] }> = {};
    for (const mode of ['ask', 'invoke', 'stream'] as const) {
      const inModel: number[] = [];
      const inTool: number[] = [];
      const actor = actorOf(bank, async () => 'moved 5');
      const model = new ScriptedModel(async (thread) => {
        inModel.push(actor.open());
        return thread.some((m) => m.getType() === 'tool')
          ? new AIMessage('Done: moved 5')
          : new AIMessage({
              content: '',
              tool_calls: [{ id: 'c1', name: 'transfer', args: { from: 1, to: 2, amount: 5 } }],
            });
      });
      const probe = tool(
        async () => {
          inTool.push(actor.open());
          await restate.ctx
            .rpc(books, 'main', { idempotencyKey: `${restate.ctx.key}:1` })
            .transfer({ from: 1, to: 2, amount: 5 });
          await restate.ctx.working(async () => {
            inTool.push(actor.open());
          });
          inTool.push(actor.open());
          return 'moved 5';
        },
        {
          name: 'transfer',
          description: 'Move money.',
          schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
        },
      );
      const agent = graphAgent(model, [probe]);
      await actor.run(`inv-${mode}`, async (ctx) => {
        if (mode === 'ask') {
          await agent.ask(ctx, 'Please move 5 from 1 to 2');
        } else if (mode === 'invoke') {
          await using session = agent.open(ctx);
          await session.invoke({ messages: [new HumanMessage('Please move 5 from 1 to 2')] });
        } else {
          await using session = agent.open(ctx);
          for await (const chunk of await session.app.stream(
            { messages: [new HumanMessage('Please move 5 from 1 to 2')] },
            session.config,
          )) {
            void chunk;
          }
        }
      }).result;
      expect(actor.open()).toBe(0);
      observed[mode] = { inModel, inTool };
    }
    expect(observed).toEqual({
      ask: { inModel: [1, 1], inTool: [0, 1, 0] },
      invoke: { inModel: [1, 1], inTool: [0, 1, 0] },
      stream: { inModel: [1, 1], inTool: [0, 1, 0] },
    });
  });

  it('[U-4] a tool is kept alive only when it wraps its own work in ctx.working, beside a sibling awaiting ctx.rpc', async () => {
    for (const wrapped of [false, true]) {
      const waiterReady = Promise.withResolvers<void>();
      const releaseWaiter = Promise.withResolvers<void>();
      let openDuringWorker = -1;
      const model = new ScriptedModel(async (thread) =>
        thread.some((m) => m.getType() === 'tool')
          ? new AIMessage('done')
          : new AIMessage({
              content: '',
              tool_calls: [
                { id: 'c_wait', name: 'waiter', args: {} },
                { id: 'c_work', name: 'worker', args: {} },
              ],
            }),
      );
      const actor = actorOf(bank, async () => undefined);
      const doWork = async () => {
        await waiterReady.promise;
        openDuringWorker = actor.open();
        releaseWaiter.resolve();
        return 'worked';
      };
      const waiter = tool(
        async () => {
          waiterReady.resolve();
          await releaseWaiter.promise;
          return 'waited';
        },
        { name: 'waiter', description: 'Waits.', schema: z.object({}) },
      );
      const worker = tool(async () => (wrapped ? restate.ctx.working(doWork) : doWork()), {
        name: 'worker',
        description: 'Works.',
        schema: z.object({}),
      });
      const agent = graphAgent(model, [waiter, worker]);
      await actor.run(`inv-${wrapped}`, (ctx) => agent.ask(ctx, 'Run both')).result;
      expect(openDuringWorker).toBe(wrapped ? 1 : 0);
    }
  });
});

describe('cancellation, kill, shutdown and unhandled rejections', () => {
  it('[C-2][T-40] cancellation during a model request ends cancelled and ends open spans as aborted', async () => {
    const inModel = Promise.withResolvers<void>();
    const agent = graphAgent(
      new ScriptedModel(async (_thread, signal) => {
        inModel.resolve();
        return waitAbort(signal);
      }),
    );
    const actor = actorOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello'), { spans });
    await inModel.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model', failure: 'aborted' },
      { name: 'model scripted/test', failure: 'aborted' },
    ]);
  });

  it('[C-6][T-40] cancellation during a tool call ends cancelled and ends the tool and node spans as aborted', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), { spans });
    await inTool(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools', failure: 'aborted' },
      { name: 'tool transfer', failure: 'aborted' },
    ]);
  });

  it('[C-5][T-40] cancellation during a tool own work ends cancelled and ends the tool and node spans as aborted', async () => {
    const inWork = Promise.withResolvers<void>();
    const model = new ScriptedModel(
      async () => new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'work', args: {} }] }),
    );
    const workTool = tool(
      async (_args, { signal }) => {
        inWork.resolve();
        return waitAbort(signal);
      },
      { name: 'work', description: 'Works.', schema: z.object({}) },
    );
    const agent = graphAgent(model, [workTool]);
    const actor = actorOf(bank, async () => undefined);
    const spans: Span[] = [];
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Work'), { spans });
    await inWork.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model scripted/test' },
      { name: 'node tools', failure: 'aborted' },
      { name: 'tool work', failure: 'aborted' },
    ]);
  });

  it.each(['kill', 'cancel'] as const)(
    '[S-14] %s in the middle of a step (including a tool that finishes afterwards) leaves no unhandled rejection',
    async (how) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const inWork = Promise.withResolvers<void>();
        const releaseWork = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        const model = new ScriptedModel(
          async () => new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'stubborn', args: {} }] }),
        );
        const stubborn = tool(
          async () => {
            inWork.resolve();
            await releaseWork.promise;
            finished.resolve();
            return 'late result';
          },
          { name: 'stubborn', description: 'Ignores signal.', schema: z.object({}) },
        );
        const agent = graphAgent(model, [stubborn]);
        const actor = actorOf(bank, async () => undefined);
        const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Go'));
        await inWork.promise;
        if (how === 'kill') run.kill();
        else run.cancel();
        await run.result.catch(() => {});
        releaseWork.resolve();
        await finished.promise;
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );
});

type ToolShape = 'tool()' | 'plain node';
const SHAPES: readonly ToolShape[] = ['tool()', 'plain node'];

function windowApp(
  shape: ToolShape,
  body: (config: RunnableConfig) => Promise<string>,
  options: { onModel?: (thread: BaseMessage[]) => AIMessage; parallelFast?: () => void } = {},
) {
  const model = new ScriptedModel(async (thread) => {
    if (options.onModel) return options.onModel(thread);
    if (thread.some((m) => ToolMessage.isInstance(m))) return new AIMessage('after-tool');
    return new AIMessage({
      content: '',
      tool_calls: [{ id: 'tc1', name: 'move', args: { from: 1, to: 2, amount: 5 } }],
    });
  });
  const moveTool = tool(async (_args, config) => body(config), {
    name: 'move',
    description: 'Move money.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
  });
  const toolsNode =
    shape === 'tool()'
      ? new ToolNode([moveTool])
      : async (_state: typeof MessagesAnnotation.State, config: RunnableConfig) => ({
          messages: [new ToolMessage({ tool_call_id: 'tc1', content: await body(config) })],
        });
  const g = new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages: thread }) => ({
      messages: [await model.bindTools([moveTool]).invoke(thread)],
    }))
    .addNode('tools', toolsNode)
    .addEdge('__start__', 'model')
    .addEdge('tools', 'model');
  if (options.parallelFast) {
    const fast = options.parallelFast;
    g.addNode('fast', async () => {
      fast();
      return {};
    });
    g.addConditionalEdges('model', ({ messages: thread }) =>
      (thread.at(-1) as AIMessage)?.tool_calls?.length ? ['fast', 'tools'] : '__end__',
    );
  } else {
    g.addConditionalEdges('model', toolsCondition);
  }
  return langgraph(g);
}

describe('cancellation windows (tool() and plain node)', () => {
  it.each(SHAPES)(
    '[C-6] window 1a (%s): cancellation during the model checkpoint commit never starts the tool or calls ctx.rpc',
    async (shape) => {
      for (const syncAt of [5, 6]) {
        let entered = 0;
        let rpcMade = 0;
        let syncs = 0;
        const actor = actorOf(bank, async () => {
          rpcMade++;
          return new Promise(() => {});
        });
        const agent = windowApp(shape, async () => {
          entered++;
          return restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
        });
        const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'), {
          onSync: async () => {
            if (++syncs === syncAt) run.cancel();
          },
        });
        await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
        await new Promise((r) => setTimeout(r, 20));
        expect(entered).toBe(0);
        expect(rpcMade).toBe(0);
      }
    },
  );

  it.each(SHAPES)(
    '[C-6] window 1b (%s): cancellation during handleChainStart before the node body never issues ctx.rpc',
    async (shape) => {
      let rpcMade = 0;
      const actor = actorOf(bank, async () => {
        rpcMade++;
        return new Promise(() => {});
      });
      const agent = windowApp(shape, async () =>
        restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 }),
      );
      const spans: Span[] = [];
      const events: string[] = [];
      const origPush = events.push.bind(events);
      const cancelNow = () => run.cancel();
      events.push = (...items: string[]) => {
        if (items.includes('start node tools')) cancelNow();
        return origPush(...items);
      };
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'), { spans, events });
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      await new Promise((r) => setTimeout(r, 20));
      expect(rpcMade).toBe(0);
    },
  );

  it.each(SHAPES)(
    '[C-6] window 1c (%s, before rpc): cancellation before ctx.rpc throws CancelledError without calling ctx.rpc',
    async (shape) => {
      let rpcMade = 0;
      let thrown: unknown;
      const actor = actorOf(bank, async () => {
        rpcMade++;
        return new Promise(() => {});
      });
      const agent = windowApp(shape, async () => {
        run.cancel();
        try {
          return await restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
        } catch (error) {
          thrown = error;
          throw error;
        }
      });
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'));
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      await new Promise((r) => setTimeout(r, 20));
      expect(thrown).toBeInstanceOf(restate.CancelledError);
      expect(rpcMade).toBe(0);
    },
  );

  it.each(
    SHAPES.flatMap((shape) => [
      [shape, 'sync'] as const,
      [shape, 'across await'] as const,
      [shape, 'with saved typed client'] as const,
      [shape, 'with literal rpc target'] as const,
    ]),
  )(
    '[C-5][S-19] window 1c (%s, %s): cancellation before ctx.rpc rejects the call before issuing anything while ask ends cancelled',
    async (shape, timing) => {
      let rpcMade = 0;
      const actor = actorOf(bank, async () => {
        rpcMade++;
        return new Promise(() => {});
      });
      const agent = windowApp(shape, async () => {
        if (timing === 'with saved typed client') {
          const client = restate.ctx.rpc(books, 'main');
          run.cancel();
          await Promise.resolve();
          return client.transfer({ from: 1, to: 2, amount: 5 });
        }
        run.cancel();
        if (timing === 'across await') await Promise.resolve();
        if (timing === 'with literal rpc target') {
          return restate.ctx.rpc<string>({
            service: books.name,
            key: 'main',
            handler: 'transfer',
            input: { from: 1, to: 2, amount: 5 },
          });
        }
        return restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
      });
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'));
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      await new Promise((r) => setTimeout(r, 20));
      expect(rpcMade).toBe(0);
    },
  );

  it.each(
    SHAPES.flatMap((shape) => [
      [shape, 'throws', false] as const,
      [shape, 'catches and returns', false] as const,
      [shape, 'catches and returns', true] as const,
    ]),
  )(
    '[C-6] window 2 (%s, %s, parallel=%s): cancellation during ctx.rpc never asks the model again or stores a tool result',
    async (shape, behavior, parallel) => {
      let asked = 0;
      let inRpc = false;
      let fastDone = false;
      const actor = actorOf(bank, async () => {
        inRpc = true;
        return new Promise(() => {});
      });
      const agent = windowApp(
        shape,
        async () => {
          try {
            return await restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
          } catch (error) {
            if (behavior === 'catches and returns') return 'bogus-fallback';
            throw error;
          }
        },
        {
          onModel: (thread) => {
            asked++;
            if (thread.some((m) => ToolMessage.isInstance(m))) return new AIMessage('after-cancel');
            return new AIMessage({
              content: '',
              tool_calls: [{ id: 'tc1', name: 'move', args: { from: 1, to: 2, amount: 5 } }],
            });
          },
          ...(parallel ? { parallelFast: () => void (fastDone = true) } : {}),
        },
      );
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'));
      await until(() => inRpc && (!parallel || fastDone), 'inRpc');
      if (parallel) await new Promise((r) => setTimeout(r, 15));
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      await new Promise((r) => setTimeout(r, 20));

      expect(asked).toBe(1);
      const stored = await actor.read((ctx) => messages(ctx));
      expect(stored.map((m) => m.getType())).toEqual(['human', 'ai']);
      const errorWrites = await actor.read((ctx) =>
        ctx.db.query<{ channel: string }>("SELECT channel FROM langgraph_writes WHERE channel = '__error__'"),
      );
      expect(errorWrites).toEqual([]);

      // The next turn answers the open tool call with CUT_OFF, never the caught fallback or a ToolNode error.
      let seenNext: BaseMessage[] = [];
      const nextAgent = windowApp(shape, async () => 'unused', {
        onModel: (thread) => {
          seenNext = thread;
          return new AIMessage('next-reply');
        },
      });
      expect(await actor.run('inv2', (ctx) => nextAgent.ask(ctx, 'next')).result).toBe('next-reply');
      expect(seenNext.map((m) => [m.getType(), m.text])).toEqual([
        ['human', 'go'],
        ['ai', ''],
        ['tool', 'This tool call was cancelled before it finished.'],
        ['human', 'next'],
      ]);
    },
  );

  it.each(SHAPES)(
    '[C-5][S-19] window 2 (%s): a tool catching CancelledError from ctx.rpc still issues a second ctx.rpc (S-19) while ask ends cancelled',
    async (shape) => {
      let rpcMade = 0;
      const actor = actorOf(bank, async () => {
        rpcMade++;
        return new Promise(() => {});
      });
      const agent = windowApp(shape, async () => {
        try {
          return await restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
        } catch {
          return await restate.ctx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 99 });
        }
      });
      const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'go'));
      await until(() => rpcMade === 1, 'first rpc');
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      await new Promise((r) => setTimeout(r, 20));
      expect(rpcMade).toBe(2);
    },
  );

  it('documents the actors boundary: with no pending call at cancel, the first ctx.rpc on raw ctx rejects before issuing; a second call after it issues', async () => {
    let rpcMade = 0;
    const actor = actorOf(bank, async () => {
      rpcMade++;
      return new Promise(() => {});
    });
    const run = actor.run('inv1', (rawCtx) => {
      const agent = windowApp('tool()', async () => {
        run.cancel();
        try {
          await rawCtx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 5 });
        } catch {
          return rawCtx.rpc(books, 'main').transfer({ from: 1, to: 2, amount: 99 });
        }
        return 'ok';
      });
      return agent.ask(rawCtx, 'go');
    });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    await new Promise((r) => setTimeout(r, 20));
    expect(rpcMade).toBe(1);
  });
});

async function runThrowing(id: string, thrown: unknown): Promise<unknown> {
  const agent = graphAgent(
    new ScriptedModel(async () => {
      throw thrown;
    }),
  );
  const actor = actorOf(bank, async () => undefined);
  return actor.run(id, (ctx) => agent.ask(ctx, 'go')).result.catch((e) => e);
}

describe('terminal errors', () => {
  it('[T-24][A-39] turns GraphRecursionError, InvalidUpdateError, EmptyInputError, and ContextOverflowError into TerminalError', async () => {
    const actor = actorOf(bank, async () => undefined);
    const loopAgent = langgraph(
      new StateGraph(MessagesAnnotation)
        .addNode('a', async () => ({ messages: [new AIMessage('loop')] }))
        .addEdge('__start__', 'a')
        .addEdge('a', 'a'),
    );
    await expect(actor.run('rec', (ctx) => loopAgent.ask(ctx, 'go')).result).rejects.toThrow(restate.TerminalError);

    const Two = Annotation.Root({ messages: MessagesAnnotation.spec.messages, one: Annotation<number> });
    const invalidAgent = langgraph(
      new StateGraph(Two)
        .addNode('a', async () => ({ one: 1 }))
        .addNode('b', async () => ({ one: 2 }))
        .addEdge('__start__', 'a')
        .addEdge('__start__', 'b'),
    );
    const invalidErr = await actor.run('inv-upd', (ctx) => invalidAgent.ask(ctx, 'go')).result.catch((e) => e);
    expect(invalidErr).toBeInstanceOf(restate.TerminalError);
    expect((invalidErr as Error).message).toBe(new InvalidUpdateError().name);

    const emptyAgent = langgraph({
      getState: async () => ({ values: {}, tasks: [] }) as never,
      invoke: async () => {
        throw new EmptyInputError('secret detail');
      },
    });
    const emptyErr = await actor.run('empty', (ctx) => emptyAgent.ask(ctx, 'go')).result.catch((e) => e);
    expect(emptyErr).toBeInstanceOf(restate.TerminalError);
    expect((emptyErr as Error).message).toBe('EmptyInputError');

    const overflowErr = await runThrowing('overflow', new ContextOverflowError('secret prompt'));
    expect(overflowErr).toBeInstanceOf(restate.TerminalError);
    expect((overflowErr as Error).message).toBe('ContextOverflowError');
    expect((overflowErr as Error).message).not.toContain('secret');
  });

  it.each([
    ['status 400', Object.assign(new Error('secret body'), { status: 400 }), '400'],
    ['statusCode 401', Object.assign(new Error('bad key secret'), { statusCode: 401 }), '401'],
    ['response.status 403', Object.assign(new Error('secret'), { response: { status: 403 } }), '403'],
    ['$metadata.httpStatusCode 404', Object.assign(new Error('secret'), { $metadata: { httpStatusCode: 404 } }), '404'],
    ['cause status 422', new Error('wrapper', { cause: Object.assign(new Error('secret'), { status: 422 }) }), '422'],
  ])(
    '[T-24] turns non-retryable 4xx (%s) into a TerminalError with the status and no provider text',
    async (_label, thrown, code) => {
      const err = await runThrowing(`ref-${code}`, thrown);
      expect(err).toBeInstanceOf(restate.TerminalError);
      expect((err as Error).message).toContain(code);
      expect((err as Error).message).not.toContain('secret');
    },
  );

  it.each([
    ['408', Object.assign(new Error('timeout'), { status: 408 })],
    ['409', Object.assign(new Error('conflict'), { status: 409 })],
    ['425', Object.assign(new Error('too early'), { status: 425 })],
    ['429', Object.assign(new Error('rate limit'), { status: 429 })],
    ['500', Object.assign(new Error('server error'), { status: 500 })],
    ['503', Object.assign(new Error('unavailable'), { status: 503 })],
    ['network error', new Error('ECONNRESET')],
  ])('[T-24] leaves %s retryable (not a TerminalError)', async (label, thrown) => {
    const err = await runThrowing(`ret-${label}`, thrown);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(restate.TerminalError);
  });

  it('[T-24] passes an existing TerminalError through unchanged', async () => {
    const original = new restate.TerminalError('mine', { errorCode: 418 });
    expect(await runThrowing('pass', original)).toBe(original);
  });

  it('[T-24] leaves a tool error carrying 404 retryable and reruns the tool on retry', async () => {
    let toolCalls = 0;
    const model = new ScriptedModel(async (thread) =>
      thread.some((m) => m.getType() === 'tool')
        ? new AIMessage(`got ${thread.at(-1)!.text}`)
        : new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'lookup', args: {} }] }),
    );
    const lookup = tool(
      async () => {
        if (++toolCalls === 1) throw Object.assign(new Error('not there yet'), { status: 404 });
        return 'found';
      },
      { name: 'lookup', description: 'Look up a record.', schema: z.object({}) },
    );
    const agent = langgraph(
      new StateGraph(MessagesAnnotation)
        .addNode('model', async ({ messages: thread }) => ({
          messages: [await model.bindTools([lookup]).invoke(thread)],
        }))
        .addNode('tools', new ToolNode([lookup], { handleToolErrors: false }))
        .addEdge('__start__', 'model')
        .addConditionalEdges('model', toolsCondition)
        .addEdge('tools', 'model'),
    );
    const actor = actorOf(bank, async () => undefined);
    const err = await actor.run('inv1', (ctx) => agent.ask(ctx, 'find it')).result.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(restate.TerminalError);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'find it')).result).toBe('got found');
    expect(toolCalls).toBe(2);
  });

  it('[T-24] leaves a node error carrying 401 retryable and reruns the node on retry', async () => {
    let nodeCalls = 0;
    const agent = langgraph(
      new StateGraph(MessagesAnnotation)
        .addNode('fetch', async () => {
          if (++nodeCalls === 1) throw Object.assign(new Error('expired token'), { status: 401 });
          return { messages: [new AIMessage('fetched')] };
        })
        .addEdge('__start__', 'fetch'),
    );
    const actor = actorOf(bank, async () => undefined);
    const err = await actor.run('inv1', (ctx) => agent.ask(ctx, 'go')).result.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(restate.TerminalError);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'go')).result).toBe('fetched');
    expect(nodeCalls).toBe(2);
  });
});

async function tellerRun(withSpans: boolean) {
  const model = new CountingTeller({});
  const agent = graphAgent(model);
  const { actor, calls, keptInTool } = bankDyingIn(bank, []);
  const spans: Span[] = [];
  let commits = 0;
  const answer = await actor.run(
    'inv1',
    async (ctx) => {
      await using session = agent.open(ctx);
      const res = await session.app.invoke(
        { messages: [new HumanMessage({ id: ctx.invocation.id, content: 'Please move 5 from 1 to 2' })] },
        { ...session.config, ...(withSpans ? {} : { callbacks: [] }) },
      );
      return res.messages.at(-1)!.text;
    },
    { spans, onSync: async () => void commits++ },
  ).result;
  return {
    answer,
    asked: model.asked,
    calls: calls.map(([n, c]) => [n, c.idempotencyKey]),
    keptInTool,
    commits,
    spanCount: spans.length,
  };
}

describe('spans', () => {
  it('[T-40][A-24] records node, model and tool spans in order, nested under an outer span', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const answer = await actor.run(
      'inv1',
      (ctx) => ctx.span('outer', () => agent.ask(ctx, 'Please move 5 from 1 to 2')),
      { spans },
    ).result;
    expect(answer).toBe('Done: moved 5');
    expect(spans).toEqual([
      { name: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
      { name: 'node tools', parent: 'outer' },
      { name: 'tool transfer', parent: 'outer' },
      { name: 'node model', parent: 'outer' },
      { name: 'model teller/teller', parent: 'outer' },
    ]);
  });

  it('[T-40] ends a failed step span with the error message bounded to 1000 characters', async () => {
    const agent = graphAgent(
      new ScriptedModel(async () => {
        throw new Error('x'.repeat(1500));
      }),
    );
    const actor = actorOf(bank, async () => undefined);
    const spans: Span[] = [];
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'go'), { spans }).result.catch(() => {});
    expect(spans).toHaveLength(2);
    expect(spans[1]).toEqual({ name: 'model scripted/test', failure: `${'x'.repeat(1000)}…` });
  });

  it('[T-40] runs the same turn with and without spans: same requests, calls, scopes, commits, and answer', async () => {
    const withSpans = await tellerRun(true);
    const withoutSpans = await tellerRun(false);
    expect(withSpans.spanCount).toBe(6);
    expect(withoutSpans.spanCount).toBe(0);
    const { spanCount: _a, ...restWith } = withSpans;
    const { spanCount: _b, ...restWithout } = withoutSpans;
    expect(restWith).toEqual(restWithout);
  });

  it('accepts ambient restate.ctx in ask() and open() without recursing', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor, calls } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const reply = await actor.run('inv-ambient', () => agent.ask(restate.ctx, 'Please move 5 from 1 to 2'), { spans })
      .result;
    expect(reply).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools' },
      { name: 'tool transfer' },
      { name: 'node model' },
      { name: 'model teller/teller' },
    ]);
  });

  it('preserves CallbackManager in config.callbacks alongside Restate spans without duplicating SpanHandler', async () => {
    const agent = graphAgent(new CountingTeller({}));
    const { actor } = bankDyingIn(bank, []);
    const spans: Span[] = [];
    const seenModels: string[] = [];
    const extraSeen: string[] = [];

    const manager = CallbackManager.fromHandlers({
      handleChatModelStart: (_llm, _msgs, _runId, _p, _e, _t, meta) => {
        seenModels.push(typeof meta?.ls_model_name === 'string' ? meta.ls_model_name : 'unknown');
      },
    });

    const answer = await actor.run(
      'inv-cm',
      async (ctx) => {
        await using session = agent.open(ctx, { config: { callbacks: manager } });
        return await session.ask('Please move 5 from 1 to 2', {
          config: {
            callbacks: [
              {
                handleToolStart: (_tool, _input, _runId, _p, _t, _m, runName) => {
                  extraSeen.push(runName ?? 'unknown');
                },
              },
            ],
          },
        });
      },
      { spans },
    ).result;

    expect(answer).toBe('Done: moved 5');
    expect(seenModels).toEqual(['teller', 'teller']);
    expect(extraSeen).toEqual(['transfer']);
    expect(spans).toEqual([
      { name: 'node model' },
      { name: 'model teller/teller' },
      { name: 'node tools' },
      { name: 'tool transfer' },
      { name: 'node model' },
      { name: 'model teller/teller' },
    ]);
  });
});
