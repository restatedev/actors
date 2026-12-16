import type { Database, DatabaseReader, DatabaseWriter } from '@restatedev/actors';
import {
  SqliteStorage,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';

export const DEFAULT_PREFIX = 'restate_pi_';

class Executor<D extends DatabaseWriter = DatabaseWriter> implements SqliteExecutor {
  protected readonly db: D;

  constructor(db: D) {
    this.db = db;
  }

  async exec(sql: string): Promise<void> {
    await this.db.execute(sql);
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    await this.db.execute(sql, params);
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    // Queue both statements synchronously so concurrent callers inside a transaction cannot interleave.
    const [, row] = await Promise.all([
      this.db.execute(sql, params),
      this.db.get<{ n: number }>('SELECT changes() AS n'),
    ]);
    return row!.n;
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.get<T>(sql, params);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.query<T>(sql, params);
  }
}

/** pi-durable's `SqliteDatabase` facade over an actor's SQL database (`ctx.db`). */
export class SqlDatabase extends Executor<Database> implements SqliteDatabase {
  transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => callback(new Executor(tx)));
  }

  // Group statement and `changes()` so no statement comes between them.
  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.transaction((tx) => tx.runCounted(sql, ...params));
  }

  async close(): Promise<void> {}
}

/** Whether pi-durable's tables have already been initialized in `db` under `prefix`. */
export async function hasStorageTables(db: DatabaseReader, prefix = DEFAULT_PREFIX): Promise<boolean> {
  const row = await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [
    `${prefix}durable_metadata`,
  ]);
  return row !== undefined;
}

/** Open pi-durable's `SqliteStorage` on `db` under its own table prefix (`restate_pi_` by default). */
export function openStorage(db: Database, prefix = DEFAULT_PREFIX): Promise<SqliteStorage> {
  return SqliteStorage.open(new SqlDatabase(db), { prefix });
}
