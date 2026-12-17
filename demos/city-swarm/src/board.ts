/**
 * The task board: one actor key per run, the only writer of the run's task graph. It has a process of its own
 * (`board-main.ts`), so it keeps the graph while the agents' process is killed.
 *
 * A task waits until the tasks it depends on are done. The graph is rows: `deps` holds one row per dependency, and
 * each task counts the dependencies it still waits on (`waiting`). Finishing a task counts down the tasks that wait on
 * it, found through the index on `deps (dep)`, and starts those that reach zero. A message reads and writes only the
 * rows it changes, whether the run has ten tasks or five thousand.
 *
 * The board starts an agent with `tx.send`, in the transaction that made its task ready: the send is made only if the
 * transaction commits, so a crash never starts an agent twice and never loses one. Agents send the board their
 * results and wait for nothing; the board never waits on an agent.
 *
 * Every row a change writes carries the change's version (`version`, indexed): the dashboard asks for the rows changed
 * since the version it has (the view `changes`), a handful a poll rather than the whole graph.
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';
import { options } from './options.ts';
import { DISTRICTS, GOAL, REVIEWERS, ROLES, type Task } from './spec.ts';

/** What an agent receives with a task: `run` on the actor of its role, at the key `<run>:<agent>`. */
export interface TaskMessage {
  run: string;
  id: string;
  title: string;
  brief: string | null;
  /** How many times the work was sent back before this start: a review starts again after each fix. */
  round: number;
}

interface Row {
  id: string;
  role: Task['role'];
  title: string;
  agent: string;
  brief: string | null;
  checks: string | null;
  status: 'waiting' | 'running' | 'person' | 'done' | 'failed';
  waiting: number;
  rounds: number;
}

const TaskInput = z.object({
  id: z.string(),
  role: z.enum(ROLES),
  title: z.string(),
  deps: z.array(z.string()),
  agent: z.string().optional(),
  brief: z.string().optional(),
  blocks: z.array(z.string()).optional(),
});

/** One change to the board: a transaction whose rows all carry the board's next version. */
class Change {
  private readonly tx: restate.Transaction;
  private readonly run: string;
  private readonly version: number;

  private constructor(tx: restate.Transaction, run: string, version: number) {
    [this.tx, this.run, this.version] = [tx, run, version];
  }

  static async open(tx: restate.Transaction, run: string) {
    // max() reads the last entry of the index on version.
    const { v } = (await tx.get<{ v: number }>('SELECT coalesce(max(version), 0) + 1 AS v FROM tasks'))!;
    return new Change(tx, run, v);
  }

  task(id: string) {
    return this.tx.get<Row>('SELECT * FROM tasks WHERE id = ?', [id]);
  }

  /** The task, if it is running and the agent `key` runs it: a message delivered again finds nothing to do. */
  async running(id: string, key: string) {
    const t = await this.task(id);
    return t?.status === 'running' && `${this.run}:${t.agent}` === key ? t : undefined;
  }

  /**
   * Adds the tasks not posted before, each counting its dependencies that are not done yet, and makes each earlier
   * task that a new one `blocks` wait for it too. Answers the ids added.
   */
  async add(tasks: Task[]) {
    const added: string[] = [];
    for (const t of tasks) {
      if ((await this.task(t.id)) !== undefined) continue;
      // A task posted earlier with this one in its `blocks` has listed its row already.
      for (const dep of t.deps)
        await this.tx.execute('INSERT OR IGNORE INTO deps (task, dep) VALUES (?, ?)', [t.id, dep]);
      // A dependency not posted yet counts as not done.
      await this.tx.execute(
        `INSERT INTO tasks (id, role, title, agent, brief, checks, status, waiting, version)
           SELECT ?, ?, ?, ?, ?, ?, 'waiting', count(*), ?
             FROM deps AS d LEFT JOIN tasks AS t ON t.id = d.dep WHERE d.task = ? AND t.status IS NOT 'done'`,
        [
          t.id,
          t.role,
          t.title,
          t.agent ?? t.id,
          t.brief ?? null,
          REVIEWERS.includes(t.role) ? t.deps[0]! : null,
          this.version,
          t.id,
        ],
      );
      for (const earlier of t.blocks ?? []) {
        await this.tx.execute(
          `UPDATE tasks SET waiting = waiting + 1, version = ? WHERE id = ? AND status = 'waiting'
             AND NOT EXISTS (SELECT 1 FROM deps WHERE task = ? AND dep = ?)`,
          [this.version, earlier, earlier, t.id],
        );
        await this.tx.execute('INSERT OR IGNORE INTO deps (task, dep) VALUES (?, ?)', [earlier, t.id]);
      }
      added.push(t.id);
    }
    return added;
  }

  async finish(t: Row, status: 'done' | 'failed', result: string) {
    await this.tx.execute('UPDATE tasks SET status = ?, result = ?, version = ? WHERE id = ?', [
      status,
      result,
      this.version,
      t.id,
    ]);
  }

  /** Task `id` is done: each task that waits on it waits on one fewer. Answers those that wait on nothing more. */
  async release(id: string) {
    await this.tx.execute(
      `UPDATE tasks SET waiting = waiting - 1, version = ?
         WHERE status = 'waiting' AND id IN (SELECT task FROM deps WHERE dep = ?)`,
      [this.version, id],
    );
    const ready = await this.tx.query<{ id: string }>(
      `SELECT t.id FROM deps AS d JOIN tasks AS t ON t.id = d.task
         WHERE d.dep = ? AND t.status = 'waiting' AND t.waiting = 0 ORDER BY t.rowid`,
      [id],
    );
    return ready.map((r) => r.id);
  }

  /** Starts each task of `ids` that waits on nothing: a send to its agent, made only if this change commits. */
  async start(ids: string[]) {
    for (const id of ids) {
      const t = await this.task(id);
      if (t?.status !== 'waiting' || t.waiting > 0) continue;
      const status = t.role === 'person' ? 'person' : 'running';
      await this.tx.execute('UPDATE tasks SET status = ?, version = ? WHERE id = ?', [status, this.version, id]);
      if (t.role === 'person') {
        await this.event(`🙋 ${t.title}: waiting for a person`);
        continue;
      }
      const input: TaskMessage = { run: this.run, id, title: t.title, brief: t.brief, round: t.rounds };
      this.tx.send({ service: t.role, key: `${this.run}:${t.agent}`, handler: 'run', input });
      await this.event(`▶ ${t.title} → ${t.role} ${t.agent}`);
    }
  }

  /**
   * Sends the work that review `t` checks back to the agent that did it, as a fix task, and makes the review wait for
   * the fix: the fix of `build:mill` is `fix:mill#1`, for the mill's coder.
   */
  async sendBack(t: Row, notes: string) {
    const work = (await this.task(t.checks!))!;
    const rounds = t.rounds + 1;
    const fix = `fix:${work.id.slice(work.id.indexOf(':') + 1)}#${rounds}`;
    const title = work.title.replace(/^Build /, 'Fix ');
    await this.add([{ id: fix, role: work.role, title, deps: [], agent: work.agent, brief: notes }]);
    await this.tx.execute('INSERT OR IGNORE INTO deps (task, dep) VALUES (?, ?)', [t.id, fix]);
    await this.tx.execute(
      `UPDATE tasks SET status = 'waiting', waiting = 1, rounds = ?, result = ?, version = ? WHERE id = ?`,
      [rounds, notes, this.version, t.id],
    );
    await this.event(`🔁 ${t.title}: changes requested. ${notes}`);
    await this.start([fix]);
  }

  async event(text: string) {
    await this.tx.execute('INSERT INTO events (at, text) VALUES (?, ?)', [Date.now(), text]);
  }
}

/** Runs `f` as one change to the board of the run `ctx.key`. */
const change = <T>(ctx: restate.ActorContext, f: (c: Change) => Promise<T>) =>
  ctx.db.transaction(async (tx) => f(await Change.open(tx, ctx.key)));

export const board = restate.actor({
  name: 'board',
  options,
  schema: [
    `CREATE TABLE tasks (
       id TEXT PRIMARY KEY,
       role TEXT NOT NULL,
       title TEXT NOT NULL,
       agent TEXT NOT NULL,      -- the key of the agent that runs it, under the run: its own id, or an earlier task's
       brief TEXT,
       checks TEXT,              -- a review's: the task whose work it checks, its first dependency
       status TEXT NOT NULL,     -- waiting, running, person, done or failed
       waiting INTEGER NOT NULL, -- how many of its dependencies are not done yet
       rounds INTEGER NOT NULL DEFAULT 0, -- how many times the work it checks was sent back
       result TEXT,
       version INTEGER NOT NULL  -- the change that wrote it last
     )`,
    'CREATE INDEX tasks_by_version ON tasks (version)',
    'CREATE TABLE deps (task TEXT NOT NULL, dep TEXT NOT NULL, PRIMARY KEY (task, dep))',
    'CREATE INDEX deps_by_dep ON deps (dep)',
    'CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)',
  ],
  handlers: {
    /** A new run: one task, the plan, for a planner, with how many districts to settle. */
    start: {
      input: restate.serde.schema(z.object({ districts: z.number().int().min(1).max(2000).default(DISTRICTS) })),
      handler: async (ctx, { districts }) =>
        change(ctx, async (c) => {
          const brief = `${GOAL}\nDistricts: ${districts}`;
          await c.start(await c.add([{ id: 'plan', role: 'planner', title: 'Plan the game', deps: [], brief }]));
        }),
    },

    /** Tasks posted by the agent of a running task (the planner's graph, the surveyor's districts), and its end. */
    plan: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), tasks: z.array(TaskInput) })),
      handler: async (ctx, { id, agent, tasks }) =>
        change(ctx, async (c) => {
          const t = await c.running(id, agent);
          if (t === undefined) return;
          const added = await c.add(tasks);
          await c.finish(t, 'done', `${tasks.length} tasks`);
          await c.event(`🧭 ${t.title}: ${tasks.length} tasks posted`);
          await c.start([...added, ...(await c.release(id))]);
        }),
    },

    /** A task done. */
    complete: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), summary: z.string() })),
      handler: async (ctx, { id, agent, summary }) =>
        change(ctx, async (c) => {
          const t = await c.running(id, agent);
          if (t === undefined) return;
          await c.finish(t, 'done', summary);
          await c.event(`✅ ${t.title}`);
          await c.start(await c.release(id));
        }),
    },

    /**
     * A reviewer's or an inspector's verdict on the work its review checks (`build:mill`, `district:d17`). Approved,
     * the review is done and what waits for it can start; not approved, the work goes back to the agent that did it.
     */
    review: {
      input: restate.serde.schema(
        z.object({ id: z.string(), agent: z.string(), approve: z.boolean(), notes: z.string() }),
      ),
      handler: async (ctx, { id, agent, approve, notes }) =>
        change(ctx, async (c) => {
          const t = await c.running(id, agent);
          if (t === undefined) return;
          if (!approve) return c.sendBack(t, notes);
          await c.finish(t, 'done', notes);
          await c.event(`✅ ${t.title}: approved`);
          await c.start(await c.release(id));
        }),
    },

    /** A person's decision on a task waiting for one. */
    decide: {
      input: restate.serde.schema(z.object({ id: z.string(), approve: z.boolean() })),
      handler: async (ctx, { id, approve }) =>
        change(ctx, async (c) => {
          const t = await c.task(id);
          if (t?.status !== 'person') return 'nothing to decide';
          await c.finish(t, approve ? 'done' : 'failed', approve ? 'approved' : 'rejected');
          await c.event(approve ? `👍 ${t.title}: approved` : `👎 ${t.title}: rejected`);
          if (approve) await c.start(await c.release(id));
          return approve ? 'approved' : 'rejected';
        }),
    },

    /** Sent by an agent whose turn ended without finishing its task: the task failed, rather than wait forever. */
    settle: {
      input: restate.serde.schema(z.object({ id: z.string(), agent: z.string(), answer: z.string() })),
      handler: async (ctx, { id, agent, answer }) =>
        change(ctx, async (c) => {
          const t = await c.running(id, agent);
          if (t === undefined) return;
          await c.finish(t, 'failed', answer);
          await c.event(`⚠️ ${t.title}: the agent stopped without finishing it`);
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
    /**
     * What changed after version `since`, and the latest events after event `event`: the dashboard's one read. Both
     * are ranges of an index, so a poll reads the few rows changed since the last, not the whole graph.
     */
    changes: {
      input: restate.serde.schema(z.object({ since: z.number().int().default(0), event: z.number().int().default(0) })),
      handler: async (ctx, { since, event }) => ({
        version: (await ctx.db.get<{ v: number }>('SELECT coalesce(max(version), 0) AS v FROM tasks'))!.v,
        tasks: await ctx.db.query(
          'SELECT id, role, agent, status, rounds, result FROM tasks WHERE version > ? ORDER BY version',
          [since],
        ),
        events: (
          await ctx.db.query('SELECT id, at, text FROM events WHERE id > ? ORDER BY id DESC LIMIT 60', [event])
        ).reverse(),
      }),
    },
  },
});
