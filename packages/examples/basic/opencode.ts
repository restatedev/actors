/**
 * An OpenCode agent running on a Restate actor.
 * Each user key stores its OpenCode session in its own `opencode` database, and
 * the `book_room` tool calls a separate `bookings` actor with an idempotency key
 * so each booking is recorded once even if a turn is retried.
 *
 *   OPENAI_API_KEY=... node basic/opencode.ts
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
import { ask, messages, type OpenCodeMessage, type OpenCodeOptions } from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, agentOptions, message),
    // A handler, not a view: OpenCode runs migrations on startup, which a view's read-only database refuses.
    history: async (ctx) => formatHistory(await messages(ctx, agentOptions)),
  },
});

const agentOptions: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [bookRoomPlugin(ctx)],
};

function bookRoomPlugin(ctx: restate.ActorContext): Plugin.Plugin {
  return {
    id: 'assistant.tools',
    async setup(plugin) {
      const registration = await plugin.tool.transform((editor) => {
        // Remove OpenCode's built-in coding tools (bash, read, edit, ...).
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'book_room',
          description: 'Book a meeting room for a date and time.',
          input: z.object({ room: z.string(), date: z.string(), time: z.string() }),
          options: { codemode: false },
          execute: async (booking) => {
            // OpenCode issues a new call id after a restart, so key by invocation, tool name, and effect fields.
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

type HistoryRow = { role: 'user' | 'assistant' | 'tool call'; text: string };

function formatHistory(session: readonly OpenCodeMessage[]): HistoryRow[] {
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
