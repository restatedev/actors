/**
 * The coordinator: one agent per offsite (key `lisbon-1`). Its one tool briefs an agent for every attendee, all at
 * once, and waits for them: forty calls awaited outside `ctx.working`, so the coordinator can suspend while the
 * swarm works and resume with their answers, each call keyed so a retry joins the same forty invocations.
 */
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import * as restate from '@restatedev/actors';
import { pi } from '@restatedev/agents/pi';
import { z } from 'zod';
import { attendee } from './attendee.ts';
import { coordinatorModel, models } from './model.ts';
import { attendeeKey, CATALOG, type ItemId, itemKey, OFFSITE, ROSTER } from './roster.ts';
import { budget, inventory, options, post } from './world.ts';

const text = (t: string) => ({ output: [{ type: 'text' as const, text: t }] });

const briefAttendees = defineTool({
  name: 'brief_attendees',
  description:
    `Hand the plan to an agent for each of the ${ROSTER.length} attendees. Each books its attendee's flight, ` +
    'hotel and activity. Waits until all of them have finished, and returns what each booked and the total spend.',
  parameters: obj({ guidance: str() }),
  replay: 'safe',
  execute: async ({ guidance }, { callId }) => {
    const ctx = restate.ctx;
    const offsite = ctx.key;
    post(ctx, offsite, `${offsite}:${callId}:brief`, {
      who: 'coordinator',
      status: 'waiting',
      detail: `Waiting for ${ROSTER.length} attendee agents`,
      event: `📣 Coordinator briefed ${ROSTER.length} attendee agents`,
    });
    const answers = await Promise.allSettled(
      ROSTER.map((p) =>
        ctx
          .rpc(attendee, attendeeKey(offsite, p.id), { idempotencyKey: `${offsite}:${callId}:${p.id}` })
          .plan(guidance),
      ),
    );
    const [money, ...items] = await Promise.all([
      ctx.rpc(budget, offsite).status(),
      ...Object.keys(CATALOG).map((i) => ctx.rpc(inventory, itemKey(offsite, i as ItemId)).status()),
    ]);
    const done = answers.filter((a) => a.status === 'fulfilled').length;
    const count = (kind: string) =>
      items
        .filter((i) => i.kind === kind)
        .map((i) => `${i.name} ${i.who.length}/${i.capacity}`)
        .join(', ');
    return text(
      [
        `${done} of ${ROSTER.length} attendees are booked.`,
        `Spent €${money.spent.toLocaleString('en')} of €${money.budget.toLocaleString('en')}.`,
        `Hotels: ${count('hotel')}.`,
        `Activities: ${count('activity')}.`,
        '',
        ...answers.map((a, i) =>
          a.status === 'fulfilled' ? `- ${a.value}` : `- ${ROSTER[i]!.name}: not booked (${String(a.reason)})`,
        ),
      ].join('\n'),
    );
  },
});

const agent = pi({
  ...models,
  model: coordinatorModel,
  instructions:
    `You coordinate a team offsite in ${OFFSITE.city}, ${OFFSITE.dates}, with a budget of ` +
    `€${OFFSITE.budget.toLocaleString('en')}. Call brief_attendees once, with short guidance for the attendees' ` +
    'agents; they book their own trips. Then report the plan: where people stay, how many go to each activity, the ' +
    'total spend against the budget, and anything that needs attention.',
  tools: [briefAttendees],
});

export const coordinator = restate.actor({
  name: 'coordinator',
  options,
  handlers: {
    plan: {
      input: restate.serde.schema(z.string()),
      handler: async (ctx, request) => {
        const turn = ctx.invocation.id;
        post(ctx, ctx.key, `${turn}:start`, {
          who: 'coordinator',
          status: 'planning',
          detail: request,
          event: `🧭 ${request}`,
        });
        const answer = await agent.ask(ctx, request);
        post(ctx, ctx.key, `${turn}:done`, { who: 'coordinator', status: 'done', detail: answer });
        return answer;
      },
    },
  },
});
