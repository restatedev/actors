// Actors without a Restate server: their definition, their
// contexts, transactions with sends, and the types users write against.
import assert from 'node:assert/strict';
import * as restate from '@restatedev/actors';
import { contextOf, invoke, runWithContext, unwrapContext } from '@restatedev/actors/internal';
import { expectTypeOf, test } from 'vitest';
import { fakeHost, type Made, memoryDatabase, sqlAttempt } from './support.ts';

const balanceOf = async (db: restate.DatabaseReader) =>
  (await db.get<{ balance: number }>('SELECT coalesce(sum(amount), 0) AS balance FROM entries'))?.balance ?? 0;

// Lesson 08: a handler that refers to its own actor.
const account = restate.actor({
  name: 'account',
  schema: ['CREATE TABLE entries (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)'],
  handlers: {
    deposit: async (ctx, { id, amount }: { id: string; amount: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO entries (id, amount) VALUES (?, ?)', [id, amount]);
      return balanceOf(ctx.db);
    },
    transfer: (ctx, { to, amount }: { to: string; amount: number }) =>
      ctx.db.transaction(async (tx) => {
        const id = ctx.invocation.id;
        if ((await tx.get('SELECT 1 FROM entries WHERE id = ?', [id])) === undefined) {
          if ((await balanceOf(tx)) < amount) throw new restate.TerminalError('Insufficient funds');
          await tx.execute('INSERT INTO entries (id, amount) VALUES (?, ?)', [id, -amount]);
          tx.send(account, to).deposit({ id, amount });
        }
        return balanceOf(tx);
      }),
    failing: {
      description: 'Rolls back.',
      handler: async (ctx) =>
        ctx.db.transaction(async (tx) => {
          await tx.execute("INSERT INTO entries (id, amount) VALUES ('x', 1)");
          tx.send(account, 'other').deposit({ id: 'x', amount: 1 });
          throw new restate.TerminalError('no');
        }),
    },
    expire: async (ctx) => {
      ctx.send(account, ctx.key, { delay: 1000, idempotencyKey: 'e' }).balance();
    },
  },
  views: {
    balance: async (ctx) => balanceOf(ctx.db),
    contexts: async (ctx) => Object.keys(ctx).toSorted(),
    // A Stop button: it cancels the invocation it is given, beside the handler that runs.
    stop: async (ctx, invocationId: string) => ctx.cancel(invocationId),
  },
});

test('[S-31] a handler commits, and its transaction sends once it committed', async () => {
  const map = new Map<string, Uint8Array>();
  const sends: Made[] = [];
  const ctx = (id: string) => fakeHost({ map, service: 'account', key: 'alice', id, sends });
  assert.equal(await invoke(account, 'deposit', ctx('d1'), { id: 'd1', amount: 10 }), 10);
  assert.equal(await invoke(account, 'transfer', ctx('t1'), { to: 'bob', amount: 4 }), 6);
  assert.deepEqual(sends, [
    {
      service: 'account',
      method: 'deposit',
      key: 'bob',
      parameter: { id: 't1', amount: 4 },
    },
  ]);

  // A new attempt of the same transfer finds it committed: it moves nothing.
  assert.equal(await invoke(account, 'transfer', ctx('t1'), { to: 'bob', amount: 4 }), 6);
  assert.equal(sends.length, 1);
  assert.equal(await invoke(account, 'balance', ctx('v1')), 6);
});

test('[S-31] a transaction that rolls back sends nothing', async () => {
  const map = new Map<string, Uint8Array>();
  const sends: Made[] = [];
  await assert.rejects(invoke(account, 'failing', fakeHost({ map, service: 'account', sends })), /no/);
  assert.deepEqual(sends, []);
  assert.equal(await invoke(account, 'balance', fakeHost({ map, service: 'account' })), 0);
});

test('a send takes its options with the target, and a no-input handler none', async () => {
  const sends: Made[] = [];
  await invoke(account, 'expire', fakeHost({ map: new Map(), service: 'account', key: 'alice', sends }));
  assert.deepEqual(sends, [
    { service: 'account', method: 'balance', key: 'alice', parameter: undefined, idempotencyKey: 'e', delay: 1000 },
  ]);
});

test('[S-5] a context has key, invocation, db, rpc, send, cancel, working, span and invocationOf; a view has key, invocation (without storage or signal), db (reads only), rpc and cancel', async () => {
  const map = new Map<string, Uint8Array>();
  assert.deepEqual(await invoke(account, 'contexts', fakeHost({ map, service: 'account' })), [
    'cancel',
    'db',
    'invocation',
    'key',
    'rpc',
  ]);
  const seen = restate.actor({
    name: 'seen',
    handlers: {
      keys: async (ctx) => ({
        ctx: Object.keys(ctx).toSorted(),
        invocation: Object.keys(ctx.invocation).toSorted(),
        db: Object.keys(ctx.db).toSorted(),
      }),
    },
    views: {
      viewKeys: async (ctx) => ({
        invocation: Object.keys(ctx.invocation).toSorted(),
        db: Object.keys(ctx.db).toSorted(),
      }),
    },
  });
  const sharedInvocationKeys = [
    'abortSignal',
    'attempt',
    'attemptHeaders',
    'body',
    'cancelSignal',
    'headers',
    'id',
    'idempotencyKey',
    'limitKey',
    'scope',
    'target',
  ];
  assert.deepEqual(await invoke(seen, 'keys', fakeHost({ map, service: 'seen' })), {
    ctx: ['cancel', 'db', 'invocation', 'invocationOf', 'key', 'rpc', 'send', 'span', 'working'],
    invocation: [...sharedInvocationKeys, 'signal', 'storage'].toSorted(),
    db: ['execute', 'get', 'query', 'transaction', 'values'],
  });
  assert.deepEqual(await invoke(seen, 'viewKeys', fakeHost({ map, service: 'seen' })), {
    invocation: sharedInvocationKeys,
    db: ['get', 'query', 'values'],
  });
});

test("a handler's context is frozen", () => {
  assert.ok(Object.isFrozen(sqlAttempt({ map: new Map() }).ctx));
});

test('[S-36] a view cancels an invocation by its id, as given', async () => {
  // One that is no id is the VM's to refuse, with a TerminalError (400): see packages/e2e/test/protocol.test.ts.
  const cancels: string[] = [];
  const id = 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl';
  await invoke(account, 'stop', fakeHost({ map: new Map(), service: 'account', cancels }), id);
  assert.deepEqual(cancels, [id]);
});

test('a view of a key never written reads empty tables', async () => {
  assert.equal(await invoke(account, 'balance', fakeHost({ map: new Map(), service: 'account', key: 'new' })), 0);
});

test('[S-29] calls: typed, with options with the target; and literal', async () => {
  const calls: Made[] = [];
  const caller = restate.actor({
    name: 'caller',
    handlers: {
      call: async (ctx) => {
        const balance = await ctx.rpc(account, 'bob', { idempotencyKey: `${ctx.invocation.id}:balance` }).balance();
        const literal = await ctx.rpc<number>({ service: 'account', key: 'bob', handler: 'balance' });
        return [balance, literal];
      },
    },
  });
  const ctx = fakeHost({ map: new Map(), service: 'caller', id: 'c1', calls, answer: () => 5 });
  // A client is no thenable: awaited, it is itself, and calls nothing.
  const awaited = restate.actor({
    name: 'awaited',
    handlers: { client: async (c) => typeof (await Promise.resolve(c.rpc(account, 'bob'))).balance },
  });
  assert.equal(await invoke(awaited, 'client', fakeHost({ map: new Map(), service: 'awaited', calls })), 'function');
  assert.deepEqual(calls, []);
  assert.deepEqual(await invoke(caller, 'call', ctx), [5, 5]);
  assert.deepEqual(calls, [
    { service: 'account', method: 'balance', key: 'bob', parameter: undefined, idempotencyKey: 'c1:balance' },
    { service: 'account', method: 'balance', key: 'bob', parameter: undefined },
  ]);
});

test('[S-44] cancelSignal is an option of a call, typed or literal; a send takes none: its type refuses it', async () => {
  const calls: Made[] = [];
  const sends: Made[] = [];
  const caller = restate.actor({
    name: 'caller',
    handlers: {
      call: async (ctx) => {
        await ctx.rpc(account, 'bob', { cancelSignal: false }).balance();
        await ctx.rpc<number>({ service: 'account', key: 'bob', handler: 'balance', cancelSignal: false });
        await ctx.rpc(account, 'bob').balance();
        // @ts-expect-error a send takes no cancelSignal
        ctx.send(account, 'bob', { cancelSignal: false }).balance();
        // @ts-expect-error nor a literal one
        ctx.send({ service: 'account', key: 'bob', handler: 'balance', cancelSignal: false });
      },
    },
  });
  await invoke(caller, 'call', fakeHost({ map: new Map(), service: 'caller', calls, sends, answer: () => 5 }));
  const balance = { service: 'account', method: 'balance', key: 'bob', parameter: undefined };
  assert.deepEqual(calls, [{ ...balance, cancelSignal: false }, { ...balance, cancelSignal: false }, balance]);
  assert.deepEqual(sends, [balance, balance]);
});

test('an actor, object or workflow needs its key, a service has none', async () => {
  const pricing = restate.service({
    name: 'pricing',
    handlers: { quote: async (_ctx: restate.Context, sku: string) => sku.length },
  });
  const wrong = restate.actor({
    name: 'wrong',
    handlers: {
      noKey: async (ctx) => (ctx.rpc as (target: unknown) => unknown)(account),
      key: async (ctx) => (ctx.rpc as (target: unknown, key: string) => unknown)(pricing, 'k'),
    },
  });
  await assert.rejects(
    invoke(wrong, 'noKey', fakeHost({ map: new Map(), service: 'wrong' })),
    (error: Error) =>
      error instanceof restate.TerminalError && /account takes a key: call it with its key/.test(error.message),
  );
  await assert.rejects(
    invoke(wrong, 'key', fakeHost({ map: new Map(), service: 'wrong' })),
    (error: Error) =>
      error instanceof restate.TerminalError && /pricing is a service: call it without a key/.test(error.message),
  );
});

test("a definition refuses state options, which are the actor's own", () => {
  for (const options of [{ state: { preload: true } }, { enableLazyState: false }]) {
    assert.throws(
      () => restate.actor({ name: 'preloads', handlers: { a: async () => 1 }, options }),
      /sets its state options itself/,
    );
  }
});

test('a definition refuses a name of both kinds, and SDK handlers', () => {
  assert.throws(
    () => restate.actor({ name: 'twice', handlers: { a: async () => 1 }, views: { a: async () => 2 } }),
    /a is a handler and a view/,
  );
  assert.throws(
    () =>
      restate.actor({
        name: 'sdk',
        handlers: { a: restate.handlers.object.exclusive(async () => 1) as never },
      }),
    /sdk\.a is an SDK handler/,
  );
});

test('types: contexts are inferred, clients typed by the definition', () => {
  const pricing = restate.service({
    name: 'pricing',
    handlers: { quote: async (_ctx: restate.Context, sku: string) => sku.length },
  });
  restate.actor({
    name: 'typed',
    handlers: {
      plain: async (ctx, text: string) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
        expectTypeOf(ctx.invocation).toEqualTypeOf<restate.Invocation>();
        // @ts-expect-error ctx.request is removed
        void ctx.request;
        // @ts-expect-error ctx.stoppable is removed
        void ctx.stoppable;
        // @ts-expect-error ctx.suspendable is removed
        void ctx.suspendable;
        // @ts-expect-error extraArgs is not on ctx.invocation
        void ctx.invocation.extraArgs;
        // @ts-expect-error attemptCompletedSignal is not on ctx.invocation
        void ctx.invocation.attemptCompletedSignal;
        expectTypeOf(ctx.rpc(account, 'k').deposit).toEqualTypeOf<
          (input: { id: string; amount: number }) => Promise<number>
        >();
        expectTypeOf(ctx.rpc(account, 'k').balance).toEqualTypeOf<() => Promise<number>>();
        expectTypeOf(ctx.rpc(pricing).quote).toEqualTypeOf<(sku: string) => Promise<number>>();
        expectTypeOf(ctx.send(account, 'k', { delay: 5 }).deposit).toEqualTypeOf<
          (input: { id: string; amount: number }) => void
        >();
        // @ts-expect-error a wrong input
        void ctx.rpc(account, 'k').deposit('x');
        return text;
      },
      withOptions: {
        input: restate.serde.json,
        handler: async (ctx, n: number) => {
          expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
          return n;
        },
      },
    },
    views: {
      read: async (ctx) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ViewContext>();
        expectTypeOf(ctx.invocation).toEqualTypeOf<restate.ViewInvocation>();
        expectTypeOf(ctx.db).toEqualTypeOf<restate.DatabaseReader>();
        // @ts-expect-error a view has no sends
        void ctx.send;
        // @ts-expect-error nor writes
        void ctx.db.execute;
        // @ts-expect-error nor request
        void ctx.request;
        // @ts-expect-error nor working
        void ctx.working;
        // @ts-expect-error nor invocation storage
        void ctx.invocation.storage;
        // @ts-expect-error nor invocation signal
        void ctx.invocation.signal;
        // @ts-expect-error nor invocationOf
        void ctx.invocationOf;
      },
    },
  });
});

test("types: an entry's input types its handler's parameter; the clients keep each entry's function", () => {
  type Deposit = { amount: number; note?: string };
  const deposit: restate.Serde<Deposit> = restate.serde.json;
  const bank = restate.actor({
    name: 'bank',
    handlers: {
      deposit: {
        input: deposit,
        handler: async (ctx, { amount, note }) => {
          expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
          expectTypeOf(amount).toEqualTypeOf<number>();
          expectTypeOf(note).toEqualTypeOf<string | undefined>();
          return amount;
        },
      },
      inputLast: {
        handler: async (_ctx, d) => {
          expectTypeOf(d).toEqualTypeOf<Deposit>();
          return d.note;
        },
        input: deposit,
      },
      method: {
        input: deposit,
        async handler(ctx, d) {
          expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
          expectTypeOf(d).toEqualTypeOf<Deposit>();
        },
      },
      plain: async (ctx, n: number) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
        return n;
      },
      none: async (ctx) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
      },
      noInput: {
        description: 'Annotated, as a plain function.',
        handler: async (ctx, n: number) => {
          expectTypeOf(ctx).toEqualTypeOf<restate.ActorContext>();
          return n;
        },
      },
      bytes: {
        input: restate.serde.binary,
        handler: async (_ctx, b) => {
          expectTypeOf(b).toEqualTypeOf<Uint8Array>();
          return b.length;
        },
      },
      annotatedBytes: { input: restate.serde.binary, handler: async (_ctx, b: Uint8Array) => b },
    },
    views: {
      peek: {
        input: deposit,
        handler: async (ctx, d) => {
          expectTypeOf(ctx).toEqualTypeOf<restate.ViewContext>();
          expectTypeOf(d).toEqualTypeOf<Deposit>();
          return d.amount;
        },
      },
    },
  });
  restate.actor({
    name: 'contradicted',
    handlers: {
      // @ts-expect-error an annotation that contradicts `input`
      contradicts: { input: deposit, handler: async (_ctx, s: string) => s },
    },
    views: {
      // @ts-expect-error in a view too
      wrong: { input: deposit, handler: async (_ctx, n: number) => n },
    },
  });
  restate.actor({
    name: 'teller',
    handlers: {
      clients: async (ctx) => {
        const rpc = ctx.rpc(bank, 'k');
        expectTypeOf(rpc.deposit).toEqualTypeOf<(input: Deposit) => Promise<number>>();
        expectTypeOf(rpc.inputLast).toEqualTypeOf<(input: Deposit) => Promise<string | undefined>>();
        expectTypeOf(rpc.method).toEqualTypeOf<(input: Deposit) => Promise<void>>();
        expectTypeOf(rpc.plain).toEqualTypeOf<(n: number) => Promise<number>>();
        expectTypeOf(rpc.none).toEqualTypeOf<() => Promise<void>>();
        expectTypeOf(rpc.noInput).toEqualTypeOf<(n: number) => Promise<number>>();
        expectTypeOf(rpc.bytes).toEqualTypeOf<(input: Uint8Array) => Promise<number>>();
        expectTypeOf(rpc.annotatedBytes).toEqualTypeOf<(b: Uint8Array) => Promise<Uint8Array>>();
        expectTypeOf(rpc.peek).toEqualTypeOf<(input: Deposit) => Promise<number>>();
        expectTypeOf(ctx.send(bank, 'k').deposit).toEqualTypeOf<(input: Deposit) => void>();
        // @ts-expect-error a wrong input
        void rpc.deposit({ amount: '1' });
      },
    },
  });
});

test("[S-5][S-34] a view's write fails, rather than vanish", async () => {
  const writer = restate.actor({
    name: 'writer',
    schema: ['CREATE TABLE items (v TEXT)'],
    views: { writing: async (ctx) => ctx.db.query("INSERT INTO items VALUES ('z') RETURNING v") },
  });
  await assert.rejects(
    invoke(writer, 'writing', fakeHost({ map: new Map(), service: 'writer' })),
    (error: Error) => error instanceof restate.TerminalError && /query_only/.test(error.message),
  );
});

test("[S-41][S-42][S-43] on an attempt not served by Restate, ctx.invocation's storage, signals and sends throw a TerminalError", async () => {
  const waiting = restate.actor({
    name: 'waiting',
    handlers: {
      stored: async (ctx) => ctx.invocation.storage.get('next'),
      signalled: async (ctx) => ctx.invocation.signal('go').readAt(0),
      sent: async (ctx) => ctx.invocationOf('inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl').signal('go').resolve(1),
    },
  });
  for (const handler of ['stored', 'signalled', 'sent']) {
    await assert.rejects(
      invoke(waiting, handler, fakeHost({ map: new Map(), service: 'waiting' })),
      (error: Error) =>
        error instanceof restate.TerminalError && /need an attempt served by Restate/.test(error.message),
    );
  }
});

test("calls: a typed one takes its handler's serdes; a literal one JSON, or those it is given", async () => {
  const bytes = restate.object({
    name: 'bytes',
    handlers: {
      echo: restate.handlers.object.exclusive(
        { input: restate.serde.binary, output: restate.serde.binary },
        async (_ctx: restate.ObjectContext, b: Uint8Array) => b,
      ),
    },
  });
  const made: restate.GenericCall<unknown, unknown>[] = [];
  const host = {
    ...fakeHost({ map: new Map(), service: 'caller' }),
    call: (call: restate.GenericCall<unknown, unknown>) => {
      made.push(call);
      return Object.assign(Promise.resolve(null), { invocationId: Promise.resolve('inv') });
    },
  };
  const ctx = contextOf(host, memoryDatabase());
  await ctx.rpc(bytes, 'b').echo(new Uint8Array([1]));
  await ctx.rpc({ service: 'bytes', key: 'b', handler: 'echo', input: 'x' });
  await ctx.rpc({ service: 'bytes', key: 'b', handler: 'echo', input: 'y', inputSerde: restate.serde.binary });
  assert.deepEqual(
    made.map((c) => [c.inputSerde, c.outputSerde]),
    [
      [restate.serde.binary, restate.serde.binary],
      [restate.serde.json, restate.serde.json],
      [restate.serde.binary, restate.serde.json],
    ],
  );
});

test('restate.ctx resolves to the active handler context across awaits and concurrent keys, and refuses views or outside calls', async () => {
  assert.throws(() => restate.ctx.key, /only available inside an actor handler/);

  const aliceIn = Promise.withResolvers<void>();
  const bobIn = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readKey = async () => {
    const before = restate.ctx.key;
    if (before === 'alice') aliceIn.resolve();
    else bobIn.resolve();
    await release.promise;
    return `${before}:${restate.ctx.key}:${restate.ctx.invocation.id}`;
  };

  const ambient = restate.actor({
    name: 'ambient',
    handlers: {
      who: async () => readKey(),
    },
    views: {
      whoView: async () => restate.ctx.key,
    },
  });

  const alice = invoke(ambient, 'who', fakeHost({ map: new Map(), service: 'ambient', key: 'alice', id: 'inv-a' }));
  const bob = invoke(ambient, 'who', fakeHost({ map: new Map(), service: 'ambient', key: 'bob', id: 'inv-b' }));
  await Promise.all([aliceIn.promise, bobIn.promise]);
  release.resolve();
  assert.deepEqual(await Promise.all([alice, bob]), ['alice:alice:inv-a', 'bob:bob:inv-b']);

  await assert.rejects(
    invoke(ambient, 'whoView', fakeHost({ map: new Map(), service: 'ambient', key: 'alice' })),
    /not a view/,
  );
});

test("[S-45] a listener of cancelSignal sees restate.ctx as its attempt's, also when the cancellation comes from outside the handler", async () => {
  const started = Promise.withResolvers<void>();
  const listening = restate.actor({
    name: 'listening',
    handlers: {
      wait: async (ctx) => {
        const heard = new Promise<string>((resolve) =>
          ctx.invocation.cancelSignal.addEventListener('abort', () =>
            resolve(`${restate.ctx.key}:${restate.ctx.invocation.id}`),
          ),
        );
        started.resolve();
        return heard;
      },
    },
  });
  const host = fakeHost({ map: new Map(), service: 'listening', key: 'alice', id: 'inv-a' });
  const answer = invoke(listening, 'wait', host);
  await started.promise;
  host.stop.cancel();
  assert.equal(await answer, 'alice:inv-a');
});

test('[S-46] restate.ctx throws a TerminalError in a view, and a plain Error outside a handler', async () => {
  const peeking = restate.actor({ name: 'peeking', views: { key: async () => restate.ctx.key } });
  const failure = await invoke(peeking, 'key', fakeHost({ map: new Map(), service: 'peeking' })).catch((e) => e);
  assert.ok(failure instanceof restate.TerminalError);
  assert.match(failure.message, /not a view/);
  assert.throws(
    () => restate.ctx.key,
    (error) => error instanceof Error && !(error instanceof restate.TerminalError),
  );
});

test('runWithContext and unwrapContext handle ambient restate.ctx without recursion', async () => {
  assert.throws(() => runWithContext(restate.ctx, () => restate.ctx.key), /only available inside an actor handler/);
  assert.throws(() => unwrapContext(restate.ctx), /only available inside an actor handler/);

  const nested = restate.actor({
    name: 'nested',
    handlers: {
      check: async (ctx) => {
        const unwrapped = unwrapContext(restate.ctx);
        const inside = await runWithContext(restate.ctx, async () => {
          await Promise.resolve();
          return `${restate.ctx.key}:${restate.ctx.invocation.id}`;
        });
        return { same: unwrapped === ctx, inside };
      },
    },
    views: {
      checkView: async () => runWithContext(restate.ctx, () => restate.ctx.key),
    },
  });

  const result = await invoke(nested, 'check', fakeHost({ map: new Map(), service: 'nested', key: 'k1', id: 'inv-1' }));
  assert.deepEqual(result, { same: true, inside: 'k1:inv-1' });

  await assert.rejects(
    invoke(nested, 'checkView', fakeHost({ map: new Map(), service: 'nested', key: 'k1' })),
    /not a view/,
  );
});
