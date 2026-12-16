/**
 * A scripted model, so the demo runs without an API key and the same way every time. It reads the conversation pi
 * sends it and answers as a careful agent would: book what is still missing, in parallel, take the next choice when
 * something is full, then summarize. Each answer takes a few seconds, as a real model's would (`THINK_MS`).
 *
 * Set `MODEL` (`anthropic/claude-sonnet-5-5`, `openai/gpt-6-sol`, …) to use a real model instead: see `model.ts`.
 */
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { AssistantMessage, Message, ToolCall, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import * as restate from '@restatedev/actors';

const THINK_MS = Number(process.env.THINK_MS ?? 4000);

/**
 * Where every model request is logged as it starts and as it completes, with the agent's key and the request's
 * fingerprint. A file, so the log survives the process: the dashboard reads it.
 */
export const REQUESTS_LOG =
  process.env.REQUESTS_LOG ?? fileURLToPath(new URL('../model-requests.log', import.meta.url));

const textOf = (content: Message['content']): string =>
  typeof content === 'string'
    ? content
    : content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');

const say = (text: string) => fauxAssistantMessage(fauxText(text));

const call = (calls: [string, ToolCall['arguments']][], text?: string) =>
  fauxAssistantMessage([...(text ? [fauxText(text)] : []), ...calls.map(([name, args]) => fauxToolCall(name, args))], {
    stopReason: 'toolUse',
  });

/** The tool calls made so far, each with its result. */
function toolsSoFar(context: TranscriptContext) {
  const results = new Map<string, string>();
  for (const m of context.messages) if (m.role === 'toolResult') results.set(m.toolCallId, textOf(m.content));
  const calls: { name: string; args: Record<string, unknown>; result: string | undefined }[] = [];
  for (const m of context.messages) {
    if (m.role !== 'assistant') continue;
    for (const c of m.content) {
      if (c.type === 'toolCall') calls.push({ name: c.name, args: c.arguments, result: results.get(c.id) });
    }
  }
  return calls;
}

interface Profile {
  name: string;
  cabin: string;
  hotels: string[];
  activities: string[];
}

/** An attendee's agent: a flight, a hotel and an activity, each retried with the next choice while full. */
function attendee(context: TranscriptContext): AssistantMessage {
  const brief = textOf(context.messages.find((m) => m.role === 'user')!.content);
  const profile = JSON.parse(/Profile: (\{.*\})/.exec(brief)![1]!) as Profile;
  const calls = toolsSoFar(context);
  const tried = (name: string) => calls.filter((c) => c.name === name);
  const booked = (name: string) => tried(name).some((c) => c.result?.startsWith('booked'));

  const next: [string, ToolCall['arguments']][] = [];
  if (!booked('book_flight')) {
    const flights = tried('book_flight');
    if (flights.length === 0) next.push(['book_flight', { cabin: profile.cabin }]);
    else if (flights.at(-1)!.result?.startsWith('rejected')) next.push(['book_flight', { cabin: 'economy' }]);
  }
  if (!booked('book_hotel')) {
    const hotel = profile.hotels.find((h) => !tried('book_hotel').some((c) => c.args.hotel === h));
    if (hotel !== undefined) next.push(['book_hotel', { hotel }]);
  }
  if (!booked('join_activity')) {
    const activity = profile.activities.find((a) => !tried('join_activity').some((c) => c.args.activity === a));
    if (activity !== undefined) next.push(['join_activity', { activity }]);
  }
  if (next.length > 0) {
    const full = calls.filter((c) => c.result?.startsWith('full'));
    return call(next, full.length > 0 ? `${full.length} of my choices are full; trying the next.` : undefined);
  }
  const summary = calls
    .filter((c) => c.result?.startsWith('booked'))
    .map((c) => c.result!.replace(/^booked: /, ''))
    .join('; ');
  return say(`${profile.name}: ${summary}.`);
}

/** The coordinator: briefs the attendees, then reports what they booked. */
function coordinator(context: TranscriptContext): AssistantMessage {
  const [brief] = toolsSoFar(context);
  if (brief === undefined) {
    return call(
      [
        [
          'brief_attendees',
          {
            guidance:
              'Fly in on March 15 and out on March 18. Stay at Hotel Alfama if it has room, so we are together. ' +
              'Pick one activity for Tuesday afternoon.',
          },
        ],
      ],
      'Briefing an agent for each of the 40 attendees.',
    );
  }
  return say(`The offsite is planned.\n\n${brief.result ?? ''}`);
}

/** pi-ai models with one provider, `scripted`, and its models `attendee` and `coordinator`. */
export function scriptedModels() {
  const faux = fauxProvider({ provider: 'scripted', models: [{ id: 'attendee' }, { id: 'coordinator' }] });
  const reply = async (
    context: TranscriptContext,
    options: { signal?: AbortSignal } | undefined,
    _state: unknown,
    model: { id: string },
  ) => {
    // The provider takes a reply from its queue as each request starts: keep the queue full.
    faux.appendResponses([reply]);
    // The request's fingerprint: the same conversation sent again has the same one.
    const request = createHash('sha1').update(JSON.stringify(context.messages)).digest('hex').slice(0, 12);
    const who = restate.ctx.key;
    appendFileSync(REQUESTS_LOG, `start ${Date.now()} ${who} ${request}\n`);
    await sleep(THINK_MS * (0.6 + Math.random() * 0.8), undefined, { signal: options?.signal });
    const answer = model.id === 'coordinator' ? coordinator(context) : attendee(context);
    appendFileSync(REQUESTS_LOG, `done ${Date.now()} ${who} ${request}\n`);
    return answer;
  };
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}
