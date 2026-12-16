import type { HarnessOptions } from '@earendil-works/pi-durable';
import * as restate from '@restatedev/actors';
import { unwrapContext } from '@restatedev/actors/internal';

export type TelemetryContext = NonNullable<HarnessOptions['telemetry']>;
type TelemetrySpan = Parameters<Parameters<TelemetryContext['startSpan']>[1]>[0];
type SpanOptions = Parameters<TelemetryContext['startSpan']>[0];

const ABORTED = 'aborted';
const DETAIL_LIMIT = 1000;
const isModelSpan = (name: string) => name === 'pi.ai.request' || name === 'pi.ai.poll';

/**
 * Telemetry adapter that observes pi's model requests and tool calls as Restate
 * spans, keeps each model request alive in `ctx.working`, and composes with any
 * caller-supplied `inner` telemetry context (preserving metrics and propagation).
 */
export function createTelemetry(
  rawCtx: restate.ActorContext,
  signal: AbortSignal = rawCtx.invocation.cancelSignal,
  inner?: TelemetryContext,
): TelemetryContext {
  const ctx = unwrapContext(rawCtx);
  const unwrapped = new WeakMap<TelemetryContext, TelemetryContext>();
  const unwrap = (context: TelemetryContext): TelemetryContext => unwrapped.get(context) ?? context;

  const open = (name: string) => {
    const done = Promise.withResolvers<void>();
    ctx.span(name, () => done.promise).catch(() => undefined);
    return done;
  };

  const wrapPropagation = (
    propagation: TelemetryContext['propagation'],
  ): TelemetryContext['propagation'] | undefined =>
    propagation === undefined
      ? undefined
      : {
          inject: (context) => propagation.inject(unwrap(context)),
          extract: (carrier) => wrapContext(propagation.extract(carrier)),
        };

  const unwrapOptions = (options: SpanOptions): SpanOptions =>
    options.links === undefined
      ? options
      : { ...options, links: options.links.map((link) => ({ ...link, context: unwrap(link.context) })) };

  const noopSpan: TelemetrySpan = {
    startSpan: (options, callback) => run(undefined, options, callback),
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
  };

  const wrapSpan = (parent: TelemetrySpan): TelemetrySpan => {
    const propagation = wrapPropagation(parent.propagation);
    const wrapped: TelemetrySpan = {
      ...(parent.metrics !== undefined ? { metrics: parent.metrics } : {}),
      ...(propagation !== undefined ? { propagation } : {}),
      startSpan: (options, callback) => run(parent, options, callback),
      addLink: (link) => parent.addLink({ ...link, context: unwrap(link.context) }),
      addEvent: (name, attrs) => parent.addEvent(name, attrs),
      setAttributes: (attrs) => parent.setAttributes(attrs),
      setStatus: (status) => parent.setStatus(status),
    };
    unwrapped.set(wrapped, parent);
    return wrapped;
  };

  const wrapContext = (target: TelemetryContext | undefined): TelemetryContext => {
    if (target === undefined) {
      return { startSpan: (options, callback) => run(undefined, options, callback) };
    }
    const propagation = wrapPropagation(target.propagation);
    const wrapped: TelemetryContext = {
      ...(target.metrics !== undefined ? { metrics: target.metrics } : {}),
      ...(propagation !== undefined ? { propagation } : {}),
      startSpan: (options, callback) => run(target, options, callback),
    };
    unwrapped.set(wrapped, target);
    return wrapped;
  };

  const run = async <T>(
    target: { startSpan: TelemetryContext['startSpan'] } | undefined,
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> => {
    const attrs = options.attributes;
    const isModel = isModelSpan(options.name);
    const isTool = options.name === 'pi.durable.phase' && attrs?.['task.name'] === 'pi.tool' && attrs?.kind === 'run';

    if (!isModel && !isTool) {
      return target ? target.startSpan(unwrapOptions(options), (span) => callback(wrapSpan(span))) : callback(noopSpan);
    }

    const body = async (span: TelemetrySpan): Promise<T> => {
      let done = isModel ? open(`model ${String(attrs?.provider)}/${String(attrs?.model)}`) : undefined;
      let failure: string | undefined;
      const wrappedParent = wrapSpan(span);
      const observed: TelemetrySpan = {
        ...wrappedParent,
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
      unwrapped.set(observed, span);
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
    const execute = (): Promise<T> => (target ? target.startSpan(unwrapOptions(options), body) : body(noopSpan));

    return isModel ? ctx.working(execute) : execute();
  };

  return wrapContext(inner);
}
