// Writes a view's session keeps and never stores (`withSessionWrites` of
// @restatedev/actors/internal, over `writingInReader` of schema.ts), without a
// Restate server: the actor's state is a map, which a view leaves as it was.
import { randomUUID } from 'node:crypto';
import type * as restate from '@restatedev/actors';
import { database, open, withSessionWrites } from '@restatedev/actors/internal';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { memoryStore, sqlAttempt } from './support.ts';

/** An actor's state with one table, its owner's attempt, and how to start a view or a handler on it. */
async function actor() {
  const map = new Map<string, Uint8Array>();
  const service = `views-${randomUUID()}`;
  const owner = sqlAttempt({ map, service, id: 'owner' });
  await owner.end(async () => {
    await owner.db.execute('CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
    await owner.db.execute("INSERT INTO tasks VALUES (1, 'running')");
  });
  const view = (id = 'view') => sqlAttempt({ map, service, id, shared: true });
  const handler = (id = 'handler') => sqlAttempt({ map, service, id });
  return { map, view, handler };
}

/** The state as stored, for comparing byte for byte. */
const stored = (map: Map<string, Uint8Array>) => new Map([...map].map(([k, v]) => [k, Buffer.from(v).toString('hex')]));

const TABLES = "SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name";

// What pi's and OpenCode's migrations issue: STRICT tables, indexes (one partial), rows, a table rebuilt (create,
// copy, drop, rename), and updates.
const MIGRATION = [
  'CREATE TABLE IF NOT EXISTS schema_version (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL) STRICT',
  'INSERT OR IGNORE INTO schema_version VALUES (1, 0)',
  "CREATE TABLE tasks_v2 (id INTEGER PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('running', 'sleeping'))) STRICT",
  'INSERT INTO tasks_v2 SELECT id, status FROM tasks',
  'DROP TABLE tasks',
  'ALTER TABLE tasks_v2 RENAME TO tasks',
  'CREATE INDEX tasks_by_status ON tasks (status, id)',
  "CREATE INDEX tasks_sleeping ON tasks (id) WHERE status = 'sleeping'",
  "UPDATE tasks SET status = 'sleeping' WHERE id = 1",
  'UPDATE schema_version SET version = 2 WHERE singleton = 1',
];

describe('withSessionWrites in a view', () => {
  it('[S-47] takes DDL and DML in its transactions and its statements, which the view then reads, and stores nothing', async () => {
    const { map, view, handler } = await actor();
    const before = stored(map);
    const v = view();
    const seen = await v.end(async () => {
      const after = await withSessionWrites(v.view.db, async (db) => {
        await db.transaction(async (tx) => {
          for (const statement of MIGRATION) await tx.execute(statement);
        });
        // A statement outside a transaction, as OpenCode's `CREATE TABLE IF NOT EXISTS migration` is.
        await db.execute('CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY)');
        await db.execute("INSERT INTO migration VALUES ('m1')");
        return db;
      });
      return {
        tables: await v.view.db.values(TABLES),
        tasks: await v.view.db.values('SELECT id, status FROM tasks'),
        version: await v.view.db.values('SELECT version FROM schema_version'),
        migrations: await after.values('SELECT id FROM migration'),
        // Once `body` settled, what it got reads only.
        writeAfter: await after.execute('INSERT INTO migration VALUES (2)').catch((e: Error) => e.message),
        writeInTransactionAfter: await after
          .transaction((tx) => tx.execute('DELETE FROM tasks'))
          .catch((e: Error) => e.message),
        writeThroughView: await v.view.db.query('DELETE FROM tasks').catch((e: Error) => e.message),
      };
    });
    expect(seen).toEqual({
      tables: [
        ['migration'],
        ['schema_version'],
        ['sqlite_autoindex_migration_1'],
        ['tasks'],
        ['tasks_by_status'],
        ['tasks_sleeping'],
      ],
      tasks: [[1, 'sleeping']],
      version: [[2]],
      migrations: [['m1']],
      writeAfter: expect.stringMatching(/query_only/),
      writeInTransactionAfter: expect.stringMatching(/query_only/),
      writeThroughView: expect.stringMatching(/query_only/),
    });
    expect(stored(map)).toEqual(before);
    // A handler and another view of the key find it as it was.
    const h = handler();
    expect(await h.end(() => h.db.values(TABLES))).toEqual([['tasks']]);
    const again = view('again');
    expect(await again.end(() => again.view.db.values('SELECT id, status FROM tasks'))).toEqual([[1, 'running']]);
    expect(stored(map)).toEqual(before);
  });

  it('[S-47] rolls back the transaction of a body that throws, and the session reads only again', async () => {
    const { map, view } = await actor();
    const before = stored(map);
    const v = view();
    const seen = await v.end(async () => {
      const failed = await withSessionWrites(v.view.db, (db) =>
        db.transaction(async (tx) => {
          await tx.execute('CREATE TABLE scratch (n INTEGER)');
          throw new Error('the framework failed');
        }),
      ).catch((e: Error) => e.message);
      return {
        failed,
        tables: await v.view.db.values(TABLES),
        write: await v.view.db.query('DELETE FROM tasks').catch((e: Error) => e.message),
      };
    });
    expect(seen).toEqual({
      failed: 'the framework failed',
      tables: [['tasks']],
      write: expect.stringMatching(/query_only/),
    });
    expect(stored(map)).toEqual(before);
  });

  it('[S-47] a failed statement fails as an SQL error, and leaves the session read-only', async () => {
    const { map, view } = await actor();
    const before = stored(map);
    const v = view();
    const seen = await v.end(async () => {
      const failed = await withSessionWrites(v.view.db, (db) => db.execute('INSERT INTO missing VALUES (1)')).catch(
        (e: Error) => [e.name, e.message],
      );
      return { failed, write: await v.view.db.query('DELETE FROM tasks').catch((e: Error) => e.message) };
    });
    expect(seen).toEqual({
      failed: ['TerminalError', expect.stringMatching(/no such table: missing/)],
      write: expect.stringMatching(/query_only/),
    });
    expect(stored(map)).toEqual(before);
  });

  it('[S-47] once its session ends (here by a COMMIT in its body), the database it got fails every call, and the view reads a new session without its writes', async () => {
    const { map, view } = await actor();
    const before = stored(map);
    const v = view();
    const seen = await v.end(async () => {
      let got: restate.Database | undefined;
      const failed = await withSessionWrites(v.view.db, (db) => {
        got = db;
        return db.transaction(async (tx) => {
          await tx.execute('CREATE TABLE scratch (n INTEGER)');
          await tx.execute('COMMIT');
        });
      }).catch((e: Error) => e.message);
      const again = async () => got!.values('SELECT n FROM scratch').catch((e: Error) => [e.name, e.message]);
      return {
        failed,
        first: await again(),
        second: await again(),
        tables: await v.view.db.values(TABLES),
        write: await v.view.db.query('DELETE FROM tasks').catch((e: Error) => e.message),
      };
    });
    expect(seen.failed).toEqual(expect.any(String));
    expect(seen.first).toEqual(['Error', "the view's session ended, and what it wrote with it"]);
    expect(seen.second).toEqual(seen.first);
    expect(seen.tables).toEqual([['tasks']]);
    expect(seen.write).toMatch(/query_only/);
    expect(stored(map)).toEqual(before);
  });

  it('[S-14][S-47] a view that ends while its body runs: its next call fails as the attempt ended, and nothing is stored', async () => {
    const { map, view } = await actor();
    const before = stored(map);
    const v = view();
    const firstRan = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const result = v.end(() =>
      withSessionWrites(v.view.db, async (db) => {
        await db.execute('CREATE TABLE scratch (n INTEGER)');
        firstRan.resolve();
        await goOn.promise;
        return db.execute('INSERT INTO scratch VALUES (1)');
      }),
    );
    await firstRan.promise;
    // The attempt ends (Restate's shutdown of it) between the body's first statement and its second.
    v.abort();
    goOn.resolve();
    await expect(result).rejects.toThrow('the database is closed');
    expect(stored(map)).toEqual(before);
  });

  it('[S-7][S-47] a database beside the key, in a view: database() takes the view ctx.db, reads, and takes writes never stored', async () => {
    const map = new Map<string, Uint8Array>();
    const service = `views-${randomUUID()}`;
    const owner = sqlAttempt({ map, service, id: 'owner' });
    await owner.end(async () => {
      await database(owner.db, 'framework').execute('CREATE TABLE notes (text TEXT)');
      await database(owner.db, 'framework').execute("INSERT INTO notes VALUES ('milk')");
    });
    const before = stored(map);
    const v = sqlAttempt({ map, service, id: 'view', shared: true });
    const seen = await v.end(async () => {
      const beside = database(v.view.db, 'framework');
      await withSessionWrites(beside, (db) => db.execute('CREATE TABLE migration (id TEXT)'));
      return {
        notes: await beside.values('SELECT text FROM notes'),
        tables: await beside.values(TABLES),
        write: await beside.query('DELETE FROM notes').catch((e: Error) => e.message),
        own: await v.view.db.values(TABLES),
      };
    });
    expect(seen).toEqual({
      notes: [['milk']],
      tables: [['migration'], ['notes']],
      write: expect.stringMatching(/query_only/),
      own: [],
    });
    expect(stored(map)).toEqual(before);
  });

  it('[S-7] a database beside the key is a reader in a view, so a write on it does not compile, and a Database in a handler', () => {
    const v = sqlAttempt({ map: new Map(), shared: true });
    expectTypeOf(database(v.view.db, 'framework')).toEqualTypeOf<restate.DatabaseReader>();
    expectTypeOf(database(v.ctx.db, 'framework')).toEqualTypeOf<restate.Database>();
    // @ts-expect-error a view's database beside the key has no execute
    const write = () => database(v.view.db, 'framework').execute('DELETE FROM notes');
    // @ts-expect-error nor a transaction
    const transaction = () => database(v.view.db, 'framework').transaction(async () => {});
    expect([typeof write, typeof transaction]).toEqual(['function', 'function']);
  });

  it('[S-47] in a handler, the body gets ctx.db itself, and what it writes is stored', async () => {
    const { handler } = await actor();
    const h = handler();
    await h.end(() =>
      withSessionWrites(h.ctx.db, async (db) => {
        expect(db).toBe(h.ctx.db);
        await db.execute("INSERT INTO tasks VALUES (2, 'running')");
      }),
    );
    const later = handler('later');
    expect(await later.end(() => later.db.values('SELECT id FROM tasks ORDER BY id'))).toEqual([[1], [2]]);
  });
});

describe('what refuses a write in a view', () => {
  it('[S-5] a session the addon opens as a reader, without the pragma, takes a write and reads it back, and stores nothing', async () => {
    const map = new Map<string, Uint8Array>();
    const namespace = `reader-${randomUUID()}`;
    const owner = await open(namespace, memoryStore(map));
    await owner.execute('CREATE TABLE t (n INTEGER)');
    await owner.save();
    const before = stored(map);
    const reader = await open(namespace, memoryStore(map), { reader: true });
    await reader.execute('INSERT INTO t VALUES (1)');
    await reader.execute('CREATE TABLE u (n INTEGER)');
    expect(await reader.values('SELECT n FROM t')).toEqual([[1]]);
    await reader.save();
    expect(stored(map)).toEqual(before);
    const later = await open(namespace, memoryStore(map));
    expect(await later.values("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([['t']]);
    expect(await later.values('SELECT n FROM t')).toEqual([]);
    await later.close();
  });

  it('[S-5] PRAGMA query_only = 1 alone, on an owner session, refuses a write', async () => {
    const map = new Map<string, Uint8Array>();
    const db = await open(`owner-${randomUUID()}`, memoryStore(map));
    await db.execute('CREATE TABLE t (n INTEGER)');
    await db.execute('PRAGMA query_only = 1');
    await expect(db.execute('INSERT INTO t VALUES (1)')).rejects.toThrow(/query_only/);
    await db.close();
  });
});
