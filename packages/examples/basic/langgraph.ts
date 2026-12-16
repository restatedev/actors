/**
 * A LangGraph agent running on a Restate actor.
 * Each user key stores its graph checkpoints in its own SQLite database, and
 * the `book_room` tool calls a separate `bookings` actor with an idempotency
 * key so each booking is recorded once even if a turn is retried.
 *
 *   OPENAI_API_KEY=... node basic/langgraph.ts
 *   # Start Restate in another terminal: see docs/start/first-actor.md ("Run it")
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/assistant/alice/chat --json '"Book Room A on 2026-12-18 at 14:00"'
 *     # => the assistant's answer, in the model's words
 *   curl localhost:8080/assistant/alice/history
 *     # => [{"role":"user","text":"..."},{"role":"tool call","text":"book_room"},{"role":"assistant","text":"..."}]
 *   curl localhost:8080/bookings/office/list
 *     # => [{"id":"inv_...","room":"Room A","date":"2026-12-18","time":"14:00"}]
 */
import * as restate from '@restatedev/actors';
import { actorContext, ask, messages, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, agent, message),
  },
  views: {
    history: async (ctx) => formatHistory(await messages(ctx.db)),
  },
});

const model = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });
const tools = [bookRoomTool()];
const modelWithTools = model.bindTools(tools);

const agent = new StateGraph(MessagesAnnotation)
  .addNode('model', async (state) => ({ messages: [await modelWithTools.invoke(state.messages)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

function bookRoomTool() {
  return tool(
    async (booking, config) => {
      const ctx = actorContext(config);
      if (!config.toolCall?.id) {
        throw new Error('Tool call is missing an id.');
      }
      // ctx.key and toolCall.id stay the same on every retry and resumed turn, so bookings records each call once.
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

type HistoryRow = { role: 'user' | 'assistant' | 'tool call'; text: string };

function formatHistory(thread: readonly BaseMessage[]): HistoryRow[] {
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

interface Booking {
  room: string;
  date: string;
  time: string;
}

const bookings = restate.actor({
  name: 'bookings',
  schema: ['CREATE TABLE bookings (id TEXT PRIMARY KEY, room TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL)'],
  handlers: {
    book: async (ctx, booking: Booking) => {
      // ctx.invocation.id stays the same across retries, so a duplicate attempt writes nothing new.
      await ctx.db.execute('INSERT OR IGNORE INTO bookings (id, room, date, time) VALUES (?, ?, ?, ?)', [
        ctx.invocation.id,
        booking.room,
        booking.date,
        booking.time,
      ]);
      return `Booked ${booking.room} on ${booking.date} at ${booking.time}.`;
    },
  },
  views: {
    list: (ctx) => ctx.db.query('SELECT id, room, date, time FROM bookings ORDER BY rowid'),
  },
});

await restate.serve(assistant, bookings);
