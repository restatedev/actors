// The cancel signal, cancellation state and keep-alive count of one attempt.
// Used by AttemptDriver (driver.ts) and test attempts (test/support.ts).
import { CancelledError } from '@restatedev/restate-sdk';

export class Stop {
  readonly #controller = new AbortController();
  readonly #onAlive: (() => void) | undefined;
  #cancelled = false;
  #pending = false;
  #over: Error | undefined;
  #alive = 0;
  /**
   * Runs `fn`, which aborts a signal: in the attempt's context once actor.ts sets it, so a listener sees the attempt's
   * `restate.ctx`.
   */
  inAttempt: <T>(fn: () => T) => T = (fn) => fn();

  /** `onAlive` is called when the keep-alive count goes from 0 to 1. */
  constructor(onAlive?: () => void) {
    this.#onAlive = onAlive;
  }

  /** How many `working` calls and waiting database calls keep the attempt alive. */
  get alive(): number {
    return this.#alive;
  }

  /** `ctx.invocation.cancelSignal`: aborts on cancellation, or on attempt end if first. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Whether a cancellation has arrived at this attempt. */
  get cancelled(): boolean {
    return this.#cancelled;
  }

  /** The error the attempt ended with, set before `cancelSignal`'s listeners run (S-12). */
  get over(): Error | undefined {
    return this.#over;
  }

  /** Restate cancelled the invocation. `failedAnAwait` says the driver already rejected a pending wait on Restate. */
  cancel(failedAnAwait = false): void {
    if (this.#controller.signal.aborted) return;
    this.#cancelled = true;
    this.#pending = !failedAnAwait;
    this.inAttempt(() => this.#controller.abort(new CancelledError()));
  }

  /** The attempt ended with `reason`. Any pending wait rejection is dropped. */
  end(reason: Error): void {
    this.#over ??= reason;
    this.#pending = false;
    this.inAttempt(() => this.#controller.abort(reason));
  }

  /** Whether a cancellation is pending for the next `ctx.rpc` or signal read; if so, consumes it. */
  take(): boolean {
    if (!this.#pending) return false;
    this.#pending = false;
    return true;
  }

  /** Run `fn`, keeping the attempt alive while it runs, and settle as `fn` does. */
  async working<T>(fn: () => T | Promise<T>): Promise<T> {
    this.#alive++;
    if (this.#alive === 1) this.#onAlive?.();
    try {
      return await fn();
    } finally {
      this.#alive--;
    }
  }
}
