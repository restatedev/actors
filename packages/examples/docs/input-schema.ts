/**
 * docs/start/first-actor.md: a handler whose input is declared with a schema.
 *
 *   node docs/input-schema.ts
 */
import * as restate from '@restatedev/actors';
// #region handler
import { z } from 'zod';

const Note = z.string().min(1);

const notes = restate.actor({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: {
      input: restate.serde.schema(Note),
      handler: async (ctx, text) => {
        await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
      },
    },
  },
});
// #endregion

await restate.serve(notes);
