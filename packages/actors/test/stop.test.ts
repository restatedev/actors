// `Stop` (`src/stop.ts`) and `ctx.working`: keep-alive counting, `cancelSignal`
// and `abortSignal`, and how `ctx.working` settles.
import { describe, expect, it } from 'vitest';
import { CancelledError } from '@restatedev/restate-sdk';
import { Stop } from '../src/stop.ts';
import { sqlAttempt } from './support.ts';

describe("an attempt's keep-alive and signals", () => {
  it('[S-8] working scopes count while open, and tell the first one opening', async () => {
    let alive = 0;
    const stop = new Stop(() => alive++);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const a = stop.working(() => first.promise);
    const b = stop.working(() => second.promise);
    expect(stop.alive).toBe(2);
    expect(alive).toBe(1);
    second.resolve();
    await b;
    expect(stop.alive).toBe(1);
    first.resolve();
    await a;
    expect(stop.alive).toBe(0);
    await stop.working(() => undefined);
    expect(alive).toBe(2);
  });

  it('[S-8] ctx.working settles as its function does: resolves with its value through a cancellation, and rejects with its own error', async () => {
    const a = sqlAttempt({ map: new Map() });
    const value = await a.end(() =>
      a.ctx.working(async () => {
        expect(a.stop.alive).toBe(1);
        a.cancel();
        return 'kept';
      }),
    );
    expect(value).toBe('kept');
    expect(a.stop.alive).toBe(0);

    const stop = new Stop();
    const failure = new Error('the work failed');
    await expect(
      stop.working(async () => {
        expect(stop.alive).toBe(1);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(stop.alive).toBe(0);
  });

  it('[S-15] cancelSignal aborts once: with CancelledError at a cancellation, or with the attempt end if that comes first; abortSignal does not abort at a cancellation', () => {
    const a = sqlAttempt({ map: new Map() });
    a.cancel();
    expect(a.ctx.invocation.cancelSignal.aborted).toBe(true);
    expect(a.ctx.invocation.cancelSignal.reason).toBeInstanceOf(CancelledError);
    expect(a.ctx.invocation.abortSignal.aborted).toBe(false);
    // Ending the attempt afterwards aborts abortSignal and leaves cancelSignal's reason unchanged.
    a.abort();
    expect(a.ctx.invocation.abortSignal.aborted).toBe(true);
    expect(a.ctx.invocation.cancelSignal.reason).toBeInstanceOf(CancelledError);

    const stop = new Stop();
    const end = new Error('the attempt ended');
    stop.end(end);
    stop.cancel();
    expect(stop.signal.aborted).toBe(true);
    expect(stop.signal.reason).toBe(end);
    expect(stop.cancelled).toBe(false);
  });

  it('[S-12][S-15] when an attempt ends without a cancellation, cancelSignal fires before abortSignal with the same error', () => {
    const a = sqlAttempt({ map: new Map() });
    const order: string[] = [];
    a.ctx.invocation.cancelSignal.addEventListener('abort', () => order.push('cancel'));
    a.ctx.invocation.abortSignal.addEventListener('abort', () => order.push('abort'));
    a.abort();
    expect(order).toEqual(['cancel', 'abort']);
    expect(a.ctx.invocation.cancelSignal.reason).toBe(a.ctx.invocation.abortSignal.reason);
  });

  it('[S-18] cancel marks cancelled true immediately; pending wait rejection is set only when no wait was rejected, and cleared on take or end', () => {
    const rejected = new Stop();
    rejected.cancel(true);
    expect(rejected.cancelled).toBe(true);
    expect(rejected.take()).toBe(false);

    const idle = new Stop();
    idle.cancel(false);
    expect(idle.cancelled).toBe(true);
    expect(idle.take()).toBe(true);
    expect(idle.take()).toBe(false);

    const ended = new Stop();
    ended.cancel();
    ended.end(new Error('ended'));
    expect(ended.take()).toBe(false);
  });
});
