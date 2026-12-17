// The schema of the databases of an actor. Every key's database is
// made by the same steps, in order, each applied once. The record `schema`
// holds how many steps of each schema the database has, committed with the
// steps, so a step added later (a column, an index) runs on each key's
// database when that key is next opened. A view applies missing steps only in
// its session, which stores nothing, so a key never written reads as empty
// tables. A library can keep its tables in a named `Schema` and apply it where
// it uses it with `schema.ensure(ctx.db)`, or `ensureSchemas` for several in
// one commit (from @restatedev/actors/internal). The pi integration of
// @restatedev/agents uses none: pi-durable's storage runs its own migrations,
// and the integration creates its one table in pi's commits.
import { TerminalError } from '@restatedev/restate-sdk';
import { Connection, type DatabaseReader, type DatabaseWriter, type ConnectionTransaction } from './database.ts';
import { Link } from './link.ts';

const RECORD = 'schema';

/** How many steps of each schema the database has, by schema name. */
type Applied = Record<string, number>;

async function appliedIn(db: Connection | ConnectionTransaction): Promise<Applied> {
  const record = await db.record(RECORD);
  return record.length === 0 ? {} : (JSON.parse(new TextDecoder().decode(record)) as Applied);
}

/**
 * A statement, or an async function of the transaction (to move data). A step
 * never changes or goes away once it ran: a change is a new step.
 */
export type Step = string | ((tx: DatabaseWriter) => Promise<void>);

/** A named part of a database schema: the `steps` that make it, in order. */
export class Schema {
  readonly name: string;
  readonly steps: readonly Step[];

  constructor(name: string, steps: readonly Step[]) {
    this.name = name;
    this.steps = steps;
  }

  /**
   * Apply the steps that `db` lacks, in any actor. On `ctx.db` this runs
   * once per attempt. In a view the steps are never stored.
   */
  ensure(db: DatabaseReader | Connection): Promise<void> {
    return ensureSchemas(db, [this]);
  }
}

/**
 * {@link Schema.ensure} for several schemas in one transaction, so a database
 * that lacks several (on the first handler of a key) gets them in one commit.
 */
export function ensureSchemas(db: DatabaseReader | Connection, schemas: readonly Schema[]): Promise<void> {
  const ensure = ensureOf(db);
  if (ensure) return ensure(schemas);
  if (db instanceof Connection) return apply(db, schemas);
  // A transaction `tx`, for example, cannot commit the steps itself.
  return Promise.reject(
    new TerminalError("Schema.ensure takes a handler's ctx.db (or its reader), or a database of asDatabase"),
  );
}

/** How a database applies schemas: `ctx.db`, its reader, or a database from `asDatabase`. */
type Ensure = (schemas: readonly Schema[]) => Promise<void>;

const ENSURE = new Link<Ensure>('Schema.ensure');

/** `db`, marked to apply schemas with `ensure`. */
export const ensuring = <D extends object>(db: D, ensure: Ensure): D => ENSURE.on(db, ensure);

/** How `db` applies schemas, if this package made it. */
export const ensureOf = (db: object): Ensure | undefined => ENSURE.of(db);

/** Apply the steps of `schemas` that `db` lacks, in one transaction, and record them. A `reader` keeps them in its session. */
export async function apply(db: Connection, schemas: readonly Schema[], { reader = false } = {}) {
  if (behind(await appliedIn(db), schemas).length === 0) return;
  // Check again in the transaction, which holds the session: an earlier call may have applied them.
  if (reader) return writingInReader(db, (tx) => applyIn(tx, schemas));
  await db.transaction((tx) => applyIn(tx, schemas));
}

/**
 * `body` as one transaction of a reader's session (a view's), which is
 * query-only: `PRAGMA query_only` is lifted for the transaction alone, and set
 * back before it commits or as it rolls back. Calls made meanwhile wait for the
 * transaction, so only `body` can write. A reader stores nothing: what `body`
 * writes stays in the session, for its later reads. If the pragma cannot be set
 * back while the session goes on, the session is closed: it never stays
 * writable.
 */
export function writingInReader<T>(db: Connection, body: (tx: ConnectionTransaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const readOnly = async () => {
      if (!db.isUsable()) return;
      try {
        await tx.execute('PRAGMA query_only = 1');
      } catch (error) {
        if (db.isUsable()) await db.close().catch(() => {});
        throw error;
      }
    };
    await tx.execute('PRAGMA query_only = 0');
    let result: T;
    try {
      result = await body(tx);
    } catch (error) {
      await readOnly().catch(() => {});
      throw error;
    }
    await readOnly();
    return result;
  });
}

async function applyIn(tx: ConnectionTransaction, schemas: readonly Schema[]) {
  const applied = await appliedIn(tx);
  const lacking = behind(applied, schemas);
  if (lacking.length === 0) return;
  for (const schema of lacking) {
    for (const step of schema.steps.slice(applied[schema.name] ?? 0)) {
      await (typeof step === 'string' ? tx.execute(step) : step(tx));
    }
    applied[schema.name] = schema.steps.length;
  }
  tx.setRecord(RECORD, new TextEncoder().encode(JSON.stringify(applied)));
}

/** The schemas with steps missing from `applied`. */
const behind = (applied: Applied, schemas: readonly Schema[]) =>
  schemas.filter((schema) => (applied[schema.name] ?? 0) < schema.steps.length);
