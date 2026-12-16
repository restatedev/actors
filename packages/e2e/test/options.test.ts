// An actor's SDK options at work against a real Restate server,
// set on the actor or as the endpoint's default service options rather than
// on each handler: `serde`, `asTerminalError`, and `hooks`
// (`packages/actors/test/options.test.ts` compares their resolution with the SDK's);
// and a handler's `input` declared with a schema.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as restate from '@restatedev/actors';
import { goAway } from '@restatedev/actors/internal';
import { attach, call, gate, isWaiting, open, outcomes, send, serve, server, skip, until } from './restate.ts';

/** An error the actor's `asTerminalError` maps to a TerminalError of code 422. */
class Mapped extends Error {}

/** What the actor's hook saw, in order: `before <id>`, `after <id>`, or `failed <id>: <error>`. */
const hooked: string[] = [];
const hook: restate.HooksProvider = ({ request }) => ({
  interceptor: {
    handler: async (next) => {
      hooked.push(`before ${request.id}`);
      try {
        await next();
        hooked.push(`after ${request.id}`);
      } catch (error) {
        hooked.push(`failed ${request.id}: ${(error as Error).message}`);
        throw error;
      }
    },
  },
});

/** Keys whose handler reached the point where the test acts. */
const ready = new Set<string>();

const optioned = restate.actor({
  name: 'Optioned',
  options: {
    serde: restate.serde.binary,
    asTerminalError: (error: unknown) =>
      error instanceof Mapped ? new restate.TerminalError('mapped', { errorCode: 422 }) : undefined,
    hooks: [hook],
  },
  handlers: {
    /** Its input as it came, and the bytes back. */
    echo: async (_ctx: restate.ActorContext, bytes: Uint8Array) => bytes.toReversed(),
    /** Throws what the actor's `asTerminalError` maps, on every attempt. Its input is JSON, as `send` sends it. */
    fails: {
      input: restate.serde.json,
      handler: async (ctx: restate.ActorContext) => {
        ready.add(`fails ${ctx.invocation.attempt}`);
        throw new Mapped('raw');
      },
    },
    /** Waits outside Restate on a gate the test holds, then answers. */
    waits: {
      input: restate.serde.json,
      handler: async (ctx: restate.ActorContext) => {
        await gate(`waits/${ctx.key}`);
        return Uint8Array.of(ctx.invocation.attempt);
      },
    },
  },
});

/** Its `serde` from the endpoint's default service options alone. */
const defaulted = restate.actor({
  name: 'Defaulted',
  handlers: { echo: async (_ctx: restate.ActorContext, bytes: Uint8Array) => bytes.toReversed() },
});

const Deposit = z.object({ amount: z.number().int().positive(), note: z.string().default('') });

/** The inputs `Validated`'s handler received, in order. */
const deposits: unknown[] = [];

const validated = restate.actor({
  name: 'Validated',
  handlers: {
    deposit: {
      input: restate.serde.schema(Deposit),
      handler: async (_ctx, deposit) => {
        deposits.push(deposit);
        return deposit;
      },
    },
  },
});

/** A call through the ingress with `bytes` as its body, and the bytes of its answer. */
async function callBytes(path: string, bytes: Uint8Array): Promise<{ status: number; bytes: number[] }> {
  if ('skip' in server) throw new Error(server.skip);
  const r = await fetch(`${server.ingress}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  });
  return { status: r.status, bytes: [...new Uint8Array(await r.arrayBuffer())] };
}

/** What invocation `id` ended with, or `undefined` if it has not ended within `ms`. */
async function attachWithin(id: string, ms: number) {
  return Promise.race([attach(id), sleep(ms).then(() => undefined)]);
}

describe.skipIf(skip)("an actor's options, against a Restate server", () => {
  const closing: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    closing.push((await serve([optioned, validated])).close);
    closing.push((await serve([defaulted], { defaults: { serde: restate.serde.binary } })).close);
  });
  afterAll(async () => {
    for (const close of closing) await close();
  });

  it("[S-4] the actor's serde decodes the input and encodes the output, as discovery declares", async () => {
    expect(await callBytes('Optioned/a/echo', Uint8Array.of(1, 2, 3))).toEqual({ status: 200, bytes: [3, 2, 1] });
  });

  it("[S-4] the endpoint's default serde does, for an actor that sets none", async () => {
    expect(await callBytes('Defaulted/a/echo', Uint8Array.of(4, 5))).toEqual({ status: 200, bytes: [5, 4] });
  });

  it("[S-33] the actor's asTerminalError ends the invocation with the TerminalError it maps to, on the first attempt", async () => {
    const id = await send('Optioned/b/fails');
    const ended = await attachWithin(id, 10_000);
    expect(ended).toMatchObject({ status: 422 });
    expect(ended?.text).toContain('mapped');
    expect([...ready].filter((r) => r.startsWith('fails'))).toEqual(['fails 1']);
  });

  it('[S-38] an input its schema refuses ends the invocation with a TerminalError of code 400 that names the fields, on the first attempt, and the handler does not run; one it accepts reaches the handler as the schema parsed it', async () => {
    expect(await call('Validated/a/deposit', { amount: 5 })).toMatchObject({
      status: 200,
      body: { amount: 5, note: '' },
    });
    expect(deposits).toEqual([{ amount: 5, note: '' }]);
    const id = await send('Validated/b/deposit', { amount: -1, note: 3 });
    const ended = await attachWithin(id, 10_000);
    expect(ended).toMatchObject({ status: 400 });
    expect(ended?.text).toContain('failed to deserialize the input: Standard schema validation failed');
    expect(ended?.text).toContain('(at /amount)');
    expect(ended?.text).toContain('(at /note)');
    expect(await outcomes(id)).toHaveLength(1);
    expect(deposits).toHaveLength(1);
  });

  it("[S-4] discovery declares the JSON schema of a handler's input", async () => {
    if ('skip' in server) return;
    const r = await fetch(`${server.admin}/services/Validated`);
    const { handlers } = (await r.json()) as { handlers: Record<string, unknown>[] };
    const deposit = handlers.find((h) => h.name === 'deposit');
    expect(deposit?.input_json_schema).toMatchObject({
      type: 'object',
      properties: { amount: { type: 'integer', exclusiveMinimum: 0 }, note: { type: 'string' } },
    });
  });

  it("[S-4] the actor's hooks wrap each attempt: the handler interceptor runs around the function", async () => {
    hooked.length = 0;
    expect((await callBytes('Optioned/d/echo', Uint8Array.of(9))).status).toBe(200);
    expect(hooked).toHaveLength(2);
    expect(hooked[0]).toMatch(/^before inv_/);
    expect(hooked[1]).toBe(hooked[0]!.replace('before', 'after'));
  });

  it("[S-4] a hook's handler interceptor and its next() reject with what ended the attempt, while the function runs on", async () => {
    hooked.length = 0;
    const id = await send('Optioned/e/waits');
    await until('the function waiting on its gate', () => isWaiting('waits/e'));
    // What a SIGTERM does: the attempt ends with a shutdown, and its function has not returned.
    expect(goAway()).toBe(1);
    await until('the hook', () => hooked.some((line) => line.startsWith('failed')));
    expect(hooked[0]).toBe(`before ${id}`);
    const failures = hooked.filter((line) => line.startsWith('failed'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(new RegExp(`^failed ${id}: Restate shut the attempt down`));
    open('waits/e');
    expect((await attach(id)).status).toBe(200);
  });
});
