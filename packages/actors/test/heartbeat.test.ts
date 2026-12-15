// The inactivity timeout an actor's attempt heartbeats against: the
// handler's own, else its actor's. The driver heartbeats every third of it
// (`heartbeatMs`, in driver.test.ts).
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/actors';
import { handlerEntry } from '../src/actor.ts';

describe('the inactivity timeout of an attempt', () => {
  it('is the handler’s, else the actor’s, else unset', () => {
    const timed = restate.actor({
      name: 'Timed',
      handlers: {
        inherits: async () => 'ok',
        own: { handler: async () => 'ok', inactivityTimeout: { seconds: 9 } },
      },
      views: { peek: async () => 'ok' },
      options: { inactivityTimeout: 30_000 },
    });
    expect(handlerEntry(timed, 'inherits')?.inactivityTimeoutMs).toBe(30_000);
    expect(handlerEntry(timed, 'own')?.inactivityTimeoutMs).toBe(9_000);
    expect(handlerEntry(timed, 'peek')?.inactivityTimeoutMs).toBe(30_000);

    const untimed = restate.actor({ name: 'Untimed', handlers: { run: async () => 'ok' } });
    expect(handlerEntry(untimed, 'run')?.inactivityTimeoutMs).toBeUndefined();
  });
});
