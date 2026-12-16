---
name: restate-agents
description: How to run an agent framework on a Restate actor with @restatedev/agents, here pi as src/09_pi.ts does (ask, messages, pi tools that call other actors, stopping a turn). Use it before writing or changing an assistant handler, a pi tool, or any code that imports @restatedev/agents.
---

# Agents on actors (pi)

A turn is a handler of an actor: the `restate-actors` skill's rules hold here too. Before guessing, read
[pi](https://github.com/restatedev/actors/blob/main/docs/integrations/pi.md), [turns](https://github.com/restatedev/actors/blob/main/docs/agents/turns.md), [tools](https://github.com/restatedev/actors/blob/main/docs/agents/tools.md),
[conversations](https://github.com/restatedev/actors/blob/main/docs/agents/conversations.md) or [known limits](https://github.com/restatedev/actors/blob/main/docs/agents/limits.md).

## What the integration does

- **A conversation per key**, in the key's database (pi's tables are `restate_pi_…`: name yours otherwise). One turn
  runs at a time per key, so a second message waits; in one handler, `await` each `ask` before the next.
- **A turn is one `ask`**, stored under a request id (by default `ctx.invocation.id`). A retry finds the message and
  resumes the run; a model reply pi stored is not requested again.
- `ask` keeps each model request alive in `ctx.working`. A cancellation stops the turn with `CancelledError`, and the
  conversation keeps the message with no reply. A model failure pi gives up on is a `TerminalError`.

## `pi()`, `ask`, `open`, and `messages`

`src/09_pi.ts` configures the assistant once at module scope with `pi(...)`, and its tools read `ctx` from pi's Chord
`context` via `actorContext(context)`:

```ts
const agent = pi({ models, agent: { model, instructions }, tools: [deposit] });

// Once per invocation: a retry finds this message again, by the request's id.
chat: { input: restate.serde.schema(Message), handler: (ctx, message) => agent.ask(ctx, message) },
// Read-only: it resumes no work, and asks no model. pi's system prompt and the tools' results are left out.
history: async (ctx) =>
  (await agent.messages(ctx)).flatMap((m) => {
    if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
    if (m.role !== 'assistant') return [];
    return m.content.flatMap((c) => {
      if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
      return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
    });
  }),
```

- `messages` runs in a handler, not a view (once pi's tables exist, opening pi's storage runs its migrations transaction), so it waits while a turn runs.
- `agent` (model, instructions) applies when a key's first `ask` creates the conversation, not to keys that chatted; use `await using session = await agent.open(ctx)` to call `root.configure(...)` or run multiple turns on one session.

## Tools (from `src/09_pi.ts`)

```ts
const deposit = defineTool({
  name: 'deposit',
  description: "Put an amount of money into the user's wallet.",
  parameters: obj({ amount: int({ minimum: 1 }) }),
  replay: 'safe',
  execute: async ({ amount }, { callId }, context) => {
    const ctx = actorContext(context);
    // The actor's key and the call id: the same in every invocation that runs or resumes this call.
    const id = `${ctx.key}:${callId}`;
    // Awaited outside ctx.working: Restate may suspend the invocation on the wallet call.
    const balance = await ctx
      .rpc(wallet, ctx.key, { idempotencyKey: id })
      .deposit({ id, amount, note: 'from the assistant' });
    return { output: [{ type: 'text', text: `deposited ${amount}; the balance is ${balance}` }] };
  },
});
```

- **A tool keys its call by `${ctx.key}:${callId}`, never `ctx.invocation.id`** (a handler's own calls use that): a
  run left by a killed invocation is finished in the next message's invocation, under the same call id.
- `replay: 'safe'` runs a call a crash cut off again, under the same call id; without it pi answers it as interrupted.
- **Slow work of a tool's own** (a `fetch`, a computation, a timer) goes in `ctx.working`, given the abort signal pi
  passes in `execute`'s third argument, as [`tools-work.ts`](https://github.com/restatedev/actors/blob/main/packages/examples/docs/tools-work.ts) does:

```ts
const text = await ctx.working(async () => {
  const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
  return (await page.text()).slice(0, LIMIT);
});
```

## A Stop button

A view runs beside the turn, so it can cancel it. Record each turn under its invocation id; cancel only a turn of
this key with no answer ([`turns-stop.ts`](https://github.com/restatedev/actors/blob/main/packages/examples/docs/turns-stop.ts)):

```ts
schema: ['CREATE TABLE turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)'],
handlers: {
  chat: {
    input: restate.serde.schema(Message),
    handler: async (ctx, message) => {
      // Under the invocation id, the same on every attempt: a retry finds the row, and a view sees it at once.
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.invocation.id, message]);
      const answer = await agent.ask(ctx, message);
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.invocation.id]);
      return answer;
    },
  },
},
views: {
  stop: async (ctx, id: string) => {
    const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
    if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
    ctx.cancel(id);
  },
},
```

The caller learns the turn's id by sending `chat` with `/send`. Keep `ask` ahead of any `ctx.rpc` in the handler: a
cancellation rejects that call (never `ctx.db`), and `ask` would not run to stop the turn.

## The request id

The default, `ctx.invocation.id`, makes a retry the same turn. An id from the caller,
`agent.ask(ctx, message, { requestId: id })`, makes a message sent twice one turn. A second `ask` in one invocation
needs its own id (`${ctx.invocation.id}:check`); never a random one.

## Other frameworks

- [LangGraph](https://github.com/restatedev/actors/blob/main/docs/integrations/langgraph.md): `ask(ctx, app, message)`
  on a graph compiled once with `SqlCheckpointSaver`; its `messages(ctx.db)` can be read in a view.
- [OpenCode](https://github.com/restatedev/actors/blob/main/docs/integrations/opencode.md): `ask(ctx, options, message)`
  with your tools in plugins, and its session in a database of its own beside `ctx.db`.
