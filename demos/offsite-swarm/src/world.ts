/**
 * The world the agents act on, as actors: each key has one writer at a time, so forty agents can race for the last
 * kayak place and exactly twelve get one, without a lock in the code.
 *
 * - `inventory`: one key per item of an offsite (`lisbon-1:kayak`), with its places.
 * - `budget`: one key per offsite, the ledger of what was spent.
 * - `approvals`: one workflow per request a manager decides.
 * - `board`: one key per offsite, where the agents post what they do, for the dashboard.
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { item, OFFSITE, splitKey } from './roster.ts';

/** Retry soon after the process comes back: the demo kills it on purpose. */
export const options = { retryPolicy: { initialInterval: 200, maxInterval: 2_000 } };

const Hold = z.object({ who: z.string() });

export const inventory = restate.actor({
  name: 'inventory',
  options,
  schema: ['CREATE TABLE holds (who TEXT PRIMARY KEY, at INTEGER NOT NULL)'],
  handlers: {
    // One place per person: a retried reservation finds its own row and takes no second place.
    reserve: {
      input: restate.serde.schema(Hold),
      handler: async (ctx, { who }) => {
        const { name, capacity, price } = item(splitKey(ctx.key)[1]);
        return ctx.db.transaction(async (tx) => {
          const mine = await tx.get('SELECT 1 FROM holds WHERE who = ?', [who]);
          const taken = (await tx.get<{ n: number }>('SELECT count(*) AS n FROM holds'))?.n ?? 0;
          if (mine !== undefined) return { ok: true, name, price, taken, capacity };
          if (taken >= capacity) return { ok: false, name, price, taken, capacity };
          await tx.execute('INSERT INTO holds (who, at) VALUES (?, ?)', [who, Date.now()]);
          return { ok: true, name, price, taken: taken + 1, capacity };
        });
      },
    },
  },
  views: {
    status: async (ctx) => {
      const { name, kind, capacity } = item(splitKey(ctx.key)[1]);
      const holds = await ctx.db.query<{ who: string }>('SELECT who FROM holds ORDER BY at');
      return { name, kind, capacity, who: holds.map((h) => splitKey(h.who)[1]) };
    },
  },
});

const Charge = z.object({ id: z.string(), who: z.string(), what: z.string(), amount: z.number().int().positive() });

export const budget = restate.actor({
  name: 'budget',
  options,
  schema: [
    'CREATE TABLE charges (id TEXT PRIMARY KEY, who TEXT NOT NULL, what TEXT NOT NULL, amount INTEGER NOT NULL)',
  ],
  handlers: {
    // Under the caller's id: a charge made again is the same charge.
    charge: {
      input: restate.serde.schema(Charge),
      handler: async (ctx, { id, who, what, amount }) => {
        await ctx.db.execute('INSERT OR IGNORE INTO charges (id, who, what, amount) VALUES (?, ?, ?, ?)', [
          id,
          who,
          what,
          amount,
        ]);
        return spent(ctx.db);
      },
    },
  },
  views: {
    status: async (ctx) => ({
      budget: OFFSITE.budget,
      spent: await spent(ctx.db),
      charges: (await ctx.db.get<{ n: number }>('SELECT count(*) AS n FROM charges'))?.n ?? 0,
    }),
  },
});

const spent = async (db: restate.DatabaseReader) =>
  (await db.get<{ total: number }>('SELECT coalesce(sum(amount), 0) AS total FROM charges'))?.total ?? 0;

/**
 * A manager's decision, one workflow key per request. An agent's tool awaits `decision`, and its invocation suspends
 * until someone calls `decide`. `run` is never invoked (docs/agents/tools.md, "Waiting for a person").
 */
export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    run: async () => {},
    decision: async (ctx: restate.WorkflowSharedContext, _request: { who: string; what: string; price: number }) =>
      ctx.promise<string>('decision'),
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});

export type Status = 'planning' | 'booking' | 'waiting' | 'done' | 'failed';

const Update = z.object({
  who: z.string(),
  at: z.number(),
  status: z.enum(['planning', 'booking', 'waiting', 'done', 'failed']).optional(),
  detail: z.string().optional(),
  event: z.string().optional(),
  booking: z.object({ kind: z.string(), item: z.string() }).optional(),
  approval: z.object({ key: z.string(), what: z.string() }).optional(),
  decided: z.object({ key: z.string(), decision: z.string() }).optional(),
});
export type Update = z.infer<typeof Update>;

/** The offsite's board: the dashboard reads it with one view, beside the agents that write to it. */
export const board = restate.actor({
  name: 'board',
  options,
  schema: [
    'CREATE TABLE agents (who TEXT PRIMARY KEY, status TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL)',
    'CREATE TABLE events (at INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL)',
    'CREATE TABLE bookings (who TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY (who, kind))',
    'CREATE TABLE approvals (key TEXT PRIMARY KEY, who TEXT NOT NULL, what TEXT NOT NULL, decision TEXT)',
  ],
  handlers: {
    post: {
      input: restate.serde.schema(Update),
      handler: async (ctx, u) => {
        await ctx.db.transaction(async (tx) => {
          if (u.status !== undefined) {
            // Posts can arrive out of order: keep the latest.
            const row = await tx.get<{ at: number }>('SELECT at FROM agents WHERE who = ?', [u.who]);
            if (row === undefined) {
              await tx.execute('INSERT INTO agents (who, status, detail, at) VALUES (?, ?, ?, ?)', [
                u.who,
                u.status,
                u.detail ?? null,
                u.at,
              ]);
            } else if (row.at <= u.at) {
              await tx.execute('UPDATE agents SET status = ?, detail = ?, at = ? WHERE who = ?', [
                u.status,
                u.detail ?? null,
                u.at,
                u.who,
              ]);
            }
          }
          if (u.event !== undefined) {
            await tx.execute('INSERT INTO events (at, who, text) VALUES (?, ?, ?)', [u.at, u.who, u.event]);
          }
          if (u.booking !== undefined) {
            await tx.execute('INSERT OR REPLACE INTO bookings (who, kind, item) VALUES (?, ?, ?)', [
              u.who,
              u.booking.kind,
              u.booking.item,
            ]);
          }
          if (u.approval !== undefined) {
            await tx.execute('INSERT OR IGNORE INTO approvals (key, who, what) VALUES (?, ?, ?)', [
              u.approval.key,
              u.who,
              u.approval.what,
            ]);
          }
          if (u.decided !== undefined) {
            await tx.execute('UPDATE approvals SET decision = ? WHERE key = ?', [u.decided.decision, u.decided.key]);
          }
        });
      },
    },
  },
  views: {
    state: async (ctx) => ({
      agents: await ctx.db.query('SELECT who, status, detail FROM agents'),
      bookings: await ctx.db.query('SELECT who, kind, item FROM bookings'),
      approvals: await ctx.db.query('SELECT key, who, what, decision FROM approvals ORDER BY rowid'),
      events: (
        await ctx.db.query<{ at: number; who: string; text: string }>(
          'SELECT at, who, text FROM events ORDER BY at DESC LIMIT 40',
        )
      ).reverse(),
    }),
  },
});

/** Posts an update to the offsite's board: a send, made at once, that Restate drops if a retry makes it again. */
export function post(ctx: restate.ActorContext, offsite: string, id: string, update: Omit<Update, 'at'>) {
  ctx.send(board, offsite, { idempotencyKey: id }).post({ ...update, at: Date.now() });
}
