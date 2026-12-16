// The handlers of the docs' teller programs (packages/examples/docs/pi-teller.ts
// and langgraph-teller.ts), as they are written there, with scripted models.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/actors';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { contentText, type Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { int, obj, str } from '@earendil-works/pi-schema';
import { defineTool } from '@earendil-works/pi-durable';
import { ask, messages, actorContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import {
  ask as ocAsk,
  messages as ocMessages,
  type OpenCodeMessage,
  type OpenCodeOptions,
} from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';
import { ask as piAsk, messages as piMessages } from '@restatedev/agents/pi';
import { Teller } from './fakes/langgraph.ts';
import {
  MODEL as OC_MODEL,
  script as ocScript,
  scriptedFetch,
  scriptedPlugin,
  teller as ocTeller,
} from './fakes/opencode.ts';
import { callTools, fakeProvider, say, teller, textOf } from './fakes/pi.ts';
import { actorOf, bankDyingIn, type Call } from './attempt.ts';

const books = restate.actor({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const ORDER = { id: 'order-7', message: 'Please move 4 from 1 to 3' };

const piTransfer = (ctx: restate.ActorContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
      return { output: [{ type: 'text', text: moved }] };
    },
  });

const langgraphTransfer = tool(
  async (move, config) => {
    const ctx = actorContext(config);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);

describe("pi's teller (packages/examples/docs/pi-teller.ts)", () => {
  const bank = restate.actor({ name: 'pi_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const asked: string[] = [];
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        asked.push(textOf(context.messages.at(-1)!.content));
        return teller(context);
      }),
    );
    const pi = (ctx: restate.ActorContext) => ({
      models,
      agent: { model: { provider: 'teller', modelId: 'teller' } },
      tools: [piTransfer(ctx)],
    });
    const chatWithId = (ctx: restate.ActorContext, { id, message }: { id: string; message: string }) =>
      piAsk(ctx, pi(ctx), message, { requestId: id });
    const { actor, calls } = bankDyingIn(bank, []);
    const first = await actor.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await actor.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
    const stored = await actor.run('read', (ctx) => piMessages(ctx, pi(ctx))).result;
    expect(stored.filter((m) => m.role === 'user' || m.role === 'assistant').length).toBeGreaterThanOrEqual(2);
  });
});

class CountingTeller extends Teller {
  readonly asked: string[] = [];
  override reply(thread: BaseMessage[]) {
    this.asked.push(thread.at(-1)!.text);
    return super.reply(thread);
  }
}

class QuietTeller extends CountingTeller {
  override reply(thread: BaseMessage[]) {
    const reply = super.reply(thread);
    return reply.tool_calls?.length ? new AIMessage({ content: '', tool_calls: reply.tool_calls }) : reply;
  }
}

const appOf = (model: Teller) => {
  const tools = [langgraphTransfer];
  const bound = model.bindTools(tools);
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages: thread }) => ({ messages: [await bound.invoke(thread)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model')
    .compile({ checkpointer: new SqlCheckpointSaver() });
};

const history = async (ctx: restate.ViewContext) =>
  (await messages(ctx.db)).flatMap((m) => {
    if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
    if (!AIMessage.isInstance(m)) return [];
    const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
    if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
    return rows;
  });

describe("LangGraph's teller (packages/examples/docs/langgraph-teller.ts)", () => {
  const bank = restate.actor({ name: 'langgraph_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const model = new CountingTeller({});
    const app = appOf(model);
    const chatWithId = (ctx: restate.ActorContext, { id, message }: { id: string; message: string }) =>
      ask(ctx, app, message, { requestId: id });
    const { actor, calls } = bankDyingIn(bank, []);
    const first = await actor.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await actor.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(model.asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
    expect(await actor.read(history)).toEqual([
      { role: 'user', text: 'Please move 4 from 1 to 3' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 4' },
    ]);
  });

  it('history: a row per tool call where the model said nothing, no empty rows, and no tool results', async () => {
    const app = appOf(new QuietTeller({}));
    const { actor } = bankDyingIn(bank, []);
    await actor.run('inv1', (ctx) => ask(ctx, app, 'Please move 5 from 1 to 2')).result;
    const kept = await actor.read(async (ctx) => (await messages(ctx.db)).map((m) => [m.getType(), m.text]));
    expect(kept).toEqual([
      ['human', 'Please move 5 from 1 to 2'],
      ['ai', ''],
      ['tool', 'moved 5'],
      ['ai', 'Done: moved 5'],
    ]);
    expect(await actor.read(history)).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);
  });

  it('history: empty on a key never written', async () => {
    const { actor } = bankDyingIn(bank, []);
    expect(await actor.read(history)).toEqual([]);
  });
});

function opencodeTransferPlugin(ctx: restate.ActorContext): Plugin.Plugin {
  return {
    id: 'teller.tools',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'transfer',
          description: 'Move an amount of money from one account to another.',
          input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
          options: { codemode: false },
          execute: async (move) => {
            const idempotencyKey = `${ctx.invocation.id}:transfer:${move.from}:${move.to}:${move.amount}`;
            const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
            return { content: moved };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function opencodeHistoryRows(all: OpenCodeMessage[]) {
  return all.flatMap((m) => {
    if (m.type === 'user') return [{ role: 'user', text: m.text }];
    if (m.type !== 'assistant') return [];
    const text = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
    const rows = m.content.flatMap((part) => (part.type === 'tool' ? [{ role: 'tool call', text: part.name }] : []));
    if (text !== '') rows.unshift({ role: 'assistant', text });
    return rows;
  });
}

describe("OpenCode's teller (packages/examples/docs/opencode-teller.ts)", () => {
  const bank = restate.actor({ name: 'opencode_teller', handlers: {} });
  const options: OpenCodeOptions = {
    config: { default_agent: 'build' },
    model: OC_MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: (ctx) => [scriptedPlugin, opencodeTransferPlugin(ctx)],
  };

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    ocScript.requests.length = 0;
    ocScript.response = 'streams';
    ocScript.lead = undefined;
    ocScript.reply = ocTeller;
    const { actor, calls } = bankDyingIn(bank, []);
    const first = await actor.run('inv1', (ctx) => ocAsk(ctx, options, ORDER.message, { requestId: ORDER.id })).result;
    const requestsAfterFirst = ocScript.requests.length;
    const second = await actor.run('inv2', (ctx) => ocAsk(ctx, options, ORDER.message, { requestId: ORDER.id })).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(ocScript.requests.length).toBe(requestsAfterFirst);
    expect(calls).toHaveLength(1);
    const stored = await actor.run('read', (ctx) => ocMessages(ctx, options)).result;
    expect(opencodeHistoryRows(stored)).toEqual([
      { role: 'user', text: 'Please move 4 from 1 to 3' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 4' },
    ]);
  }, 30_000);
});

interface Booking {
  room: string;
  date: string;
  time: string;
}

const bookings = restate.actor({
  name: 'bookings',
  handlers: {
    book: async (_ctx, booking: Booking) => `Booked ${booking.room} on ${booking.date} at ${booking.time}.`,
  },
});

type HistoryRow = { role: 'user' | 'assistant' | 'tool call'; text: string };

function formatPiHistory(conversation: readonly Message[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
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

function formatLangGraphHistory(thread: readonly BaseMessage[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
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

function formatOpenCodeHistory(session: readonly OpenCodeMessage[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const message of session) {
    if (message.type === 'user') {
      rows.push({ role: 'user', text: message.text });
      continue;
    }
    if (message.type !== 'assistant') continue;
    let text = '';
    const toolNames: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text') text += part.text;
      else if (part.type === 'tool') toolNames.push(part.name);
    }
    if (text !== '') {
      rows.push({ role: 'assistant', text });
    }
    for (const name of toolNames) {
      rows.push({ role: 'tool call', text: name });
    }
  }
  return rows;
}

function piBookRoomTool(ctx: restate.ActorContext) {
  return defineTool({
    name: 'book_room',
    description: 'Book a meeting room for a date and time.',
    parameters: obj({ room: str(), date: str(), time: str() }),
    replay: 'safe',
    execute: async (booking, { callId }) => {
      const idempotencyKey = `${ctx.key}:${callId}`;
      const confirmation = await ctx.rpc(bookings, 'office', { idempotencyKey }).book(booking);
      return { output: [{ type: 'text', text: confirmation }] };
    },
  });
}

function langgraphBookRoomTool() {
  return tool(
    async (booking, config) => {
      const ctx = actorContext(config);
      if (!config.toolCall?.id) {
        throw new Error('Tool call is missing an id.');
      }
      const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
      return ctx.rpc(bookings, 'office', { idempotencyKey }).book(booking);
    },
    {
      name: 'book_room',
      description: 'Book a meeting room for a date and time.',
      schema: z.object({ room: z.string(), date: z.string(), time: z.string() }),
    },
  );
}

function opencodeBookRoomPlugin(ctx: restate.ActorContext): Plugin.Plugin {
  return {
    id: 'assistant.tools',
    async setup(plugin) {
      const registration = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'book_room',
          description: 'Book a meeting room for a date and time.',
          input: z.object({ room: z.string(), date: z.string(), time: z.string() }),
          options: { codemode: false },
          execute: async (booking) => {
            const idempotencyKey = `${ctx.invocation.id}:book_room:${booking.room}:${booking.date}:${booking.time}`;
            const confirmation = await ctx.rpc(bookings, 'office', { idempotencyKey }).book(booking);
            return { content: confirmation };
          },
        });
      });
      return () => registration.dispose();
    },
  };
}

class BookingModel extends Teller {
  override reply(thread: BaseMessage[]) {
    const last = thread.at(-1)!;
    if (last.getType() === 'tool') return new AIMessage(last.text);
    return new AIMessage({
      content: '',
      tool_calls: [
        { id: 'call_book_1', name: 'book_room', args: { room: 'Room A', date: '2026-12-18', time: '14:00' } },
      ],
    });
  }
}

describe('basic agent examples (packages/examples/basic/{pi,langgraph,opencode}.ts)', () => {
  const assistant = restate.actor({ name: 'assistant', handlers: {} });
  const booking = { room: 'Room A', date: '2026-12-18', time: '14:00' };
  const confirmation = 'Booked Room A on 2026-12-18 at 14:00.';

  it('pi: book_room calls bookings with key and callId, and formatHistory returns plain rows', async () => {
    const models = createModels();
    models.setProvider(
      fakeProvider('assistant', 'assistant', (context) => {
        const last = context.messages.at(-1)!;
        if (last.role === 'toolResult') return say(textOf(last.content));
        return callTools([['book_room', booking]]);
      }),
    );
    const agentOptions = (ctx: restate.ActorContext) => ({
      models,
      agent: { model: { provider: 'assistant', modelId: 'assistant' } },
      tools: [piBookRoomTool(ctx)],
    });
    const calls: Call[] = [];
    const actor = actorOf(
      assistant,
      async (call) => {
        calls.push(call);
        return confirmation;
      },
      'alice',
    );
    const answer = await actor.run('inv1', (ctx) => piAsk(ctx, agentOptions(ctx), 'Book room A on 2026-12-18 at 14:00'))
      .result;
    expect(answer).toBe(confirmation);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe('bookings');
    expect(calls[0]?.key).toBe('office');
    expect(calls[0]?.method).toBe('book');
    expect(calls[0]?.idempotencyKey).toMatch(/^alice:/);
    const rows = await actor.run('read', async (ctx) => formatPiHistory(await piMessages(ctx, agentOptions(ctx))))
      .result;
    expect(rows).toEqual([
      { role: 'user', text: 'Book room A on 2026-12-18 at 14:00' },
      { role: 'tool call', text: 'book_room' },
      { role: 'assistant', text: confirmation },
    ]);
  });

  it('LangGraph: book_room calls bookings with key and toolCall.id, and history reads in a view', async () => {
    const tools = [langgraphBookRoomTool()];
    const modelWithTools = new BookingModel({}).bindTools(tools);
    const agent = new StateGraph(MessagesAnnotation)
      .addNode('model', async (state) => ({ messages: [await modelWithTools.invoke(state.messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer: new SqlCheckpointSaver() });
    const calls: Call[] = [];
    const actor = actorOf(
      assistant,
      async (call) => {
        calls.push(call);
        return confirmation;
      },
      'alice',
    );
    const answer = await actor.run('inv1', (ctx) => ask(ctx, agent, 'Book room A on 2026-12-18 at 14:00')).result;
    expect(answer).toBe(confirmation);
    expect(calls).toEqual([
      { service: 'bookings', method: 'book', key: 'office', parameter: booking, idempotencyKey: 'alice:call_book_1' },
    ]);
    const rows = await actor.read(async (ctx) => formatLangGraphHistory(await messages(ctx.db)));
    expect(rows).toEqual([
      { role: 'user', text: 'Book room A on 2026-12-18 at 14:00' },
      { role: 'tool call', text: 'book_room' },
      { role: 'assistant', text: confirmation },
    ]);
  });

  it('OpenCode: bookRoomPlugin removes the built-in coding tools, keys by invocation and effect fields, and formats history', async () => {
    ocScript.requests.length = 0;
    ocScript.response = 'streams';
    ocScript.lead = undefined;
    ocScript.reply = ({ prompt }) => {
      const last = prompt.at(-1)!;
      if (last.role === 'tool') return { text: confirmation };
      return { call: { id: 'call_oc_1', name: 'book_room', input: booking } };
    };
    const agentOptions: OpenCodeOptions = {
      config: { default_agent: 'build' },
      model: OC_MODEL,
      agent: 'build',
      fetch: scriptedFetch,
      plugins: (ctx) => [scriptedPlugin, opencodeBookRoomPlugin(ctx)],
    };
    const calls: Call[] = [];
    const actor = actorOf(
      assistant,
      async (call) => {
        calls.push(call);
        return confirmation;
      },
      'alice',
    );
    const answer = await actor.run('inv1', (ctx) => ocAsk(ctx, agentOptions, 'Book room A on 2026-12-18 at 14:00'))
      .result;
    expect(answer).toBe(confirmation);
    expect(ocScript.requests[0]?.tools).toContain('book_room');
    expect(ocScript.requests[0]?.tools).not.toContain('bash');
    expect(ocScript.requests[0]?.tools).not.toContain('read');
    expect(calls).toEqual([
      {
        service: 'bookings',
        method: 'book',
        key: 'office',
        parameter: booking,
        idempotencyKey: 'inv1:book_room:Room A:2026-12-18:14:00',
      },
    ]);
    const stored = await actor.run('read', (ctx) => ocMessages(ctx, agentOptions)).result;
    expect(formatOpenCodeHistory(stored)).toEqual([
      { role: 'user', text: 'Book room A on 2026-12-18 at 14:00' },
      { role: 'tool call', text: 'book_room' },
      { role: 'assistant', text: confirmation },
    ]);
  }, 30_000);
});
