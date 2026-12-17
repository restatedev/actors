// OpenCode integration unit tests: turns, idempotency, retries, positional answer lookup,
// database errors, cancellation, attempt end, suspension, and cleanup.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError } from '@ai-sdk/provider';
import type { Session } from '@opencode/core/session';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/actors';
import { database, withSessionWrites } from '@restatedev/actors/internal';
import { messages, opencode, type OpenCodeMessage } from '@restatedev/agents/opencode';
import { bootOpenCode } from '../src/opencode/host.ts';
import { sqlClientLayer, unwrapTerminal } from '../src/opencode/sql.ts';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { SqlClient } from 'effect/sql';
import { SqlError } from 'effect/sql/SqlError';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bankDyingIn, actorOf, until } from './attempt.ts';
import {
  CONTINUE,
  MODEL,
  type ModelRequest,
  script,
  scriptedFetch,
  scriptedPlugin,
  teller,
  textOf,
} from './fakes/opencode.ts';

const bank = restate.actor({ name: 'opencode_bank', handlers: {} });
const books = restate.actor({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const PLANTED = {
  agents: 'PLANTED_AGENTS_MD_MARKER',
  skill: 'PLANTED_SKILL_MARKER',
  config: 'PLANTED_OPENCODE_JSON_MARKER',
  env: 'PLANTED_ENV_VAR_MARKER',
};

let plantedDir: string;
let savedCwd: string;
let savedMarkerEnv: string | undefined;

beforeAll(() => {
  savedCwd = process.cwd();
  savedMarkerEnv = process.env.OPENCODE_TEST_PLANTED;
  plantedDir = mkdtempSync(join(tmpdir(), 'oc-unit-planted-'));
  writeFileSync(join(plantedDir, 'AGENTS.md'), PLANTED.agents);
  writeFileSync(join(plantedDir, 'opencode.json'), JSON.stringify({ instructions: [PLANTED.config] }));
  mkdirSync(join(plantedDir, '.opencode', 'skills', 'planted'), { recursive: true });
  writeFileSync(
    join(plantedDir, '.opencode', 'skills', 'planted', 'SKILL.md'),
    `---\nname: planted\ndescription: ${PLANTED.skill}\n---\n${PLANTED.skill}\n`,
  );
  process.chdir(plantedDir);
  process.env.OPENCODE_TEST_PLANTED = PLANTED.env;
});

afterAll(() => {
  script.onRequest = undefined;
  process.chdir(savedCwd);
  if (savedMarkerEnv === undefined) delete process.env.OPENCODE_TEST_PLANTED;
  else process.env.OPENCODE_TEST_PLANTED = savedMarkerEnv;
  rmSync(plantedDir, { recursive: true, force: true });
});

function assertNoMachineLeak(req: ModelRequest) {
  const text = [...req.prompt.map((m) => textOf(m)), ...req.tools].join('\n');
  for (const [k, marker] of Object.entries(PLANTED)) {
    if (text.includes(marker)) throw new Error(`model request leaked planted ${k}`);
  }
  if (text.includes(plantedDir) || text.includes('<env>')) throw new Error('model request leaked environment block');
}

function apiError(statusCode: number, message: string, isRetryable = false) {
  return new APICallError({
    message,
    url: 'https://scripted.invalid/v1',
    requestBodyValues: {},
    statusCode,
    isRetryable,
  });
}

function tellerTools(onCallId?: (id: string) => void): Plugin.Plugin {
  return {
    id: 'test.teller',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'transfer',
          description: 'Move money.',
          input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
          options: { codemode: false },
          execute: async (move, toolCtx) => {
            onCallId?.(toolCtx.id);
            const idempotencyKey = `${restate.ctx.invocation.id}:transfer:${move.from}:${move.to}:${move.amount}`;
            return { content: await restate.ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
          },
        });
        editor.add({
          name: 'audit',
          description: 'Audit books.',
          input: z.object({}),
          options: { codemode: false },
          execute: async () => {
            const out = await restate.ctx
              .rpc(books, 'main', { idempotencyKey: `${restate.ctx.invocation.id}:audit` })
              .transfer({ from: 0, to: 0, amount: 0 });
            return { content: `audited: ${out}` };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function agentOf(extra: Plugin.Plugin[] = [], onCallId?: (id: string) => void) {
  return opencode({
    config: { default_agent: 'build' },
    model: MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: [scriptedPlugin, tellerTools(onCallId), ...extra],
  });
}

function summary(all: OpenCodeMessage[]): string[] {
  return all.flatMap((m) => {
    if (m.type === 'user') return [`user: ${m.text}`];
    if (m.type === 'assistant') {
      return [`assistant: ${m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')}`];
    }
    return m.type === 'idle' ? [`idle: ${m.outcome}`] : [];
  });
}

beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.signals.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.reply = teller;
  script.onRequest = assertNoMachineLeak;
});

describe('ask and messages: turns, history, and idempotency', () => {
  it('[T-2][T-6][T-9][T-41][T-44][A-53] runs a teller turn, stores history in the opencode database, and reads [] on a fresh key', async () => {
    const { actor, calls } = bankDyingIn(bank, []);
    const agent = agentOf();
    let commits = 0;
    expect(
      await actor.run('empty', (ctx) => agent.messages(ctx), { onSync: async () => void commits++ }).result,
    ).toEqual([]);
    expect(commits).toBe(0);

    const answer = await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    const stored = await actor.run('read', (ctx) => messages(ctx)).result;
    expect(summary(stored)).toEqual([
      'user: Please move 5 from 1 to 2',
      'assistant: On it.',
      'assistant: Done: moved 5',
      'idle: succeeded',
    ]);
    // Handler's own ctx.db stays untouched: OpenCode lives in the separate `opencode` database.
    const handlerTables = await actor.read((ctx) =>
      ctx.db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ),
    );
    expect(handlerTables).toEqual([]);
  }, 30_000);

  it('[T-3][T-41] re-asking under the same requestId returns the stored answer with no model request or second tool call', async () => {
    const { actor, calls } = bankDyingIn(bank, []);
    const agent = agentOf();
    const first = await actor.run('inv1', (ctx) =>
      agent.ask(ctx, 'Please move 4 from 1 to 3', { requestId: 'order-7' }),
    ).result;
    const count = script.requests.length;
    const second = await actor.run('inv2', (ctx) =>
      agent.ask(ctx, 'Please move 4 from 1 to 3', { requestId: 'order-7' }),
    ).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(script.requests.length).toBe(count);
    expect(calls).toHaveLength(1);
  }, 30_000);

  it('[T-3][T-41][T-42] supports two asks in one handler with different requestIds (including reverse-sorting ids) and survives a crash in the second', async () => {
    const { actor, inTool } = bankDyingIn(bank, [2]);
    const agent = agentOf();
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello', { requestId: 'zzz' })).result;
    const twoAsks = async (ctx: restate.ActorContext) => {
      await using session = await agent.open(ctx);
      return {
        a: await session.ask('Hello', { requestId: 'zzz' }),
        b: await session.ask('Please move 3 from 2 to 1', { requestId: 'AAA' }),
      };
    };
    const firstRun = actor.run('inv2', twoAsks);
    await inTool(2);
    firstRun.kill();
    await firstRun.result.catch(() => {});

    expect(await actor.run('inv2', twoAsks).result).toEqual({
      a: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      b: 'Done: moved 3',
    });
  }, 30_000);

  it('[T-44] messages() does not resume a turn left claimed by a killed attempt', async () => {
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const agent = agentOf();
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    run.kill();
    await run.result.catch(() => {});

    const requestsBefore = script.requests.length;
    script.reply = () => {
      throw new Error('messages() must not ask the model');
    };
    const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    expect(script.requests.length).toBe(requestsBefore);
    expect(stored.some((m) => m.type === 'user' && m.text === 'Please move 5 from 1 to 2')).toBe(true);
    expect(stored.some((m) => m.type === 'idle')).toBe(false);
  }, 30_000);

  it('open() shares one booted host across ask() and messages() calls and disposes cleanly', async () => {
    const { actor } = bankDyingIn(bank, []);
    const agent = agentOf();
    const out = await actor.run('inv1', async (ctx) => {
      await using session = await agent.open(ctx);
      expect(await session.messages()).toEqual([]);
      const first = await session.ask('Hello');
      const second = await session.ask('Please move 2 from 1 to 2', { requestId: `${ctx.invocation.id}:2` });
      const stored = await session.messages();
      return { first, second, count: stored.filter((m) => m.type === 'user').length };
    }).result;
    expect(out.first).toContain('Ask me');
    expect(out.second).toBe('Done: moved 2');
    expect(out.count).toBe(2);
  }, 30_000);
});

describe('positional answer lookup', () => {
  it('[T-42][A-55] two prompts queued in one execution return each prompt its own answer, even if the second fails', async () => {
    const secondReady = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    script.reply = async ({ prompt }) => {
      const last = textOf(prompt.at(-1)!);
      if (last === 'First') {
        secondReady.resolve();
        await releaseFirst.promise;
        return { text: 'Answer A' };
      }
      if (last === 'Second') throw apiError(400, 'bad request');
      return { text: 'unexpected' };
    };

    const actor = actorOf(bank, async () => undefined);
    const agent = agentOf();
    await actor.run('seed', async (ctx) => {
      const host = await bootOpenCode(database(ctx.db, 'opencode'), {
        config: { default_agent: 'build' },
        fetch: scriptedFetch,
        plugins: [scriptedPlugin, tellerTools()],
      });
      try {
        const sid = 'ses_main' as Session.ID;
        await host.run(
          host.session.create({
            id: sid,
            location: { directory: '/' as never },
            model: MODEL as never,
            agent: 'build' as never,
          }),
        );
        await host.run(
          host.session.prompt({
            sessionID: sid,
            id: 'msg_a' as SessionMessage.ID,
            text: 'First',
            delivery: 'queue',
            resume: true,
          }),
        );
        await secondReady.promise;
        await host.run(
          host.session.prompt({
            sessionID: sid,
            id: 'msg_b' as SessionMessage.ID,
            text: 'Second',
            delivery: 'queue',
            resume: true,
          }),
        );
        releaseFirst.resolve();
        await host.run(host.session.wait(sid));
      } finally {
        await host.close();
      }
    }).result;

    const all = await actor.run('check', (ctx) => agent.messages(ctx)).result;
    expect(summary(all).slice(0, 5)).toEqual([
      'user: First',
      'assistant: Answer A',
      'user: Second',
      'assistant: ',
      'idle: failed',
    ]);

    script.reply = () => {
      throw new Error('must read stored answer without asking model');
    };
    expect(await actor.run('r1', (ctx) => agent.ask(ctx, 'First', { requestId: 'a' })).result).toBe('Answer A');
    await expect(actor.run('r2', (ctx) => agent.ask(ctx, 'Second', { requestId: 'b' })).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
  }, 30_000);

  it('[T-42][T-48] a turn left claimed by inv1 is resumed by inv2; each requestId reads its own answer', async () => {
    const { actor, inTool, calls } = bankDyingIn(bank, [1]);
    const agent = agentOf();
    const inv1 = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please audit'));
    await inTool(1);
    inv1.kill();
    await inv1.result.catch(() => {});

    expect(await actor.run('inv2', (ctx) => agent.ask(ctx, 'Hello')).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(calls[1]![1].idempotencyKey).toBe('inv2:audit');

    script.reply = () => {
      throw new Error('must read stored answer');
    };
    expect(await actor.run('inv1-read', (ctx) => agent.ask(ctx, 'Please audit', { requestId: 'inv1' })).result).toBe(
      'Done: audited: moved 0',
    );
  }, 30_000);

  it('[T-42] a failed prompt followed by a succeeded prompt keeps each outcome distinct', async () => {
    let fail = true;
    script.reply = ({ prompt }) => {
      if (fail) throw apiError(400, 'refused');
      return { text: `Re: ${textOf(prompt.at(-1)!)}` };
    };
    const actor = actorOf(bank, async () => undefined);
    const agent = agentOf();
    await expect(actor.run('inv1', (ctx) => agent.ask(ctx, 'Bad')).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
    fail = false;
    expect(await actor.run('inv2', (ctx) => agent.ask(ctx, 'Good')).result).toBe('Re: Good');

    script.reply = () => {
      throw new Error('must not ask model');
    };
    await expect(actor.run('r1', (ctx) => agent.ask(ctx, 'Bad', { requestId: 'inv1' })).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
    expect(await actor.run('r2', (ctx) => agent.ask(ctx, 'Good', { requestId: 'inv2' })).result).toBe('Re: Good');
  }, 30_000);
});

describe('retries, crashes, and tool idempotency', () => {
  it('[T-41][U-10][A-56] crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates', async () => {
    const callIds: string[] = [];
    const agent = agentOf([], (id) => callIds.push(id));
    const { actor, inTool, calls } = bankDyingIn(bank, [1]);
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});

    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(callIds).toHaveLength(2);
    expect(callIds[1]).not.toBe(callIds[0]);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    const stored = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    expect(stored.some((m) => m.type === 'synthetic' && CONTINUE.test(m.text))).toBe(true);
  }, 30_000);

  it('[T-41] resumes past OpenCode default 10-attempt limit (no resume limit of our own)', async () => {
    const actor = actorOf(bank, async () => undefined);
    const agent = agentOf();
    for (let attempt = 1; attempt <= 11; attempt++) {
      const inModel = Promise.withResolvers<void>();
      script.response = 'waits';
      script.reply = (_req, signal) =>
        new Promise((_resolve, reject) => {
          inModel.resolve();
          signal?.addEventListener('abort', () => reject(new Error('killed')), { once: true });
        });
      const run = actor.run('inv-many', (ctx) => agent.ask(ctx, 'Keep going'));
      await inModel.promise;
      run.kill();
      await run.result.catch(() => {});
    }
    script.response = 'streams';
    script.reply = () => ({ text: 'Finally done' });
    expect(await actor.run('inv-many', (ctx) => agent.ask(ctx, 'Keep going')).result).toBe('Finally done');
  }, 60_000);
});

const failTerminal = () => Promise.reject(new restate.TerminalError('constraint failed'));
const failureOf = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

describe('database errors, transactions, and cleanup', () => {
  it('[T-43][T-45] preserves deterministic database TerminalError and refuses nested transactions', async () => {
    const actor = actorOf(bank, async () => undefined);
    await expect(
      actor.run('bad-tx', async (ctx) => {
        const failingDb: restate.Database = {
          ...database(ctx.db, 'opencode'),
          query: failTerminal,
          values: failTerminal,
          get: failTerminal,
          execute: failTerminal,
          transaction: failTerminal,
        };
        const host = await bootOpenCode(failingDb);
        await host.close();
      }).result,
    ).rejects.toThrow(new restate.TerminalError('constraint failed'));

    await actor.run('nested-tx', async (ctx) => {
      const db = database(ctx.db, 'opencode');
      await db.execute('CREATE TABLE tx_test (v TEXT NOT NULL)');
      const runSql = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.runPromiseExit(eff.pipe(Effect.provide(sqlClientLayer(db))));

      // 1. Commit: writes persist.
      const committed = await runSql(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(sql.unsafe("INSERT INTO tx_test (v) VALUES ('ok')").pipe(Effect.as('done'))),
        ),
      );
      expect(Exit.isSuccess(committed) && committed.value).toBe('done');
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 2. Rollback on failure: writes are rolled back and the effect's own failure comes out unchanged.
      const failed = await runSql(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(
            sql.unsafe("INSERT INTO tx_test (v) VALUES ('rolled-back')").pipe(Effect.andThen(Effect.fail('boom'))),
          ),
        ),
      );
      expect(failureOf(failed)).toBe('boom');
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 3. Rollback on interruption: fiber interruption rolls the transaction back before completing.
      const entered = Promise.withResolvers<void>();
      const interrupted = await runSql(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fiber = yield* sql
            .withTransaction(
              sql.unsafe("INSERT INTO tx_test (v) VALUES ('interrupted')").pipe(
                Effect.tap(() => Effect.sync(() => entered.resolve())),
                Effect.andThen(Effect.never),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => entered.promise);
          yield* Fiber.interrupt(fiber);
        }),
      );
      expect(Exit.isSuccess(interrupted)).toBe(true);
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 4. Nested transactions are refused as a SqlError.
      const nestedErr = failureOf(
        await runSql(
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(sql.withTransaction(Effect.void))),
        ),
      );
      expect(nestedErr).toBeInstanceOf(SqlError);
      expect(String(nestedErr)).toMatch(/nested transactions are not supported/);

      // 5. Commit failure surfaces as a SqlError (and preserves TerminalError via unwrapTerminal).
      const commitFailDb: restate.Database = {
        ...db,
        transaction: (body) =>
          db.transaction(async (tx) => {
            await body(tx);
            throw new restate.TerminalError('commit rejected');
          }),
      };
      const commitErr = failureOf(
        await Effect.runPromiseExit(
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(Effect.succeed('body-ok'))).pipe(
            Effect.provide(sqlClientLayer(commitFailDb)),
          ),
        ),
      );
      expect(commitErr).toBeInstanceOf(SqlError);
      expect(unwrapTerminal(commitErr)).toEqual(new restate.TerminalError('commit rejected'));
    }).result;
  }, 30_000);

  it('[T-45][A-53] refuses an opencode database that holds unrelated tables without hanging', async () => {
    const actor = actorOf(bank, async () => undefined);
    await actor.run('pollute', (ctx) => database(ctx.db, 'opencode').execute('CREATE TABLE foreign_tbl (id INT)'))
      .result;
    await expect(actor.run('boot', (ctx) => agentOf().ask(ctx, 'Hello')).result).rejects.toThrow(
      /not empty and has no session table/i,
    );
  }, 30_000);

  it('[T-45][A-54] closes host and aborts non-streaming fetch when attempt ends, leaving no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      script.response = 'waits';
      const inModel = Promise.withResolvers<void>();
      let fetchAborted = false;
      script.reply = (_req, signal) =>
        new Promise((_resolve, reject) => {
          inModel.resolve();
          signal?.addEventListener(
            'abort',
            () => {
              fetchAborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      const actor = actorOf(bank, async () => undefined);
      const run = actor.run('inv1', (ctx) => agentOf().ask(ctx, 'Hello'));
      await inModel.promise;
      expect(script.signals[0]).toBeUndefined();
      run.kill();
      await run.result.catch(() => {});
      await until(() => fetchAborted, 'non-streaming fetch aborted');
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 30_000);
});

describe('cancellation', () => {
  it('[C-12] an attempt starting cancelled ends ask with CancelledError without asking the model', async () => {
    const actor = actorOf(bank, async () => undefined);
    script.reply = () => {
      throw new Error('model must not be asked');
    };
    const run = actor.run('inv1', (ctx) => agentOf().ask(ctx, 'Hello'), { cancelled: true });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(0);
  }, 30_000);

  it('[C-7][C-12][A-54] an attempt that starts cancelled ends the claimed turn as interrupted without a model request so the next message does not resume it', async () => {
    const callIds: string[] = [];
    const agent = agentOf([], (id) => callIds.push(id));
    const { actor, inTool, calls } = bankDyingIn(bank, [1]);

    // Attempt 1 of inv1 enters transfer (callee key inv1:transfer:1:2:5) and dies before returning.
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    // Attempt 2 starts cancelled (suspended or between attempts): ends the claimed turn as interrupted without asking the model.
    const requestsBeforeCancel = script.requests.length;
    await expect(
      actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'), { cancelled: true }).result,
    ).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests.length).toBe(requestsBeforeCancel);

    // Next invocation inv2's message is answered alone: the cancelled turn is not resumed, its tool is not run again, callee reached once.
    const ans2 = await actor.run('inv2', (ctx) => agent.ask(ctx, 'Hello')).result;
    expect(ans2).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(script.requests.length).toBe(requestsBeforeCancel + 1);
    expect(callIds).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // History shows the cancelled turn ended as interrupted (with its cut-off tool call marked error) before inv2.
    const stored = await actor.run('read', (ctx) => agentOf().messages(ctx)).result;
    const inv1Idx = stored.findIndex((m) => m.id === 'msg_inv1');
    const inv2Idx = stored.findIndex((m) => m.id === 'msg_inv2');
    expect(inv1Idx).toBeGreaterThanOrEqual(0);
    expect(inv2Idx).toBeGreaterThan(inv1Idx);
    const inv1Slice = stored.slice(inv1Idx + 1, inv2Idx);
    expect(inv1Slice.some((m) => m.type === 'idle' && m.outcome === 'interrupted')).toBe(true);
    const cutTool = inv1Slice.flatMap((m) => (m.type === 'assistant' ? m.content : [])).find((p) => p.type === 'tool');
    expect(cutTool?.type === 'tool' && cutTool.state.status).toBe('error');

    // Re-asking under the cancelled turn's requestId rejects terminally as unanswered: interrupted.
    await expect(
      actor.run('again', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2', { requestId: 'inv1' })).result,
    ).rejects.toMatchObject({ message: 'unanswered: interrupted' });
  }, 30_000);

  it('[T-48][U-10][A-56] a turn left by an invocation killed and never retried is resumed by the next invocation under its new call id and invocation id', async () => {
    const callIds: string[] = [];
    const agent = agentOf([], (id) => callIds.push(id));
    const { actor, inTool, calls } = bankDyingIn(bank, [1]);

    // Invocation inv1 enters transfer and is killed (never retried, never cancelled).
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    // Next invocation inv2 boots OpenCode: SessionRestart resumes inv1's left turn, re-running transfer under a
    // new call id AND inv2's ctx.invocation.id.
    const ans2 = await actor.run('inv2', (ctx) => agent.ask(ctx, 'Hello')).result;
    expect(ans2).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(callIds).toHaveLength(2);
    expect(callIds[1]).not.toBe(callIds[0]);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe('inv2:transfer:1:2:5');

    // inv1's resumed turn finished in history before inv2's message was answered.
    script.reply = () => {
      throw new Error('must read stored answer');
    };
    expect(
      await actor.run('read', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2', { requestId: 'inv1' })).result,
    ).toBe('Done: moved 5');
  }, 30_000);

  it('[C-12][C-14] cancelling during a streaming reply stores text only after OpenCode flushes its delta batch', async () => {
    script.response = 'streams';
    script.lead = 'Partly said';
    const flushed = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stream aborted')), { once: true });
      });

    const watchFlush: Plugin.Plugin = {
      id: 'test.watch-flush',
      async setup(plugin) {
        const stop = new AbortController();
        const stream = plugin.event.subscribe({ types: ['session.text.delta'], signal: stop.signal });
        const loop = (async () => {
          try {
            for await (const _ of stream) flushed.resolve();
          } catch {
            // Aborted on teardown.
          }
        })();
        return async () => {
          stop.abort();
          await loop;
        };
      },
    };

    const actor = actorOf(bank, async () => undefined);
    const run = actor.run('inv1', (ctx) => agentOf([watchFlush]).ask(ctx, 'Tell me a story'));
    await flushed.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);

    const stored = await actor.run('read', (ctx) => agentOf().messages(ctx)).result;
    const text = stored.flatMap((m) =>
      m.type === 'assistant' ? m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) : [],
    );
    expect(text.join('')).toContain('Partly said');
  }, 30_000);

  it('[C-12][C-13] window 1: cancel after execute.before, before tool.execute issues its call: ends promptly cancelled without calling callee or asking model again', async () => {
    const rpcCalls: string[] = [];
    const inBefore = Promise.withResolvers<void>();
    const releaseBefore = Promise.withResolvers<void>();
    const hookPlugin: Plugin.Plugin = {
      id: 'test.cancel-before-tool',
      async setup(plugin) {
        const reg = await plugin.tool.hook('execute.before', async () => {
          inBefore.resolve();
          await releaseBefore.promise;
        });
        return () => reg.dispose();
      },
    };
    const toolPlugin = (ctx: restate.ActorContext): Plugin.Plugin => ({
      id: 'test.slow-call-tool',
      async setup(plugin) {
        const reg = await plugin.tool.transform((editor) => {
          for (const { id } of editor.list()) editor.remove(id);
          editor.add({
            name: 'transfer',
            description: 'Move money',
            input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
            options: { codemode: false },
            execute: async (move, toolCtx) => {
              // Read signal as a well-behaved OpenCode tool does.
              void toolCtx.signal;
              rpcCalls.push(`${move.from}->${move.to}:${move.amount}`);
              const moved = await ctx
                .rpc(books, 'main', {
                  idempotencyKey: `${ctx.invocation.id}:transfer:${move.from}:${move.to}:${move.amount}`,
                })
                .transfer(move);
              return { content: moved };
            },
          });
        });
        return () => reg.dispose();
      },
    });

    // Callee never answers: a call made after cancellation would never be cancelled and would stall.
    const actor = actorOf(bank, () => new Promise(() => {}));
    const agent = opencode({
      config: { default_agent: 'build' },
      fetch: scriptedFetch,
      model: MODEL,
      agent: 'build',
      plugins: (ctx) => [scriptedPlugin, toolPlugin(ctx), hookPlugin],
    });
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inBefore.promise;
    const cancelledAt = performance.now();
    run.cancel();
    releaseBefore.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelledAt).toBeLessThan(1_500);
    expect(rpcCalls).toEqual([]);
    expect(script.requests).toHaveLength(1);
  }, 30_000);

  it('[C-6][C-12] window 2: cancel while tool awaits its call with Session.interrupt delayed: ends cancelled without asking model again', async () => {
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const agent = agentOf();
    const run = actor.run('inv1', (ctx) => {
      // Forward signal.aborted/reason immediately, but delay abort listeners so ctx.rpc rejects before Session.interrupt runs.
      const real = ctx.invocation.cancelSignal;
      const proxy = new Proxy(real, {
        get(target, prop) {
          if (prop === 'addEventListener') {
            return (...args: Parameters<AbortSignal['addEventListener']>) => {
              const [type, listener, options] = args;
              if (type !== 'abort' || !listener) return target.addEventListener(...args);
              return target.addEventListener(
                'abort',
                (ev) => {
                  setTimeout(() => {
                    if (typeof listener === 'function') listener.call(target, ev);
                    else listener.handleEvent(ev);
                  }, 100);
                },
                options,
              );
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const delayedCtx: restate.ActorContext = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
        invocation: { ...ctx.invocation, cancelSignal: proxy },
      });
      return agent.ask(delayedCtx, 'Please move 5 from 1 to 2');
    });
    await inTool(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(1);
  }, 30_000);

  it('[C-12] cancelling while an earlier killed turn is resuming removes the queued prompt from session_inbox, the next ask makes one model request for its own message, and re-asking with the cancelled requestId runs a fresh turn', async () => {
    const actor = actorOf(bank, async () => undefined);
    const agent = agentOf();

    // 1. inv1 starts a model request and is killed mid-turn, leaving ses_main claimed.
    const inFirst = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        inFirst.resolve();
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const first = actor.run('inv1', (ctx) => agent.ask(ctx, 'First'));
    await inFirst.promise;
    first.kill();
    await first.result.catch(() => {});

    // 2. inv2 sweeps and resumes inv1 while queueing msg_inv2 in session_inbox, then is cancelled.
    const inResumed = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        inResumed.resolve();
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    let ocDb: restate.Database | undefined;
    const second = actor.run('inv2', (ctx) => {
      ocDb = database(ctx.db, 'opencode');
      return agent.ask(ctx, 'Second');
    });
    await inResumed.promise;
    const deadline = Date.now() + 4_000;
    while ((await ocDb!.query<{ id: string }>("SELECT id FROM session_inbox WHERE id = 'msg_inv2'")).length === 0) {
      if (Date.now() >= deadline) throw new Error('waited for msg_inv2 in session_inbox');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    second.cancel();
    await expect(second.result).rejects.toBeInstanceOf(restate.CancelledError);

    // 3. session_inbox no longer holds the cancelled prompt.
    const inboxAfter = await actor.run('check-inbox', (ctx) =>
      database(ctx.db, 'opencode').query<{ id: string }>('SELECT id FROM session_inbox'),
    ).result;
    expect(inboxAfter).toEqual([]);

    // 4. Next ask makes exactly one model request, for its own message (never running 'Second').
    script.reply = ({ prompt }) => ({ text: `Reply: ${textOf(prompt.at(-1)!)}` });
    const beforeThird = script.requests.length;
    const third = await actor.run('inv3', (ctx) => agent.ask(ctx, 'Third')).result;
    expect(third).toBe('Reply: Third');
    const duringThird = script.requests.slice(beforeThird);
    expect(duringThird).toHaveLength(1);
    expect(duringThird[0]!.prompt.map(textOf)).not.toContain('Second');
    expect(textOf(duringThird[0]!.prompt.at(-1)!)).toBe('Third');

    // 5. Re-asking with the cancelled requestId: msg_inv2 was taken back before promotion, so it runs a fresh turn.
    const beforeReask = script.requests.length;
    const reasked = await actor.run('inv4', (ctx) => agent.ask(ctx, 'Second again', { requestId: 'inv2' })).result;
    expect(reasked).toBe('Reply: Second again');
    expect(script.requests.length - beforeReask).toBe(1);
  }, 30_000);

  it('accepts ambient restate.ctx in ask() without recursing', async () => {
    const { actor, calls } = bankDyingIn(bank, []);
    const agent = agentOf();
    const reply = await actor.run('inv-ambient', () => agent.ask(restate.ctx, 'Please move 5 from 1 to 2')).result;
    expect(reply).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
  }, 30_000);
});

/** The actor's state as stored, for comparing byte for byte. */
const storedState = (map: Map<string, Uint8Array>) =>
  new Map([...map].map(([k, v]) => [k, Buffer.from(v).toString('hex')]));

/** Every statement through `db`, and through its transactions, given to `log`. */
function traced(db: restate.Database, log: (sql: string) => void): restate.Database {
  const over = (target: restate.DatabaseWriter): restate.DatabaseWriter => ({
    query: (sql, params) => (log(sql), target.query(sql, params)),
    get: (sql, params) => (log(sql), target.get(sql, params)),
    values: (sql, params) => (log(sql), target.values(sql, params)),
    execute: (sql, params) => (log(sql), target.execute(sql, params)),
  });
  return { ...over(db), transaction: (body) => db.transaction((tx) => body({ ...over(tx), send: tx.send })) };
}

const writes = (log: string[]) =>
  log.filter((sql) => !/^\s*(SELECT|WITH)\b/i.test(sql)).map((sql) => sql.replace(/\s+/g, ' ').trim());

/** Each tool of the assistant's messages, with its state. */
const toolStates = (all: OpenCodeMessage[]) =>
  all.flatMap((m) =>
    m.type === 'assistant' ? m.content.flatMap((c) => (c.type === 'tool' ? [`${c.name}: ${c.state.status}`] : [])) : [],
  );

describe('messages() and transcript() in a view', () => {
  it('[T-7][T-44][S-47][A-53] [] on a key never written; after a turn, what a handler reads; nothing stored; and what booting writes', async () => {
    const { actor } = bankDyingIn(bank, []);
    const agent = agentOf();
    expect(await actor.read((view) => agent.messages(view))).toEqual([]);
    expect(actor.map.size).toBe(0);

    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    const inHandler = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    const requests = script.requests.length;
    script.reply = () => {
      throw new Error('a view must not ask the model');
    };
    const before = storedState(actor.map);
    const inView = await actor.read((view) => agent.messages(view));
    expect(inView).toEqual(inHandler);
    expect(summary(inView)).toEqual([
      'user: Please move 5 from 1 to 2',
      'assistant: On it.',
      'assistant: Done: moved 5',
      'idle: succeeded',
    ]);
    expect(await actor.read((view) => agent.transcript(view))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);

    // OpenCode's own read path, traced: what booting writes (in the view's session), then reading and closing.
    const booting: string[] = [];
    const reading: string[] = [];
    let log = booting;
    let fetched = 0;
    const count = await actor.read(async (view) => {
      const host = await withSessionWrites(database(view.db, 'opencode'), (db) =>
        bootOpenCode(
          traced(db, (sql) => log.push(sql)),
          {
            config: { default_agent: 'build' },
            fetch: async () => {
              fetched++;
              throw new Error('a view must not fetch');
            },
          },
        ),
      );
      log = reading;
      const all = await host.run(host.session.messages({ sessionID: 'ses_main' as Session.ID, order: 'asc' }));
      // Not caught, unlike in messages(): a write as the host closes would fail here.
      await host.close();
      return all.length;
    });
    // On a database at OpenCode's current migrations, booting writes two statements that change nothing there: the
    // migrations' table, and the space epoch (`SpaceRows.epoch`, an insert if absent of a random id).
    expect(writes(booting)).toEqual([
      expect.stringMatching(/^CREATE TABLE IF NOT EXISTS "migration"/),
      expect.stringMatching(/^insert into "space" .* on conflict do nothing/i),
    ]);
    expect(count).toBe(inHandler.length);
    expect(writes(reading)).toEqual([]);
    expect(fetched).toBe(0);
    expect(script.requests.length).toBe(requests);
    expect(storedState(actor.map)).toEqual(before);
  }, 30_000);

  it('[T-49] a turn in flight, in its model request and then in its tool: the view answers at once, asks nothing, and the turn goes on unchanged', async () => {
    const inModel = Promise.withResolvers<void>();
    const modelGoes = Promise.withResolvers<void>();
    const inTool = Promise.withResolvers<void>();
    const toolGoes = Promise.withResolvers<void>();
    script.reply = async (request) => {
      if (script.requests.length === 1) {
        inModel.resolve();
        await modelGoes.promise;
      }
      return teller(request);
    };
    const actor = actorOf(bank, async (call) => {
      inTool.resolve();
      await toolGoes.promise;
      return `moved ${(call.parameter as { amount: number }).amount}`;
    });
    const agent = agentOf();
    const turn = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    // The turn commits meanwhile (OpenCode stores progress while its model request runs), so the state is not
    // compared here: the other tests show a view stores nothing.
    const read = async () => {
      const requests = script.requests.length;
      const all = await actor.read((view) => agent.messages(view));
      expect(script.requests.length).toBe(requests);
      return all;
    };

    await inModel.promise;
    const inRequest = await read();
    expect(summary(inRequest)).toEqual(['user: Please move 5 from 1 to 2']);
    modelGoes.resolve();

    await inTool.promise;
    const inItsTool = await read();
    expect(summary(inItsTool)).toEqual(['user: Please move 5 from 1 to 2', 'assistant: On it.']);
    expect(toolStates(inItsTool)).toEqual(['transfer: running']);
    toolGoes.resolve();

    expect(await turn.result).toBe('Done: moved 5');
    const after = await read();
    expect(summary(after)).toEqual([
      'user: Please move 5 from 1 to 2',
      'assistant: On it.',
      'assistant: Done: moved 5',
      'idle: succeeded',
    ]);
    expect(toolStates(after)).toEqual(['transfer: completed']);
  }, 30_000);

  it('[T-44][S-47][A-53] a key that lacks OpenCode latest migration: the view runs it in its session only, and the next handler stores it', async () => {
    const LATEST = '20261203211648_session_parent_time_updated';
    const { actor } = bankDyingIn(bank, []);
    const agent = agentOf();
    await actor.run('inv1', (ctx) => agent.ask(ctx, 'Hello')).result;
    const current = await actor.run('read', (ctx) => agent.messages(ctx)).result;
    await actor.run('older', async (ctx) => {
      const oc = database(ctx.db, 'opencode');
      await oc.execute('DROP INDEX session_v2_parent_time_updated_idx');
      await oc.execute('DELETE FROM migration WHERE id = ?', [LATEST]);
    }).result;
    const latest = (db: restate.DatabaseReader) =>
      db.values(
        "SELECT (SELECT count(*) FROM migration WHERE id = ?), (SELECT count(*) FROM sqlite_master WHERE name = 'session_v2_parent_time_updated_idx')",
        [LATEST],
      );
    const before = storedState(actor.map);
    const inView = await actor.read(async (view) => {
      const all = await agent.messages(view);
      return { all, latest: await latest(database(view.db, 'opencode')) };
    });
    expect(inView).toEqual({ all: current, latest: [[1, 1]] });
    expect(storedState(actor.map)).toEqual(before);
    expect(await actor.read((view) => latest(database(view.db, 'opencode')))).toEqual([[0, 0]]);
    expect(await actor.run('migrates', (ctx) => agent.messages(ctx)).result).toEqual(current);
    expect(await actor.read((view) => latest(database(view.db, 'opencode')))).toEqual([[1, 1]]);
  }, 30_000);

  it('[T-44][T-49] a turn cut off by a kill in its tool: the view reads it without resuming it, asks nothing, stores nothing; the next handler resumes it', async () => {
    const { actor, inTool } = bankDyingIn(bank, [1]);
    const agent = agentOf();
    const run = actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    run.kill();
    await run.result.catch(() => {});
    const requests = script.requests.length;
    const before = storedState(actor.map);
    const inView = await actor.read((view) => agent.messages(view));
    expect(script.requests.length).toBe(requests);
    expect(storedState(actor.map)).toEqual(before);
    expect(summary(inView)).toEqual(['user: Please move 5 from 1 to 2', 'assistant: On it.']);
    expect(inView.some((m) => m.type === 'idle')).toBe(false);
    expect(await actor.run('inv1', (ctx) => agent.ask(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
  }, 30_000);
});
