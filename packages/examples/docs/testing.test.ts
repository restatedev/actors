// docs/applications/testing.md: an actor's handler, run attempt by attempt
// without Restate, over its state in memory.
// #region imports
import type * as restate from '@restatedev/actors';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/actors/internal';
import { expect, test } from 'vitest';
import { points } from './testing.ts';
// #endregion

// #region host
/** One attempt of invocation `id` on key `key` of `points`, over `state`, the actor's state. */
function attempt(state: Map<string, Uint8Array>, id: string, key = 'alice'): AttemptHost {
  const store: Store = {
    get: async (name) => state.get(name),
    set: (name, value) => void state.set(name, Uint8Array.from(value)),
    clear: (name) => void state.delete(name),
    sync: async () => {},
  };
  const stop = new Stop();
  const invocation = {
    id,
    target: { service: points.name, handler: 'award', key, toString: () => `${points.name}/${key}/award` },
    attempt: 1,
    headers: new Map(),
    attemptHeaders: new Map(),
    body: new Uint8Array(),
    idempotencyKey: undefined,
    scope: undefined,
    limitKey: undefined,
    abortSignal: new AbortController().signal,
    cancelSignal: stop.signal,
  } satisfies restate.ViewInvocation;
  return {
    key,
    invocation,
    stop,
    store,
    call: () => {
      throw new Error('this test makes no calls');
    },
    send: () => {},
    cancel: () => {},
  };
}
// #endregion

// #region test
test('an award counts once, however many attempts run it', async () => {
  const state = new Map<string, Uint8Array>();
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // A retry: the same invocation id, over the state the first attempt left.
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // Another invocation counts.
  expect(await invoke(points, 'award', attempt(state, 'inv_2'), 5)).toBe(15);
});
// #endregion
