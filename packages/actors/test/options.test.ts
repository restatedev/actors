// An actor's SDK options, resolved as the SDK resolves them for the
// same definition: the definition is bound to an SDK endpoint, and what the
// SDK's build makes of each handler (its execution options, its input and
// output serdes, its discovery) is what the actor's attempts run with.
// What runs with them on the wire is in packages/e2e/test/options.test.ts.
import { describe, expect, it } from 'vitest';
import * as sdk from '@restatedev/restate-sdk';
import * as restate from '../src/index.ts';
import { handlerEntry, invoke } from '../src/actor.ts';
import { fakeHost } from './support.ts';

/** What the SDK's build makes of handler `handler` of `definition`, on an endpoint with `defaults`. */
function sdkResolution(definition: { name: string }, handler: string, defaults: sdk.DefaultServiceOptions = {}) {
  const endpoint = sdk.endpoint().defaultServiceOptions(defaults).bind(definition) as unknown as {
    builder: {
      build(): {
        components: Map<
          string,
          {
            handlers: Map<string, { executionOptions: Record<string, unknown> }>;
            serdeMatching(name: string): unknown;
          }
        >;
        discoveryMetadata: {
          services: { handlers: { name: string; inactivityTimeout?: number }[]; inactivityTimeout?: number }[];
        };
      };
    };
  };
  const built = endpoint.builder.build();
  const component = built.components.get(definition.name)!;
  const execution = component.handlers.get(handler)!.executionOptions;
  const service = built.discoveryMetadata.services[0]!;
  const discovered = service.handlers.find((h) => h.name === handler)!;
  return {
    defaultSerde: execution.defaultSerde,
    inputSerde: component.serdeMatching(`${handler}/input`),
    outputSerde: component.serdeMatching(`${handler}/output`),
    asTerminalError: execution.asTerminalError,
    hooks: execution.hooks ?? [],
    inactivityTimeoutMs: discovered.inactivityTimeout ?? service.inactivityTimeout,
  };
}

/** What an actor's attempt of `handler` runs with, on an endpoint with `defaults`. */
function ours(definition: object, handler: string, defaults: sdk.DefaultServiceOptions = {}) {
  const entry = handlerEntry(definition, handler, defaults)!;
  return {
    defaultSerde: entry.defaultSerde,
    inputSerde: entry.inputSerde,
    outputSerde: entry.outputSerde,
    asTerminalError: entry.asTerminalError,
    hooks: entry.hooks,
    inactivityTimeoutMs: entry.inactivityTimeoutMs,
  };
}

const terminal = () => new sdk.TerminalError('mapped');
const otherTerminal = () => new sdk.TerminalError('other');
const hook: sdk.HooksProvider = () => ({});
const otherHook: sdk.HooksProvider = () => ({});
const thirdHook: sdk.HooksProvider = () => ({});

const optioned = restate.actor({
  name: 'Optioned',
  handlers: {
    plain: async () => 'ok',
    own: {
      handler: async () => 'ok',
      serde: sdk.serde.binary,
      input: sdk.serde.json,
      asTerminalError: otherTerminal,
      hooks: [otherHook],
      inactivityTimeout: { seconds: 9 },
    },
    output: { handler: async () => 'ok', output: sdk.serde.json },
  },
  views: { look: async () => 'ok' },
  options: {
    serde: sdk.serde.binary,
    asTerminalError: terminal,
    hooks: [hook],
    inactivityTimeout: { seconds: 30 },
  },
});
const bare = restate.actor({
  name: 'Bare',
  handlers: { plain: async () => 'ok' },
  views: { look: async () => 'ok' },
});

describe('an actor resolves its SDK options as the SDK does for the same definition', () => {
  it('[S-4] for a handler with none, one with its own, one with an output serde and a view, of an actor with options and of one without', () => {
    for (const [what, definition, handler] of [
      ['an actor with options, a handler with none', optioned, 'plain'],
      ['an actor with options, a handler with its own', optioned, 'own'],
      ['an actor with options, a handler with an output serde', optioned, 'output'],
      ['an actor with options, a view', optioned, 'look'],
      ['an actor without options', bare, 'plain'],
    ] as const) {
      expect({ what, ...ours(definition, handler) }).toEqual({ what, ...sdkResolution(definition, handler) });
    }
  });

  it("[S-4][S-9] on an endpoint with default service options, under the actor's and the handler's own", () => {
    const defaults: sdk.DefaultServiceOptions = {
      serde: sdk.serde.binary,
      asTerminalError: terminal,
      hooks: [thirdHook],
      inactivityTimeout: { seconds: 12 },
    };
    for (const [definition, handler] of [
      [bare, 'plain'],
      [bare, 'look'],
      [optioned, 'plain'],
      [optioned, 'own'],
    ] as const) {
      expect(ours(definition, handler, defaults)).toEqual(sdkResolution(definition, handler, defaults));
    }
    // Not vacuous: the defaults reach an actor that sets nothing.
    expect(ours(bare, 'plain', defaults)).toMatchObject({
      defaultSerde: sdk.serde.binary,
      inactivityTimeoutMs: 12_000,
    });
  });
});

describe('the SDK options an actor refuses', () => {
  it("[S-4] state, enableLazyState, onJournalMismatchErrors and explicitCancellation: on a handler, a view or the actor when it is defined, and in the endpoint's default service options once an actor is bound", () => {
    for (const option of [
      { state: { preload: true } },
      { enableLazyState: true },
      { onJournalMismatchErrors: 'fail' },
      { explicitCancellation: true },
      { explicitCancellation: false },
    ]) {
      const name = Object.keys(option)[0]!;
      expect(() =>
        restate.actor({
          name: 'Refused',
          handlers: { h: { handler: async () => 'ok', ...(option as object) } },
        }),
      ).toThrow(new RegExp(`Refused\\.h: .*${name}`));
      expect(() =>
        restate.actor({
          name: 'Refused',
          views: { v: { handler: async () => 'ok', ...(option as object) } },
        }),
      ).toThrow(new RegExp(`Refused\\.v: .*${name}`));
      expect(() =>
        restate.actor({ name: 'Refused', handlers: { h: async () => 'ok' }, options: option as never }),
      ).toThrow(new RegExp(`Refused: .*${name}`));
      const endpoint = restate
        .endpoint()
        .defaultServiceOptions(option as never)
        .bind(bare);
      expect(() => endpoint.handler()).toThrow(new RegExp(`default service options: .*${name}`));
    }
  });
});

describe("a typed client's calls and sends to a handler that declares no serde", () => {
  /** Served by the SDK, with no serde of its own: its callers' `serde` decides. */
  const callee = sdk.object({
    name: 'Callee',
    handlers: { take: async (_ctx: sdk.ObjectContext, _bytes: Uint8Array) => {} },
  });
  const caller = restate.actor({
    name: 'Caller',
    handlers: {
      inherits: async (ctx) => {
        await ctx.rpc(callee, 'k').take(Uint8Array.of(1, 2, 3));
        ctx.send(callee, 'k').take(Uint8Array.of(1, 2, 3));
      },
      own: {
        serde: sdk.serde.json,
        handler: async (ctx) => {
          await ctx.rpc(callee, 'k').take(Uint8Array.of(1, 2, 3));
          ctx.send(callee, 'k').take(Uint8Array.of(1, 2, 3));
          await ctx.db.transaction(async (tx) => tx.send(callee, 'k').take(Uint8Array.of(1, 2, 3)));
        },
      },
    },
    options: { serde: sdk.serde.binary },
  });

  /** The bytes each call and send of an attempt of `handler` carries. */
  async function carried(handler: string): Promise<number[][]> {
    const host = fakeHost({ map: new Map(), service: 'Caller' });
    const bytes: number[][] = [];
    const record = (c: { parameter: unknown; inputSerde?: sdk.Serde<unknown> }) =>
      bytes.push([...(c.inputSerde ?? sdk.serde.binary).serialize(c.parameter)]);
    await invoke(caller, handler, {
      ...host,
      call: (c) => (record(c), Object.assign(Promise.resolve(null), { invocationId: Promise.resolve('inv_1') })),
      send: (s) => void record(s),
    });
    return bytes;
  }

  it("[S-4] use the calling handler's serde, else its actor's, as the SDK's clients do", async () => {
    // `inherits` sets none, and its actor sets binary: the bytes as they are.
    expect(await carried('inherits')).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
    // `own` sets JSON, over its actor's binary.
    const json = [...new TextEncoder().encode(JSON.stringify(Uint8Array.of(1, 2, 3)))];
    expect(await carried('own')).toEqual([json, json, json]);
  });
});
