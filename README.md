# Actors on Restate

> [!NOTE]
> **Developer preview.** Actors are new, and their API can still change from one release to the next. Try them,
> build with them, and [tell us what you find](https://github.com/restatedev/actors/issues).

![An actor: calls to a key wait in a queue in front of it while one handler at a time holds the key and reads and writes that key's SQL database](docs/images/actor.svg)

An _actor_ runs your code on [Restate](https://restate.dev) with a queue in front of it and a database inside
it, one of each for every key (`alice`, `bob`, …). It is an actor in the virtual-actor sense: every key is an
instance of it, there is no create or destroy, and Restate runs it when a call arrives.

- **Sequential.** Calls to a key's handlers wait in a queue and run one at a time.
- **Exclusive.** A handler holds its key for the whole call, so nothing else writes to that key while it runs. Views
  can run alongside it at any time and read what is committed.
- **A local database.** `ctx.db` is the key's own SQL database, stored in Restate with the actor, so there is no
  database server to run.
- **Stable ids and retries.** Every call has an id (`ctx.invocation.id`) that stays the same no matter how many times
  Restate retries it, so a handler can record what it has already done.
- **Attempts and suspensions.** Restate runs a call in attempts without replay. After a crash or an error, the next
  attempt runs the handler again from its first line against what the database has committed, so you write handlers to
  be safe to run again. While waiting on another service, a call can suspend without holding a process; its next
  attempt starts when the answer arrives.

This repository has two libraries:

- **[`@restatedev/actors`](packages/actors/README.md)**: the Restate TypeScript SDK plus `restate.actor`.
- **[`@restatedev/agents`](packages/agents/README.md)**: agent frameworks on an actor — pi, LangGraph, and
  OpenCode. The framework keeps its storage in the key's database; each turn survives a crash and stops on cancellation.

Actors run on Restate's explicit recovery protocol, so they need the
`ghcr.io/restatedev/restate:1.8.2-actors` image. See [Getting started](#getting-started) to run it.

## An actor

This example keeps notes per user ([`basic/notes.ts`](packages/examples/basic/notes.ts)):

```ts
import * as restate from '@restatedev/actors';

const notes = restate.actor({
  name: 'notes',
  // Creates each key's database. Each statement runs once per key; append new ones later as needed.
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, note: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [note]);
    },
  },
  views: {
    /** A view only reads, so it can run while `add` is writing. */
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map(({ text }) => text);
    },
  },
});

await restate.serve(notes);
```

## Getting started

Requires Node 24 and Docker. Copy the template and start it:

```sh
npx degit restatedev/actors/packages/template#v0.16.0 wallet
cd wallet
npm install
node src/01_actor.ts
```

Start Restate:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
```

Register the service and call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/wallet/alice/hello         # "Hello, alice!"
```

The template is [a tutorial](packages/template/README.md): each lesson adds one idea.

### With a coding agent

Paste this into your coding agent. It scaffolds a project and builds a small notes app; change the description of the
app to build something else:

```text
Build a small notes app with Restate actors (@restatedev/actors), in a new folder called notes.

First read, in https://github.com/restatedev/actors (branch main): README.md, docs/start/mental-model.md,
docs/start/first-actor.md, docs/actors/database.md and docs/actors/retries.md. docs/README.md lists the other
pages; read the one a question is about before guessing.

Scaffold the project as docs/start/first-actor.md does: npm, one TypeScript file, Node 24. The app is one actor,
`notes`, with a key per user: handlers to add a note and to remove one, and a view that lists the user's notes.

Keep to the model:
- Each key of an actor has its own SQL database, ctx.db. It is the key's only state: keep nothing in memory
  between calls.
- Nothing is journaled or replayed. After a failure the handler runs again from its first line against what the
  database has committed, so write every handler to be safe to run again.
- Changes that belong together go in one ctx.db.transaction, and a message that must follow them is its tx.send.
- Call other services with ctx.rpc and an idempotency key. Put slow work of your own in ctx.working.
- Reads that should not wait for a running handler are views.

Then start Restate from its image, register the app, add two notes for alice with curl, list them, and show me the
output.
```

## In Restate's UI

Restate's UI at <http://localhost:9070> shows each invocation and its attempts, including the handler's spans
(`ctx.span`), commits, calls, and sends. In this example
([`basic/orders.ts`](packages/examples/basic/orders.ts)), a handler of the `orders` actor records an order, reserves
stock by calling another actor, charges a card in `ctx.working`, books a courier by calling a service that
waits on a durable timer, and commits the payment along with a send that ships the order later:

![The timeline of an invocation of orders/place with one attempt: the record, reserve, charge, courier, and confirm spans on a time axis, with the calls to stock/reserve and courier/book, the commits, and the send of orders/ship](docs/images/ui-steps-timeline.png)

When an attempt fails, Restate runs the handler again from its first line against what the database has committed. In
this invocation of the same handler, the payment provider fails the first attempt after the handler commits the order,
and the process is killed during the charge on the second attempt. Both retries find the order already recorded, and
because the reserve call has an idempotency key, it matches the first call and gets its result. The third attempt
returns. The example's top comment shows how to make its attempts fail this way (`FLAKY`):

![The timeline of an invocation of orders/place with three attempts: attempt 1 committed the order and failed in its charge span with "payment provider unavailable", attempt 2 failed when its process was killed during the charge, and attempt 3 ran every span, committed, sent orders/ship, and succeeded](docs/images/ui-retries-timeline.png)

## pi on an actor

Install `@restatedev/agents` with `@restatedev/actors` and pi's packages ([pi](docs/integrations/pi.md#install)):

```sh
npm install @restatedev/agents @restatedev/actors @earendil-works/pi-durable@~1.8.0 @earendil-works/pi-ai@~1.8.0 @earendil-works/chord@~1.8.0
```

Pass pi's models, agent, and tools to `ask` and `messages` from `@restatedev/agents/pi` to run a pi turn per invocation
and read its history ([`basic/pi.ts`](packages/examples/basic/pi.ts)):

```ts
const model = { provider: 'openai', modelId: 'gpt-6-sol' };
const pi = (ctx: restate.ActorContext) => ({ models, agent: { model }, tools: [transfer(ctx)] });

chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
```

In Restate's UI, each model request and tool call of a turn is a span of its own, beside pi's commits. Here a turn of
an agent with a scripted model makes a model request, runs a tool that calls another actor, makes a second
request, runs two tools at once, and makes a last request:

![The timeline of an invocation of planner/chat with one attempt: the spans model scripted/planner, tool check_stock with its call to stock/count, model scripted/planner, tool quote and tool reserve side by side, and model scripted/planner again, after pi's first commits](docs/images/ui-pi-turn-timeline.png)

## LangGraph on an actor

Install `@restatedev/agents` with `@restatedev/actors` and LangGraph's packages
([LangGraph](docs/integrations/langgraph.md#install)):

```sh
npm install @restatedev/agents @restatedev/actors @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Compile your graph once with `SqlCheckpointSaver` from `@restatedev/agents/langgraph`, run turns with `ask` (tools read
`ctx` via `actorContext(config)`), and read the thread in a view with `messages`
([`basic/langgraph.ts`](packages/examples/basic/langgraph.ts)):

```ts
const tools = [transfer];
const modelWithTools = model.bindTools(tools);
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }) => ({ messages: [await modelWithTools.invoke(thread)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

chat: (ctx, message: string) => ask(ctx, app, message),
history: async (ctx) =>
  (await messages(ctx.db)).flatMap((m) => {
    if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
    // The tools' results are left out.
    if (!AIMessage.isInstance(m)) return [];
    const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
    // One that only calls tools often has no text: its calls are its rows.
    if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
    return rows;
  }),
```

In Restate's UI, each node's run, model request, and tool call of a turn is a span of its own, beside LangGraph's
commits of each step. Here the same turn as above, on LangGraph:

![The timeline of an invocation of planner/chat with one attempt: the spans node model and model scripted/planner, node tools and tool check_stock with its call to stock/count, node model again, node tools with tool quote and tool reserve side by side, and a last node model, each node with its commits](docs/images/ui-langgraph-turn-timeline.png)

## OpenCode on an actor

Install `@restatedev/agents` with `@restatedev/actors` and OpenCode's packages, at exactly these versions
([OpenCode](docs/integrations/opencode.md#install)):

```sh
npm install @restatedev/agents @restatedev/actors @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 effect@4.1.0 zod
```

Configure `OpenCodeOptions` once, run turns with `ask`, and read the session's history with `messages`
([`basic/opencode.ts`](packages/examples/basic/opencode.ts)):

```ts
const options: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [transfer(ctx)],
};

chat: (ctx, message: string) => ask(ctx, options, message),
history: async (ctx) =>
  (await messages(ctx, options)).flatMap((m) => {
    if (m.type === 'user') return [{ role: 'user', text: m.text }];
    if (m.type !== 'assistant') return [];
    const text = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
    const rows = m.content.flatMap((part) =>
      part.type === 'tool' ? [{ role: 'tool call', text: part.name }] : [],
    );
    if (text !== '') rows.unshift({ role: 'assistant', text });
    return rows;
  }),
```

OpenCode keeps each key's session in a separate `opencode` database beside `ctx.db`, with host config and instruction
discovery turned off, and records each model step and tool call as a span in Restate's UI.

## Documentation

[`docs/`](docs/README.md) is one book, read on GitHub: start with
[the mental model](docs/start/mental-model.md) and [your first actor](docs/start/first-actor.md), then go
to the chapter your question is about (actors, agents, integrations, applications, architecture, reference).
[The specification](docs/semantics.md) has every rule for handlers, views and turns, with the tests that cover them.

- [The tutorial](packages/template/README.md): builds a wallet one idea per file, from an actor with one
  handler to a pi assistant.
- Package references: [`@restatedev/actors`](packages/actors/README.md), its
  [storage addon](packages/actors/native/README.md), and [`@restatedev/agents`](packages/agents/README.md), plus
  [the examples](packages/examples/README.md).

## Repository

This is a pnpm workspace with five packages, each with its own README, plus a per-platform package for the addon in
`packages/actors/npm`:

- [`packages/actors`](packages/actors/README.md): `@restatedev/actors`, with the Rust addon in
  [`native/`](packages/actors/native/README.md).
- [`packages/agents`](packages/agents/README.md): `@restatedev/agents`.
- [`packages/template`](packages/template/README.md): the tutorial.
- [`packages/examples`](packages/examples/README.md): examples, each a file you can run with Node.
- [`packages/e2e`](packages/e2e/README.md): tests against a real Restate server, as well as tests of the packages as a
  user installs them.

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to build, test, package, and release the repository, including
running tests against a real Restate server (`pnpm test` runs all unit tests without a Restate server).
