/**
 * An attendee's agent: one actor key per person and offsite (`lisbon-1:ana`), its conversation in that key's
 * database. It books a flight, a hotel and an activity through the actors of `world.ts`.
 *
 * Every tool keys its calls by `${ctx.key}:${callId}`, the same in every attempt that runs or resumes the call: kill
 * the process mid-booking, and the retried turn gets each booking's first result instead of booking twice.
 */
import { defineTool } from '@earendil-works/pi-durable';
import { obj, oneOf } from '@earendil-works/pi-schema';
import * as restate from '@restatedev/actors';
import { pi } from '@restatedev/agents/pi';
import { z } from 'zod';
import { attendeeModel, models } from './model.ts';
import {
  ACTIVITIES,
  FARES,
  HOTELS,
  item,
  itemKey,
  OFFSITE,
  type ItemId,
  type Person,
  person,
  splitKey,
} from './roster.ts';
import { approvals, budget, inventory, options, post } from './world.ts';

const text = (t: string) => ({ output: [{ type: 'text' as const, text: t }] });

/** The current invocation's offsite and person, from its key. */
function me() {
  const ctx = restate.ctx;
  const [offsite, id] = splitKey(ctx.key);
  return { ctx, offsite, p: person(id) };
}

const bookFlight = defineTool({
  name: 'book_flight',
  description:
    "Book the attendee's return flight to Lisbon. Business class needs a manager's approval, which this tool asks " +
    'for and waits on. Answers "booked: …", or "rejected: …" if the manager said no.',
  parameters: obj({ cabin: oneOf(['economy', 'business']) }),
  replay: 'safe',
  execute: async ({ cabin }, { callId }) => {
    const { ctx, offsite, p } = me();
    const id = `${ctx.key}:${callId}`;
    const price = FARES[p.from]![cabin];
    const what = `${cabin} ${p.from} → Lisbon`;
    if (cabin === 'business') {
      post(ctx, offsite, `${id}:ask`, {
        who: p.id,
        status: 'waiting',
        detail: `Needs approval: ${what}`,
        approval: { key: id, what: `${what}, €${price.toLocaleString('en')}` },
        event: `✋ ${p.name} asks for ${what} (€${price.toLocaleString('en')})`,
      });
      // Awaited outside ctx.working: the invocation suspends, holding no process, until a manager decides.
      const decision = await ctx.rpc(approvals, id, { idempotencyKey: id }).decision({ who: p.id, what, price });
      post(ctx, offsite, `${id}:decided`, {
        who: p.id,
        status: 'booking',
        decided: { key: id, decision },
        event: `${decision === 'approved' ? '👍' : '👎'} ${p.name}'s business class: ${decision}`,
      });
      if (decision !== 'approved') return text(`rejected: ${decision}. Book economy instead.`);
    } else {
      post(ctx, offsite, `${id}:start`, { who: p.id, status: 'booking', detail: `Booking ${what}` });
    }
    await ctx.rpc(budget, offsite, { idempotencyKey: id }).charge({ id, who: p.id, what, amount: price });
    post(ctx, offsite, id, {
      who: p.id,
      status: 'planning',
      event: `✈️ ${p.name}: ${what}, €${price}`,
      booking: { kind: 'flight', item: what },
    });
    return text(`booked: ${what}, €${price}`);
  },
});

/** Takes a place at a hotel or an activity, if it has one left, and charges it to the budget. */
async function reserve(kind: 'hotel' | 'activity', choice: ItemId, callId: string) {
  const { ctx, offsite, p } = me();
  const id = `${ctx.key}:${callId}`;
  post(ctx, offsite, `${id}:start`, { who: p.id, status: 'booking', detail: `Trying ${item(choice).name}` });
  const r = await ctx.rpc(inventory, itemKey(offsite, choice), { idempotencyKey: id }).reserve({ who: ctx.key });
  if (!r.ok) {
    post(ctx, offsite, id, { who: p.id, status: 'planning', event: `⛔ ${p.name}: ${r.name} is full` });
    return text(`full: ${r.name} has no places left (${r.taken} of ${r.capacity} taken). Try the next choice.`);
  }
  await ctx.rpc(budget, offsite, { idempotencyKey: id }).charge({ id, who: p.id, what: r.name, amount: r.price });
  post(ctx, offsite, id, {
    who: p.id,
    status: 'planning',
    event: `${kind === 'hotel' ? '🏨' : '🎟️'} ${p.name}: ${r.name} (${r.taken}/${r.capacity})`,
    booking: { kind, item: r.name },
  });
  return text(`booked: ${r.name}, €${r.price}`);
}

const bookHotel = defineTool({
  name: 'book_hotel',
  description: 'Book a room for the three nights. Answers "booked: …", or "full: …" if the hotel has no room left.',
  parameters: obj({ hotel: oneOf(HOTELS) }),
  replay: 'safe',
  execute: ({ hotel }, { callId }) => reserve('hotel', hotel, callId),
});

const joinActivity = defineTool({
  name: 'join_activity',
  description: 'Sign up for an activity on the free afternoon. Answers "booked: …", or "full: …" if it has no places.',
  parameters: obj({ activity: oneOf(ACTIVITIES) }),
  replay: 'safe',
  execute: ({ activity }, { callId }) => reserve('activity', activity, callId),
});

const agent = pi({
  ...models,
  model: attendeeModel,
  instructions:
    "You are one attendee's travel agent for a team offsite. With your tools, book exactly one flight, one hotel and " +
    "one activity for them. Make bookings that don't depend on each other at the same time. When a choice is full, " +
    "try their next one. Business class needs a manager's approval: book_flight asks for it, and if the manager " +
    'says no, book economy. When everything is booked, answer with one line listing what you booked.',
  tools: [bookFlight, bookHotel, joinActivity],
});

const names = (ids: ItemId[]) => ids.map((i) => item(i).name).join(', ');

const brief = (p: Person, guidance: string) =>
  [
    `Plan ${p.name}'s trip to the team offsite in ${OFFSITE.city}, ${OFFSITE.dates}.`,
    `${p.name} lives in ${p.from} and asked for ${p.cabin} class.`,
    `Hotels, most wanted first: ${names(p.hotels)}.`,
    `Activities, most wanted first: ${names(p.activities)}.`,
    `The coordinator says: ${guidance}`,
    `Profile: ${JSON.stringify({ name: p.name, cabin: p.cabin, hotels: p.hotels, activities: p.activities })}`,
  ].join('\n');

export const attendee = restate.actor({
  name: 'attendee',
  options,
  handlers: {
    plan: {
      input: restate.serde.schema(z.string()),
      handler: async (ctx, guidance) => {
        const { offsite, p } = me();
        const turn = ctx.invocation.id;
        post(ctx, offsite, `${turn}:start`, { who: p.id, status: 'planning', detail: 'Reading the brief' });
        try {
          const answer = await agent.ask(ctx, brief(p, guidance));
          post(ctx, offsite, `${turn}:done`, { who: p.id, status: 'done', detail: answer });
          return answer;
        } catch (error) {
          if (error instanceof restate.TerminalError) {
            post(ctx, offsite, `${turn}:failed`, { who: p.id, status: 'failed', detail: error.message });
          }
          throw error;
        }
      },
    },
    // A handler, not a view: pi opens its storage with a migration, which a view's read-only database refuses.
    history: (ctx) => agent.transcript(ctx),
  },
});
