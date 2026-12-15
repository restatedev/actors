// A SIGTERM to a process that serves actors: the line it logs. In a
// file of its own, since the process then refuses new attempts.
import { expect, it } from 'vitest';
import * as restate from '../src/index.ts';

/** Another listener: the process is not killed when the package's own has run. */
const other = () => {};

it('a SIGTERM logs how many attempts it ended, once, through the logger of the endpoint that serves', () => {
  const lines: string[] = [];
  const terminated = restate.actor({ name: 'Terminated', handlers: { h: async () => 'ok' } });
  restate
    .endpoint()
    .setLogger((meta, message) => {
      if (String(message).startsWith('@restatedev/actors:')) lines.push(`${meta.level} ${String(message)}`);
    })
    .bind(terminated)
    .handler();
  process.on('SIGTERM', other);
  try {
    process.emit('SIGTERM', 'SIGTERM');
  } finally {
    process.removeListener('SIGTERM', other);
  }
  expect(lines).toEqual([
    'info @restatedev/actors: SIGTERM: ended 0 attempts with a shutdown, and refuses new ones (503)',
  ]);
});
