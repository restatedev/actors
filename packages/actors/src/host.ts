// What one attempt of an actor's handler runs on.
import type * as restate from '@restatedev/restate-sdk';
import type { Store } from './database.ts';
import type { AttemptDriver } from './driver.ts';
import type { ViewInvocation } from './actor.ts';
import type { Stop } from './stop.ts';
import type { Vm } from './vm.ts';

/** What one attempt runs on: the driver over its VM (handler.ts), or a test's fake (test/support.ts). */
export interface AttemptHost {
  readonly key: string;
  /** The invocation's metadata and signals (`abortSignal` aborts when the attempt ends). */
  readonly invocation: ViewInvocation;
  /** See stop.ts. */
  readonly stop: Stop;
  /** The addon reads and writes the actor's state on it. A test gives `store` instead. */
  readonly vm?: Vm;
  /** The actor's state in JavaScript, for an attempt without a VM (tests). */
  readonly store?: Store;
  /**
   * The attempt's driver, on the VM: spans, and what the protocol adds beyond
   * calls and sends (invocation state, signals). A test's has none.
   */
  readonly driver?: AttemptDriver;
  call(
    call: restate.GenericCall<unknown, unknown> & { cancelSignal?: boolean },
  ): Promise<unknown> & { invocationId: Promise<string> };
  send(send: restate.GenericSend<unknown>): void;
  cancel(invocationId: string): void;
}
