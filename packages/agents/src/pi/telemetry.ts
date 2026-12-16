import type { HarnessOptions } from '@earendil-works/pi-durable';
import * as restate from '@restatedev/actors';

export type TelemetryContext = NonNullable<HarnessOptions['telemetry']>;
type TelemetrySpan = Parameters<Parameters<TelemetryContext['startSpan']>[1]>[0];

const ABORTED = 'aborted';
const DETAIL_LIMIT = 1000;
const isModelSpan = (name: string) => name === 'pi.ai.request' || name === 'pi.ai.poll';

/**
 * Telemetry adapter that observes pi's model requests and tool calls as Restate
 * spans, keeps each model request alive in `ctx.working`, and composes with any
 * caller-supplied `inner` telemetry context.
 */
export function createTelemetry(
  ctx: restate.ActorContext,
  signal: AbortSignal = ctx.invocation.cancelSignal,
  inner?: TelemetryContext,
): TelemetryContext {
  const open = (name: string) => {
    const done = Promise.withResolvers<void>();
    ctx.span(name, () => done.promise).catch(() => undefined);
    return done;
  };
  const noopSpan: TelemetrySpan = {
    startSpan: (options, callback) => run(undefined, options, callback),
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
  };
  const wrap = (parent: TelemetrySpan): TelemetrySpan => ({
    startSpan: (options, callback) => run(parent, options, callback),
    addLink: (link) => parent.addLink(link),
    addEvent: (name, attrs) => parent.addEvent(name, attrs),
    setAttributes: (attrs) => parent.setAttributes(attrs),
    setStatus: (status) => parent.setStatus(status),
  });
  const run = async <T>(
    target: { startSpan: TelemetryContext['startSpan'] } | undefined,
    options: Parameters<TelemetryContext['startSpan']>[0],
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> => {
    const attrs = options.attributes;
    const isModel = isModelSpan(options.name);
    const isTool = options.name === 'pi.durable.phase' && attrs?.['task.name'] === 'pi.tool' && attrs?.kind === 'run';

    if (!isModel && !isTool) {
      return target ? target.startSpan(options, (span) => callback(wrap(span))) : callback(noopSpan);
    }

    const body = async (span: TelemetrySpan): Promise<T> => {
      let done = isModel ? open(`model ${String(attrs?.provider)}/${String(attrs?.model)}`) : undefined;
      let failure: string | undefined;
      const observed: TelemetrySpan = {
        ...wrap(span),
        setAttributes(next) {
          span.setAttributes(next);
          if (isTool && done === undefined && typeof next['tool.name'] === 'string') {
            done = open(`tool ${next['tool.name']}`);
          }
          if (next.stop === ABORTED || next.outcome === ABORTED) failure = ABORTED;
        },
        setStatus(status) {
          span.setStatus(status);
          if (status.status === 'error') failure = status.error?.message || status.error?.name || 'error';
        },
      };
      try {
        return await callback(observed);
      } catch (error) {
        if (failure === undefined) {
          failure = error instanceof Error ? error.message || error.name : String(error);
        }
        throw error;
      } finally {
        const cancelled = signal.aborted && signal.reason instanceof restate.CancelledError;
        if (cancelled) {
          done?.reject(new Error(ABORTED));
        } else if (!ctx.invocation.abortSignal.aborted) {
          if (failure === undefined) {
            done?.resolve();
          } else {
            const bounded = failure.length > DETAIL_LIMIT ? `${failure.slice(0, DETAIL_LIMIT)}…` : failure;
            done?.reject(new Error(bounded));
          }
        }
      }
    };
    const execute = (): Promise<T> => (target ? target.startSpan(options, body) : body(noopSpan));

    return isModel ? ctx.working(execute) : execute();
  };
  return {
    ...(inner?.metrics !== undefined ? { metrics: inner.metrics } : {}),
    startSpan: (options, callback) => run(inner, options, callback),
  };
}
