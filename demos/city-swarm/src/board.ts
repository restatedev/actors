/**
 * The task board: one actor key per run, the only writer of the run's task graph, served by a process of its own
 * (`board-main.ts`).
 *
 * A task waits until the tasks it depends on are done. The graph is rows: `deps` holds one row per dependency, found by
 * either end, and each task counts the dependencies it still waits on (`waiting`). Finishing a task counts down the
 * tasks that wait on it, found through the index on `deps (dep)`, and starts those that wait on nothing more. A call
 * reads and writes the few rows it changes, whether the run has ten tasks or five thousand.
 *
 * The board starts an agent with `tx.send` in the transaction that made its task ready: the send is made only if the
 * transaction commits, so a crash never starts an agent twice and never loses one. Agents send the board their results
 * and wait for nothing; the board never waits on an agent.
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { options } from './options.ts';
import { DISTRICTS, GOAL, ROLES, type Task } from './spec.ts';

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
  /** The dependencies as posted, as JSON: the first is the work a review checks. The graph is the `deps` table. */
  deps: string;
  agent: string;
  brief: string | null;
  status: 'waiting' | 'running' | 'person' | 'done' | 'failed';
  rounds: number;
  seq: number;
  /** How many of its dependencies are not done yet: a waiting task starts when it reaches 0. */
  waiting: number;
}

type Tx = restate.Transaction;

const short = (agent: string) => agent.slice(agent.indexOf(':') + 1);

async function event(tx: Tx, text: string) {
  await tx.execute('INSERT INTO events (at, text) VALUES (?, ?)', [Date.now(), text]);
}

/**
 * Adds the tasks not posted before, each waiting on its dependencies that are not done yet, and makes each earlier task
 * that a new one `blocks` wait for it too. Answers the tasks added that wait on nothing.
 */
async function add(tx: Tx, run: string, tasks: Task[]): Promise<string[]> {
  let seq = (await tx.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM tasks'))?.n ?? 0;
  // The status of each task this call looked at: hundreds of districts depend on the same few reviews.
  const statuses = new Map<string, string | undefined>();
  const status = async (id: string) => {
    if (!statuses.has(id))
      statuses.set(id, (await tx.get<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]))?.status);
    return statuses.get(id);
  };
  const free: string[] = [];
  // The dependencies that `blocks` adds, counted by the waiting task they are for, written once at the end.
  const more = new Map<string, number>();
  for (const t of tasks) {
    if ((await status(t.id)) !== undefined) continue;
    let waiting = 0;
    for (const dep of new Set(t.deps)) {
      await tx.execute('INSERT INTO deps (task, dep) VALUES (?, ?)', [t.id, dep]);
      if ((await status(dep)) !== 'done') waiting++;
    }
    await tx.execute(
      `INSERT INTO tasks (id, role, title, deps, agent, brief, status, seq, waiting)
         VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      [t.id, t.role, t.title, JSON.stringify(t.deps), `${run}:${t.agent ?? t.id}`, t.brief ?? null, ++seq, waiting],
    );
    statuses.set(t.id, 'waiting');
    if (waiting === 0) free.push(t.id);
    for (const id of t.blocks ?? []) {
      if ((await status(id)) !== 'waiting') continue;
      // Listed already: posted earlier with this task among its dependencies, and counting it.
      if ((await tx.get('SELECT 1 FROM deps WHERE task = ? AND dep = ?', [id, t.id])) !== undefined) continue;
      await tx.execute('INSERT INTO deps (task, dep) VALUES (?, ?)', [id, t.id]);
      more.set(id, (more.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of more) await tx.execute('UPDATE tasks SET waiting = waiting + ? WHERE id = ?', [n, id]);
  return free;
}

/** Task `id` is done: each task that waits on it waits on one fewer. Answers those that now wait on nothing. */
async function release(tx: Tx, id: string): Promise<string[]> {
  await tx.execute(
    `UPDATE tasks SET waiting = waiting - 1 WHERE status = 'waiting' AND id IN (SELECT task FROM deps WHERE dep = ?)`,
    [id],
  );
  const ready = await tx.query<{ task: string }>(
    `SELECT d.task FROM deps AS d JOIN tasks AS t ON t.id = d.task
       WHERE d.dep = ? AND t.status = 'waiting' AND t.waiting = 0`,
    [id],
  );
  return ready.map((r) => r.task);
}

/** Starts each task of `ids` that waits on nothing, in the order posted: a send to its agent that commits with it. */
async function startReady(tx: Tx, run: string, ids: string[]) {
  const ready: Row[] = [];
  for (const id of new Set(ids)) {
    const t = await tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [id]);
    if (t?.status === 'waiting' && t.waiting === 0) ready.push(t);
  }
  for (const t of ready.sort((a, b) => a.seq - b.seq)) {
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

/** The task, if it is running and `agent` runs it: a message sent again after it settled finds nothing to do. */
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
    // The graph as rows, so that a call reads only the tasks it changes: each task's dependencies, found by the task
    // (the primary key) or by the dependency (to count down what waits on a task just done), and how many of them
    // are not done yet.
    'CREATE TABLE deps (task TEXT NOT NULL, dep TEXT NOT NULL, PRIMARY KEY (task, dep))',
    'CREATE INDEX deps_by_dep ON deps (dep)',
    'ALTER TABLE tasks ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0',
    // The next task's place (max(seq)) and the view's order, without a sort.
    'CREATE INDEX tasks_by_seq ON tasks (seq)',
    // Nothing looks tasks up by status any more, and every change of status would write the index.
    'DROP INDEX tasks_by_status',
    // Runs from before the deps table: their graph, from the dependencies each task lists.
    async (tx) => {
      const tasks = await tx.query<{ id: string; deps: string; status: string }>('SELECT id, deps, status FROM tasks');
      const done = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id));
      for (const t of tasks) {
        const deps = [...new Set(JSON.parse(t.deps) as string[])];
        for (const dep of deps) await tx.execute('INSERT INTO deps (task, dep) VALUES (?, ?)', [t.id, dep]);
        const waiting = deps.filter((d) => !done.has(d)).length;
        if (waiting > 0) await tx.execute('UPDATE tasks SET waiting = ? WHERE id = ?', [waiting, t.id]);
      }
    },
  ],
  handlers: {
    /** A new run: one task, the plan, for a planner, with how many districts to settle. */
    start: {
      input: restate.serde.schema(z.object({ districts: z.number().int().min(1).max(2000).default(DISTRICTS) })),
      handler: async (ctx, { districts }) =>
        ctx.db.transaction(async (tx) => {
          const brief = `${GOAL}\nDistricts: ${districts}`;
          const plan: Task = { id: 'plan', role: 'planner', title: 'Plan the game', deps: [], brief };
          await startReady(tx, ctx.key, await add(tx, ctx.key, [plan]));
        }),
    },

    /** Tasks posted by the agent of a running task (the planner's graph, the surveyor's districts), and its end. */
    plan: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), tasks: z.array(TaskInput) })),
      handler: async (ctx, { id, agent, tasks }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return;
          const free = await add(tx, ctx.key, tasks);
          await finish(tx, t, 'done', `${tasks.length} tasks`);
          await event(tx, `🧭 ${t.title}: ${tasks.length} tasks posted`);
          await startReady(tx, ctx.key, [...free, ...(await release(tx, id))]);
        }),
    },

    /** A task done. */
    complete: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), summary: z.string() })),
      handler: async (ctx, { id, agent, summary }) =>
        ctx.db.transaction(async (tx) => {
          const t = await running(tx, id, agent);
          if (t === undefined) return;
          await finish(tx, t, 'done', summary);
          await event(tx, `✅ ${t.title}`);
          await startReady(tx, ctx.key, await release(tx, id));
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
          if (t === undefined) return;
          if (approve) {
            await finish(tx, t, 'done', notes);
            await event(tx, `✅ ${t.title}: approved`);
            await startReady(tx, ctx.key, await release(tx, id));
            return;
          }
          const work = (await tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [(JSON.parse(t.deps) as string[])[0]!]))!;
          const rounds = t.rounds + 1;
          const fix = `fix:${work.id.slice(work.id.indexOf(':') + 1)}#${rounds}`;
          const free = await add(tx, ctx.key, [
            {
              id: fix,
              role: work.role,
              title: work.title.replace(/^Build /, 'Fix '),
              deps: [],
              agent: short(work.agent),
              brief: notes,
            },
          ]);
          // The review waits again, on the fix alone: its other dependencies are done.
          await tx.execute('INSERT INTO deps (task, dep) VALUES (?, ?)', [id, fix]);
          await tx.execute(`UPDATE tasks SET status = 'waiting', waiting = 1, rounds = ?, result = ? WHERE id = ?`, [
            rounds,
            notes,
            id,
          ]);
          await event(tx, `🔁 ${t.title}: changes requested. ${notes}`);
          await startReady(tx, ctx.key, free);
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
          if (approve) await startReady(tx, ctx.key, await release(tx, id));
          return approve ? 'approved' : 'rejected';
        }),
    },

    /** Sent by an agent whose turn ended without finishing its task: the task failed, rather than wait forever. */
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
      // Without dependencies, with the result only of the integration, and with the agent (without the run) only of
      // the tasks sent to another task's agent (a fix, the deploy): a run can have thousands of tasks.
      tasks: await ctx.db.query(
        `SELECT id, role, title, status, rounds, CASE id WHEN 'integrate' THEN result END AS result,
             nullif(substr(agent, instr(agent, ':') + 1), id) AS agent
           FROM tasks ORDER BY seq`,
      ),
      events: (
        await ctx.db.query<{ at: number; text: string }>('SELECT at, text FROM events ORDER BY rowid DESC LIMIT 60')
      ).reverse(),
    }),
  },
});
