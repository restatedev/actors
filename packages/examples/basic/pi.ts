/**
 * A pi-durable agent running on a Restate actor.
 * Each user key gets its own SQLite database for conversation state, and the
 * `book_room` tool calls a separate `bookings` actor with an idempotency key so
 * each booking is recorded once even if a turn is retried.
 *
 *   OPENAI_API_KEY=... node basic/pi.ts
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
import { ask, messages } from '@restatedev/agents/pi';
import { contentText, type Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, agentOptions(ctx), message),
    // A handler, not a view: pi runs migrations when opening storage, which a view's read-only database refuses.
    history: async (ctx) => formatHistory(await messages(ctx, agentOptions(ctx))),
  },
});

const models = createModels();
models.setProvider(openaiProvider());
const model = { provider: 'openai', modelId: 'gpt-6-sol' };
const agentOptions = (ctx: restate.ActorContext) => ({ models, agent: { model }, tools: [bookRoomTool(ctx)] });

function bookRoomTool(ctx: restate.ActorContext) {
  return defineTool({
    name: 'book_room',
    description: 'Book a meeting room for a date and time.',
    parameters: obj({ room: str(), date: str(), time: str() }),
    replay: 'safe',
    execute: async (booking, { callId }) => {
      // ctx.key and callId stay the same on every retry and resumed turn, so bookings records each call once.
      const idempotencyKey = `${ctx.key}:${callId}`;
      const confirmation = await ctx.rpc(bookings, 'office', { idempotencyKey }).book(booking);
      return { output: [{ type: 'text', text: confirmation }] };
    },
  });
}

type HistoryRow = { role: 'user' | 'assistant' | 'tool call'; text: string };

function formatHistory(conversation: readonly Message[]): HistoryRow[] {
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
