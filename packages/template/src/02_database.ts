/**
 * 02 · A database per key
 *
 * Each key of an actor has its own SQLite database, `ctx.db`. It is
 * stored in Restate together with the actor's state, so there is no
 * database server to run. `schema` lists the statements that create the
 * tables; they run once per key, the first time that key is used.
 *
 * The input has a schema too, written with zod: `schema` says what is
 * stored, and `Amount` says what comes in. An input that does not fit is
 * refused with a 400 before the handler runs.
 *
 * The wallet records each deposit as a row, and the balance is their sum.
 * Bob's wallet is another key, so it has a database of its own.
 *
 *   node src/02_database.ts                              # and register it (see 01)
 *   curl localhost:8080/wallet/alice/deposit --json 10   # 10
 *   curl localhost:8080/wallet/alice/deposit --json 5    # 15
 *   curl localhost:8080/wallet/bob/deposit --json 7      # 7
 *   curl localhost:8080/wallet/bob/deposit --json -5     # {"code":400,"message":"… Too small: expected number to be >0",…}
 */
import * as restate from '@restatedev/actors';
import { z } from 'zod';

const Amount = z.number().int().positive();

const wallet = restate.actor({
  name: 'wallet',
  schema: ['CREATE TABLE entries (amount INTEGER NOT NULL)'],
  handlers: {
    deposit: {
      input: restate.serde.schema(Amount),
      handler: async (ctx, amount) => {
        await ctx.db.execute('INSERT INTO entries (amount) VALUES (?)', [amount]);
        // `get` returns the first row as an object, with a property per column.
        const row = await ctx.db.get<{ balance: number }>('SELECT sum(amount) AS balance FROM entries');
        return row?.balance;
      },
    },
  },
});

await restate.serve(wallet);
