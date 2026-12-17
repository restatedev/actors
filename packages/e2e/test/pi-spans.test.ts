// The spans of a pi turn in Restate's attempt record, against a real Restate
// server: each model request and each tool call of a turn run through `ask`
// is a span, named for what it is, side by side under the span the turn runs
// in (none here): pi's telemetry opens them and nothing runs inside them, so
// what a tool does (its call to another object, its statement's commit) is
// under no span, as pi's commits are; one that fails ends with its error.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/actors';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { pi } from '@restatedev/agents/pi';
import {
  admin,
  attach,
  call as ingress,
  type Event,
  events,
  gate,
  held,
  isWaiting,
  open,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  skip,
  until,
} from './restate.ts';

/** What a failing model request fails with: an error pi does not retry. */
const FAILS = 'the scripted model rejects this request (400 Bad Request)';

const call = (...names: string[]) =>
  fauxAssistantMessage(
    names.map((name) => fauxToolCall(name, { sku: 'A7' })),
    { stopReason: 'toolUse' },
  );

function scripted() {
  const faux = fauxProvider({ provider: 'scripted', models: [{ id: 'spans' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context) => {
    faux.appendResponses([reply]);
    const message = contentText(context.messages.find((m) => m.role === 'user')!.content, '');
    const results = context.messages.filter((m) => m.role === 'toolResult').length;
    // `gated <key>`: the first model request waits for the test, then the tool `gated` does.
    if (message.startsWith('gated ') && results === 0) {
      await gate(`pi-model/${message.slice(6)}`);
      return call('gated');
    }
    if (message === 'fail') return fauxAssistantMessage([], { stopReason: 'error', errorMessage: FAILS });
    if (message === 'sequence' && results === 0) return call('lookup');
    if (message === 'sequence' && results === 1) return call('note');
    if (message === 'parallel' && results === 0) return call('lookup', 'note');
    if ((message === 'broken' || message === 'wait') && results === 0) return call(message);
    return fauxAssistantMessage(fauxText(`answered after ${results} tool results`));
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

const text = (t: string) => ({ output: [{ type: 'text' as const, text: t }] });

const spanStock = restate.actor({
  name: 'SpanStock',
  handlers: { count: async (_ctx: restate.ActorContext, sku: string) => `${sku}: 7 in stock` },
});

const models = scripted();
const spanAgent = pi({
  models,
  agent: { model: { provider: 'scripted', modelId: 'spans' } },
  tools: [
    defineTool({
      name: 'lookup',
      description: 'Looks up the stock of a product.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async ({ sku }, { callId }) => {
        await sleep(300);
        return text(
          await restate.ctx.rpc(spanStock, 'main', { idempotencyKey: `${restate.ctx.key}:${callId}` }).count(sku),
        );
      },
    }),
    defineTool({
      name: 'note',
      description: 'Notes a product.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async ({ sku }) => {
        await sleep(300);
        await restate.ctx.db.execute('INSERT INTO notes (sku) VALUES (?)', [sku]);
        return text(`noted ${sku}`);
      },
    }),
    defineTool({
      name: 'gated',
      description: 'Waits for the test.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async () => {
        await restate.ctx.working(() => gate(`pi-tool/${restate.ctx.key}`));
        return text('opened');
      },
    }),
    defineTool({
      name: 'broken',
      description: 'Always fails.',
      parameters: obj({ sku: str() }),
      execute: async () => {
        throw new Error('the tool broke');
      },
    }),
    defineTool({
      name: 'wait',
      description: 'Waits for an answer.',
      parameters: obj({ sku: str() }),
      replay: 'safe',
      execute: async (_args, { callId }) => {
        return text(
          await restate.ctx.rpc<string>({
            service: 'SpanHeld',
            key: restate.ctx.key,
            handler: 'wait',
            input: null,
            idempotencyKey: `${restate.ctx.key}:${callId}`,
          }),
        );
      },
    }),
  ],
});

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

/** pi's stored schema version, and whether the table `tasks` takes the status `sleeping` (version 2 on). */
const piSchema = async (db: restate.DatabaseReader) => {
  const tables = await db.values("SELECT sql FROM sqlite_master WHERE name = 'restate_pi_tasks'");
  if (tables.length === 0) return null;
  const [[version]] = (await db.values('SELECT version FROM restate_pi_durable_schema')) as [[number]];
  return { version, sleeping: String(tables[0]![0]).includes("'sleeping'") };
};

const spans = restate.actor({
  name: 'Spans',
  schema: ['CREATE TABLE notes (sku TEXT NOT NULL)'],
  handlers: {
    chat: async (ctx: restate.ActorContext, message: string) => spanAgent.ask(ctx, message),
    /** The transcript, read in a handler (which stores pi's migrations). */
    transcript: async (ctx: restate.ActorContext) => spanAgent.transcript(ctx),
    /** pi's schema as stored, read without opening pi's storage. */
    schema: async (ctx: restate.ActorContext) => piSchema(ctx.db),
    downgrade: async (ctx: restate.ActorContext) =>
      ctx.db.transaction(async (tx) => {
        for (const statement of DOWNGRADE_TO_1) await tx.execute(statement);
      }),
    future: async (ctx: restate.ActorContext) => ctx.db.execute('UPDATE restate_pi_durable_schema SET version = 99'),
  },
  views: {
    history: async (ctx: restate.ViewContext) => spanAgent.transcript(ctx),
    /** The transcript, and pi's schema as the view's session holds it afterwards. */
    historyAndSchema: async (ctx: restate.ViewContext) => ({
      transcript: await spanAgent.transcript(ctx),
      schema: await piSchema(ctx.db),
    }),
    schemaInView: async (ctx: restate.ViewContext) => piSchema(ctx.db),
  },
});

const spanHeld = restate.object({
  name: 'SpanHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`SpanHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

interface Shown {
  name: string;
  parent: string;
  attempt: number;
  ended: 'ok' | 'failed' | 'open';
  failure?: string;
}

async function spansOf(id: string): Promise<{ shown: Shown[]; nested: [string, string][]; late: string[] }> {
  const record: Event[] = await events(id);
  const byId = new Map<unknown, Shown>();
  const ended = new Set<unknown>();
  const nested: [string, string][] = [];
  const late: string[] = [];
  let attempt = 0;
  for (const event of record) {
    if (event.ty === 'AttemptStarted') attempt++;
    const parent = event.parent_span_id as number | undefined;
    if (parent !== undefined && parent !== 0 && ended.has(`${attempt}/${parent}`)) {
      late.push(JSON.stringify(event));
    }
    if (event.ty === 'ActionRecorded' && parent !== undefined && parent !== 0) {
      nested.push([String(event.name), byId.get(`${attempt}/${parent}`)?.name ?? '?']);
    }
    if (event.ty === 'SpanStarted') {
      byId.set(`${attempt}/${event.span_id as number}`, {
        name: String(event.name),
        parent: parent ? (byId.get(`${attempt}/${parent}`)?.name ?? '?') : '-',
        attempt,
        ended: 'open',
      });
    }
    if (event.ty === 'SpanEnded') {
      const key = `${attempt}/${event.span_id as number}`;
      ended.add(key);
      const span = byId.get(key);
      if (span !== undefined) {
        const result = event.result as { variant?: string; message?: string } | undefined;
        span.ended = result?.variant === 'failure' ? 'failed' : 'ok';
        if (result?.variant === 'failure') span.failure = result.message;
      }
    }
  }
  return { shown: [...byId.values()], nested, late };
}

describe.skipIf(skip)("the spans of a pi turn in Restate's record, against a Restate server", () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([spans, spanStock, spanHeld]));
  });
  afterAll(async () => {
    await close?.();
  });

  it('[T-39] a turn of two tool rounds: a span per model request and per tool call, in order, side by side; tool actions and pi commits under no span', async () => {
    const id = await send('Spans/seq/chat', 'sequence');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.name, s.parent, s.ended])).toEqual([
      ['model scripted/spans', '-', 'ok'],
      ['tool lookup', '-', 'ok'],
      ['model scripted/spans', '-', 'ok'],
      ['tool note', '-', 'ok'],
      ['model scripted/spans', '-', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });

  it('[T-39] two tool calls of one reply: a span each, side by side, the model request before and after', async () => {
    const id = await send('Spans/par/chat', 'parallel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 2 tool results' });
    const { shown, nested, late } = await spansOf(id);
    expect(nested).toEqual([]);
    expect(shown[0]!.name).toBe('model scripted/spans');
    expect(
      shown
        .slice(1, 3)
        .map((s) => s.name)
        .toSorted(),
    ).toEqual(['tool lookup', 'tool note']);
    expect(shown.slice(3).map((s) => s.name)).toEqual(['model scripted/spans']);
    expect(shown.every((s) => s.parent === '-' && s.ended === 'ok')).toBe(true);
    expect(late).toEqual([]);
  });

  it("[T-39] a tool that throws: its span ends failed; a model request that fails: its span ends with the provider's error", async () => {
    const broken = await send('Spans/broken/chat', 'broken');
    expect(await attach(broken)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect((await spansOf(broken)).shown.map((s) => [s.name, s.ended, s.failure])).toEqual([
      ['model scripted/spans', 'ok', undefined],
      ['tool broken', 'failed', 'Tool broken threw'],
      ['model scripted/spans', 'ok', undefined],
    ]);
    const failed = await send('Spans/fail/chat', 'fail');
    expect((await attach(failed)).status).toBe(500);
    const { shown } = await spansOf(failed);
    expect(shown.map((s) => [s.name, s.ended])).toEqual([['model scripted/spans', 'failed']]);
    expect(shown[0]!.failure).toContain(FAILS);
  });

  it('[T-39] a turn that suspends in a tool: the tool span is left open, with no end in the record; the next attempt opens it again, then the model request', async () => {
    const id = await send('Spans/wait/chat', 'wait');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await until('the awakeable of SpanHeld/wait', () => held.has('SpanHeld/wait'));
    await resolveAwakeable(held.get('SpanHeld/wait')!, 'answered');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    const { shown, nested, late } = await spansOf(id);
    expect(shown.map((s) => [s.attempt, s.name, s.ended])).toEqual([
      [1, 'model scripted/spans', 'ok'],
      [1, 'tool wait', 'open'],
      [2, 'tool wait', 'ok'],
      [2, 'model scripted/spans', 'ok'],
    ]);
    expect(nested).toEqual([]);
    expect(late).toEqual([]);
  });

  it('[T-49][T-7] a view reads the conversation at once while a turn waits in its model request, then in its tool, and after it', async () => {
    expect(await ingress('Spans/flight/history')).toMatchObject({ status: 200, body: [] });
    const id = await send('Spans/flight/chat', 'gated flight');
    await until('the model request', () => isWaiting('pi-model/flight'));
    expect(await ingress('Spans/flight/history')).toMatchObject({
      status: 200,
      body: [{ role: 'user', text: 'gated flight' }],
    });
    open('pi-model/flight');
    await until('the tool', () => isWaiting('pi-tool/flight'));
    expect(await ingress('Spans/flight/history')).toMatchObject({
      status: 200,
      body: [
        { role: 'user', text: 'gated flight' },
        { role: 'tool call', text: 'gated' },
      ],
    });
    open('pi-tool/flight');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'answered after 1 tool results' });
    expect(await outcomes(id)).toEqual(['returned']);
    const done = [
      { role: 'user', text: 'gated flight' },
      { role: 'tool call', text: 'gated' },
      { role: 'assistant', text: 'answered after 1 tool results' },
    ];
    expect(await ingress('Spans/flight/history')).toMatchObject({ status: 200, body: done });
    expect(await ingress('Spans/flight/transcript')).toMatchObject({ status: 200, body: done });
  });

  it('[T-6][S-47] a key at pi schema version 1: the view migrates in its session, stores nothing, and the handler beside it finds version 1; the next handler migrates', async () => {
    expect(await attach(await send('Spans/old/chat', 'sequence'))).toMatchObject({ status: 200 });
    const current = (await ingress('Spans/old/transcript')).body;
    expect(await ingress('Spans/old/downgrade')).toMatchObject({ status: 200 });
    // The database is in the actor's system-scoped state, which the admin API's `state` table does not list: what is
    // stored is read back through a handler and a view instead. A view's write of state fails the view (the addon
    // refuses it: "a view writes no state"), so a view that answers wrote none.
    expect(await ingress('Spans/old/historyAndSchema')).toMatchObject({
      status: 200,
      body: { transcript: current, schema: { version: 3, sleeping: true } },
    });
    // In the same process, a handler and another view find the key as stored: the tables of version 1.
    expect(await ingress('Spans/old/schema')).toMatchObject({ status: 200, body: { version: 1, sleeping: false } });
    expect(await ingress('Spans/old/schemaInView')).toMatchObject({
      status: 200,
      body: { version: 1, sleeping: false },
    });
    expect(await ingress('Spans/old/history')).toMatchObject({ status: 200, body: current });
    expect(await ingress('Spans/old/schema')).toMatchObject({ status: 200, body: { version: 1, sleeping: false } });
    expect(await ingress('Spans/old/transcript')).toMatchObject({ status: 200, body: current });
    expect(await ingress('Spans/old/schemaInView')).toMatchObject({
      status: 200,
      body: { version: 3, sleeping: true },
    });
  });

  it('[T-6] a key at a pi schema version newer than supported: the view fails with a retryable error, retried until killed', async () => {
    expect(await attach(await send('Spans/future/chat', 'sequence'))).toMatchObject({ status: 200 });
    expect(await ingress('Spans/future/future')).toMatchObject({ status: 200 });
    const id = await send('Spans/future/history');
    await until('two attempts of the view', async () => (await outcomes(id)).length >= 2);
    const ended = (await events(id)).filter((e) => e.ty === 'AttemptEnded');
    expect(JSON.stringify(ended)).toContain('SQLite schema version 99 is newer than supported version 3');
    await admin(id, 'kill');
    expect((await attach(id)).status).not.toBe(200);
  });
});
