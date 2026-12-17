/**
 * The task board: one actor key per run, the only writer of the run's task graph.
 *
 * A task waits until the tasks it depends on are done. In the transaction that finishes a task, the board finds the
 * tasks that just became ready and starts an agent for each with `tx.send`: the send is made only if the transaction
 * commits, so a crash never starts an agent twice and never loses one. Agents call the board to finish their tasks;
 * the board never waits on an agent, so nothing waits in a circle.
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { DISTRICTS, GOAL, ROLES, type Task } from './spec.ts';

export const options = { retryPolicy: { initialInterval: 200, maxInterval: 2_000 } };

const TaskInput = z.object({
  id: z.string(),
  role: z.enum(ROLES),
  title: z.string(),
  deps: z.array(z.string()),
  agent: z.string().optional(),
  brief: z.string().optional(),
  blocks: z.array(z.string()).optional(),
});

/** What an agent receives with a task: `handler: 'run'` on the actor of its role, at its key. */
export interface TaskMessage {
  run: string;
  id: string;
  title: string;
  brief: string | null;
  /** How many times the task was sent back before this start: a review starts again after each fix. */
  round: number;
}

interface Row {
  id: string;
  role: Task['role'];
  title: string;
  deps: string;
  agent: string;
  brief: string | null;
  status: 'waiting' | 'running' | 'person' | 'done' | 'failed';
  rounds: number;
  seq: number;
}

type Tx = restate.Transaction;

const short = (agent: string) => agent.slice(agent.indexOf(':') + 1);

async function event(tx: Tx, text: string) {
  await tx.execute('INSERT INTO events (at, text) VALUES (?, ?)', [Date.now(), text]);
}

async function add(tx: Tx, run: string, tasks: Task[]) {
  let seq = (await tx.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM tasks'))?.n ?? 0;
  for (const t of tasks) {
    await tx.execute(
      `INSERT OR IGNORE INTO tasks (id, role, title, deps, agent, brief, status, seq) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`,
      [t.id, t.role, t.title, JSON.stringify(t.deps), `${run}:${t.agent ?? t.id}`, t.brief ?? null, ++seq],
    );
    // A task posted earlier that must also wait for this one, while it still waits.
    for (const id of t.blocks ?? []) {
      const blocked = await tx.get<{ deps: string }>(`SELECT deps FROM tasks WHERE id = ? AND status = 'waiting'`, [
        id,
      ]);
      if (blocked === undefined) continue;
      const deps = JSON.parse(blocked.deps) as string[];
      if (!deps.includes(t.id))
        await tx.execute('UPDATE tasks SET deps = ? WHERE id = ?', [JSON.stringify([...deps, t.id]), id]);
    }
  }
}

/**
 * Starts every waiting task whose dependencies are done: a send to its agent that commits with the change. Of all the
 * waiting tasks, or, given `changed` (tasks just done), of those that wait on one of them: with thousands of tasks, a
 * call that finishes one task reads the few that can have become ready, not every task.
 */
async function startReady(tx: Tx, run: string, changed?: string[]) {
  let found: Row[];
  if (changed === undefined) found = await tx.query<Row>(`SELECT * FROM tasks WHERE status = 'waiting'`);
  else {
    const byId = new Map<string, Row>();
    for (const id of changed) {
      const rows = await tx.query<Row>(
        `SELECT * FROM tasks WHERE status = 'waiting' AND (id = ? OR instr(deps, ?) > 0)`,
        [id, JSON.stringify(id)],
      );
      for (const row of rows) byId.set(row.id, row);
    }
    found = [...byId.values()];
  }
  // Which of their dependencies are done, a few hundred at a time.
  const deps = new Map(found.map((t) => [t.id, JSON.parse(t.deps) as string[]]));
  const all = [...new Set([...deps.values()].flat())];
  const done = new Set<string>();
  for (let i = 0; i < all.length; i += 500) {
    const part = all.slice(i, i + 500);
    const marks = part.map(() => '?').join(', ');
    for (const r of await tx.query<{ id: string }>(
      `SELECT id FROM tasks WHERE status = 'done' AND id IN (${marks})`,
      part,
    ))
      done.add(r.id);
  }
  const ready = found.filter((t) => deps.get(t.id)!.every((d) => done.has(d))).sort((a, b) => a.seq - b.seq);
  for (const t of ready) {
    if (t.role === 'person') {
      await tx.execute(`UPDATE tasks SET status = 'person', started = ? WHERE id = ?`, [Date.now(), t.id]);
      await event(tx, `🙋 ${t.title}: waiting for a person`);
      continue;
    }
    await tx.execute(`UPDATE tasks SET status = 'running', started = ? WHERE id = ?`, [Date.now(), t.id]);
    const input: TaskMessage = { run, id: t.id, title: t.title, brief: t.brief, round: t.rounds };
    tx.send({ service: t.role, key: t.agent, handler: 'run', input });
    await event(tx, `▶ ${t.title} → ${t.role} ${short(t.agent)}`);
  }
}

/** The task, if it is running and `agent` runs it: a call made again after it settled finds nothing to do. */
async function running(tx: Tx, id: string, agent: string) {
  const t = await tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [id]);
  return t?.status === 'running' && t.agent === agent ? t : undefined;
}

async function finish(tx: Tx, t: Row, status: 'done' | 'failed', result: string) {
  await tx.execute('UPDATE tasks SET status = ?, result = ?, finished = ? WHERE id = ?', [
    status,
    result,
    Date.now(),
    t.id,
  ]);
}

export const board = restate.actor({
  name: 'board',
  options,
  schema: [
    `CREATE TABLE tasks (id TEXT PRIMARY KEY, role TEXT NOT NULL, title TEXT NOT NULL, deps TEXT NOT NULL,
       agent TEXT NOT NULL, brief TEXT, status TEXT NOT NULL, result TEXT, rounds INTEGER NOT NULL DEFAULT 0,
       seq INTEGER NOT NULL, started INTEGER, finished INTEGER)`,
    'CREATE TABLE events (at INTEGER NOT NULL, text TEXT NOT NULL)',
    'CREATE INDEX tasks_by_status ON tasks (status)',
  ],
  handlers: {
    /** A new run: one task, the plan, for a planner, with how many districts to settle. */
    start: {
      input: restate.serde.schema(z.object({ districts: z.number().int().min(1).max(2000).default(DISTRICTS) })),
      handler: async (ctx, { districts }) =>
        ctx.db.transaction(async (tx) => {
          const brief = `${GOAL}\nDistricts: ${districts}`;
          await add(tx, ctx.key, [{ id: 'plan', role: 'planner', title: 'Plan the game', deps: [], brief }]);
          await startReady(tx, ctx.key);
        }),
    },

    /** Tasks posted by the agent of a running task (the planner's graph, the surveyor's districts), and its end. */
    plan: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), tasks: z.array(TaskInput) })),
      handler: async (ctx, { id, agent, tasks }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return 'already posted';
          await add(tx, ctx.key, tasks);
          await finish(tx, t, 'done', `${tasks.length} tasks`);
          await event(tx, `🧭 ${t.title}: ${tasks.length} tasks posted`);
          await startReady(tx, ctx.key);
          return `posted ${tasks.length} tasks`;
        }),
    },

    /** A task done. */
    complete: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), summary: z.string() })),
      handler: async (ctx, { id, agent, summary }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return 'already settled';
          await finish(tx, t, 'done', summary);
          await event(tx, `✅ ${t.title}`);
          await startReady(tx, ctx.key, [id]);
          return 'done';
        }),
    },

    /**
     * A reviewer's or an inspector's verdict on the task the review depends on first (`build:mill`, `district:d17`).
     * Approved, the review is done and what waits for it can start. Not approved, the agent that did the work gets a
     * fix task, and the review waits for it.
     */
    review: {
      input: restate.serde.schema(
        z.object({ id: z.string(), agent: z.string(), approve: z.boolean(), notes: z.string() }),
      ),
      handler: async (ctx, { id, agent, approve, notes }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return 'already settled';
          let fix: string | undefined;
          if (approve) {
            await finish(tx, t, 'done', notes);
            await event(tx, `✅ ${t.title}: approved`);
          } else {
            const deps = JSON.parse(t.deps) as string[];
            const work = (await tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [deps[0]!]))!;
            const rounds = t.rounds + 1;
            fix = `fix:${work.id.slice(work.id.indexOf(':') + 1)}#${rounds}`;
            await add(tx, ctx.key, [
              {
                id: fix,
                role: work.role,
                title: work.title.replace(/^Build /, 'Fix '),
                deps: [],
                agent: short(work.agent),
                brief: notes,
              },
            ]);
            await tx.execute(`UPDATE tasks SET status = 'waiting', deps = ?, rounds = ?, result = ? WHERE id = ?`, [
              JSON.stringify([...deps, fix]),
              rounds,
              notes,
              id,
            ]);
            await event(tx, `🔁 ${t.title}: changes requested. ${notes}`);
          }
          await startReady(tx, ctx.key, [fix ?? id]);
          return approve ? 'approved' : 'changes requested';
        }),
    },

    /** A person's decision on a task waiting for one. */
    decide: {
      input: restate.serde.schema(z.object({ id: z.string(), approve: z.boolean() })),
      handler: async (ctx, { id, approve }) =>
        ctx.db.transaction(async (tx) => {
          const t = await tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [id]);
          if (t?.status !== 'person') return 'nothing to decide';
          await finish(tx, t, approve ? 'done' : 'failed', approve ? 'approved' : 'rejected');
          await event(tx, approve ? `👍 ${t.title}: approved` : `👎 ${t.title}: rejected`);
          await startReady(tx, ctx.key, [id]);
          return approve ? 'approved' : 'rejected';
        }),
    },

    /** Called by an agent at the end of its turn: a task still running then was never finished, and failed. */
    settle: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), answer: z.string() })),
      handler: async (ctx, { id, agent, answer }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return;
          await finish(tx, t, 'failed', answer);
          await event(tx, `⚠️ ${t.title}: the agent stopped without finishing it`);
        }),
    },

    /** A line for the feed, from an agent. */
    note: {
      input: restate.serde.schema(z.object({ text: z.string() })),
      handler: async (ctx, { text }) => {
        await ctx.db.execute('INSERT INTO events (at, text) VALUES (?, ?)', [Date.now(), text]);
      },
    },
  },
  views: {
    state: async (ctx) => ({
      // Without dependencies, and with the result only of the integration: a run can have thousands of tasks.
      tasks: await ctx.db.query(
        `SELECT id, role, title, status, rounds, CASE id WHEN 'integrate' THEN result END AS result
           FROM tasks ORDER BY seq`,
      ),
      events: (
        await ctx.db.query<{ at: number; text: string }>('SELECT at, text FROM events ORDER BY rowid DESC LIMIT 60')
      ).reverse(),
    }),
  },
});
