# Actors on Restate

An _actor_ runs your code on [Restate](https://restate.dev) with a queue in front of it and a SQLite-compatible SQL
database inside it, one of each for every key (`alice`, `bob`, …). There is no create or destroy step and no database
server to run: Restate routes by key and runs the actor when an invocation arrives.

![An actor: calls to a key wait in a queue in front of it while one handler at a time holds the key and reads and writes that key's SQL database](docs/images/actor.svg)

- **Sequential.** Invocations of a key's handlers wait in a queue and run one at a time.
- **Exclusive handlers and concurrent views.** A handler holds its key for the whole call and is the only entry that
  writes; views run alongside it at any time and read what is committed.
- **A database per key.** `ctx.db` is the key's own SQLite-compatible database, stored in Restate with the actor's
  state.
- **Stable ids and suspension.** `ctx.invocation.id` stays the same across attempts so a handler can record what it has
  already done; while waiting on another service, an invocation can suspend without holding a process.

This repository has two libraries:

- **[`@restatedev/actors`](packages/actors/README.md):** the Restate TypeScript SDK plus `restate.actor`.
- **[`@restatedev/agents`](packages/agents/README.md):** agent frameworks on an actor — [pi](docs/integrations/pi.md),
  [LangGraph](docs/integrations/langgraph.md), and [OpenCode](docs/integrations/opencode.md) — storing each conversation
  in the key's database; each turn survives a crash and stops on cancellation.

> [!NOTE]
> **Developer preview.** Actors are new, and their API can still change from one release to the next. Try them,
> build with them, and [tell us what you find](https://github.com/restatedev/actors/issues).

## An actor

Define an actor with `restate.actor` and serve it with `restate.serve`. The smallest actor is a name and a handler:

```ts
import * as restate from '@restatedev/actors';

const greeter = restate.actor({
  name: 'greeter',
  handlers: {
    greet: async (ctx, greeting: string) => `${greeting}, ${ctx.key}!`,
  },
});

await restate.serve(greeter);
```

`restate.serve` listens on port 9080 (or `PORT`) and serves actors beside regular Restate services, virtual objects, and
workflows. You call the actor through Restate, by key:

```sh
curl localhost:8080/greeter/alice/greet --json '"Hello"'      # "Hello, alice!"
```

`ctx.key` is the key the request was sent to, and `greeter/bob` is another instance of the same actor.

Every key also has a database, `ctx.db`. An actor that uses it lists the statements that create its tables in `schema`.
This one keeps notes per user ([`basic/notes.ts`](packages/examples/basic/notes.ts)):

```ts
const notes = restate.actor({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, note: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [note]);
    },
  },
  views: {
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map(({ text }) => text);
    },
  },
});
```

- `schema` creates each key's tables in one transaction before its first handler statement runs. Each statement runs
  once per key; to change the tables later, append a statement.
- `add` is a handler: Restate runs one handler invocation per key at a time, and its statements commit to `ctx.db`.
- `list` is a view: it runs alongside `add` on a read-only snapshot of `ctx.db`.

## When an attempt fails

`add` above records no id, so a retry after its commit can store the note twice. A handler that must count once
records a stable id with its writes and passes an idempotency key to each call, so every retry produces the same result
([retries](docs/actors/retries.md)). Restate's UI at
<http://localhost:9070> shows each invocation and its attempts, including the handler's spans (`ctx.span`), commits,
calls, and sends.

In [`basic/orders.ts`](packages/examples/basic/orders.ts), a handler of the `orders` actor records an order, reserves
stock by calling another actor, and charges a card in `ctx.working`. It then books a courier by calling a service that
waits on a durable timer, and commits the payment with a send that ships the order later:

![The timeline of an invocation of orders/place with one attempt: the record, reserve, charge, courier, and confirm spans on a time axis, with the calls to stock/reserve and courier/book, the commits, and the send of orders/ship](docs/images/ui-steps-timeline.png)

When an attempt fails, Restate runs the handler again from its first line against what the database has committed. In
this invocation of the same handler, the payment provider fails the first attempt after the order commits, and the
process is killed during the charge on the second attempt (`FLAKY` in
[`basic/orders.ts`](packages/examples/basic/orders.ts)):

![The timeline of an invocation of orders/place with three attempts: attempt 1 committed the order and failed in its charge span with "payment provider unavailable", attempt 2 failed when its process was killed during the charge, and attempt 3 ran every span, committed, sent orders/ship, and succeeded](docs/images/ui-retries-timeline.png)

Both retries find the order already recorded, and because the reserve call has an idempotency key, it matches the first
call and gets its result. The third attempt returns.

## Getting started

Running an actor locally requires Node 24 and Docker, with the `ghcr.io/restatedev/restate:1.8.2-actors` image for
Restate's explicit recovery protocol. Copy the [wallet tutorial](packages/template/README.md) template and start its
first lesson:

```sh
npx degit restatedev/actors/packages/template#v0.19.0 wallet
cd wallet
npm install
node src/01_actor.ts
```

In a second terminal, start Restate:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
```

In a third terminal, register the deployment and call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/wallet/alice/hello         # "Hello, alice!"
```

Each lesson in [`packages/template`](packages/template/README.md) adds one idea to the wallet, from `ctx.db` and views
to transactions, retries, calls, sends, and a pi assistant. To start from an empty directory instead, follow
[your first actor](docs/start/first-actor.md).

### With a coding agent

Paste this prompt into your coding agent to scaffold a project and build a small `notes` app:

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

## Agents on an actor

Because an actor handler runs any async TypeScript without journal replay and gives each key its own SQL database, an
agent framework's loop runs directly inside a handler ([agents on actors](docs/agents/README.md)).
[`@restatedev/agents`](packages/agents/README.md) integrates [pi](docs/integrations/pi.md),
[LangGraph](docs/integrations/langgraph.md), and [OpenCode](docs/integrations/opencode.md) on the same model:

- **One conversation per key.** The framework keeps its state in the key's database, and Restate queues turns one at a
  time per key.
- **Retry-safe turns.** `ask` runs one turn under a request id (`ctx.invocation.id` by default), keeps model requests
  alive in `ctx.working`, and resumes or returns the stored answer on retry.
- **Cancellation and history.** Cancelling the invocation stops the in-flight model request or tool call; `transcript`
  reads plain `{ role, text }` history rows and `messages` reads the framework's native messages.

In [`basic/pi.ts`](packages/examples/basic/pi.ts), configure an agent once with `pi(...)` from `@restatedev/agents/pi`
and run a turn per invocation with `agent.ask`:

```ts
const agent = pi({
  model: 'openai/gpt-6-sol',
  tools: [bookRoomTool],
});

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => agent.ask(ctx, message),
  },
  views: {
    history: (ctx) => agent.transcript(ctx),
  },
});
```

In Restate's UI, each model request and tool call of a turn is a span of its own, beside pi's commits. Here a
turn with a scripted model makes a model request, runs a tool that calls another actor, makes a second request, runs two
tools at once, and makes a last request:

![The timeline of an invocation of planner/chat with one attempt: the spans model scripted/planner, tool check_stock with its call to stock/count, model scripted/planner, tool quote and tool reserve side by side, and model scripted/planner again, after pi's first commits](docs/images/ui-pi-turn-timeline.png)

Each framework is an optional peer dependency of `@restatedev/agents`
([choose an integration](docs/integrations/overview.md)):

| Integration   | Entry                          | State and configuration                                                                         | Guide and example                                                                                                 |
| ------------- | ------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **pi**        | `@restatedev/agents/pi`        | `ctx.db`; configure once with `pi({ model, tools })`; tools read `restate.ctx`                  | [pi](docs/integrations/pi.md#install), [`basic/pi.ts`](packages/examples/basic/pi.ts)                             |
| **LangGraph** | `@restatedev/agents/langgraph` | `ctx.db`; configure once with `langgraph(graph)`; tools read `restate.ctx`                      | [LangGraph](docs/integrations/langgraph.md#install), [`basic/langgraph.ts`](packages/examples/basic/langgraph.ts) |
| **OpenCode**  | `@restatedev/agents/opencode`  | `opencode` database beside `ctx.db`; configure once with `opencode({ config, model, plugins })` | [OpenCode](docs/integrations/opencode.md#install), [`basic/opencode.ts`](packages/examples/basic/opencode.ts)     |

Each reads its history (`transcript` / `messages`) in a view, which answers while a turn on the key runs, or in a
handler, which waits for that turn.

## Documentation

For the full guides behind these examples, [`docs/`](docs/README.md) is one book, read on GitHub. Start with
[the mental model](docs/start/mental-model.md) and [your first actor](docs/start/first-actor.md), then go to the chapter
your question is about (actors, agents, integrations, applications, architecture, reference).
[The specification](docs/semantics.md) has every rule for handlers, views, and turns, with the tests that cover them.

- [The tutorial](packages/template/README.md): builds a wallet one idea per file, from an actor with one handler to a pi
  assistant.
- Package references: [`@restatedev/actors`](packages/actors/README.md), its
  [storage addon](packages/actors/native/README.md), and [`@restatedev/agents`](packages/agents/README.md), plus
  [the examples](packages/examples/README.md).

## Repository

The documentation, examples, and libraries above live in a pnpm workspace with five packages, each with its own README,
plus a per-platform package for the addon in `packages/actors/npm`:

- [`packages/actors`](packages/actors/README.md): `@restatedev/actors`, with the Rust addon in
  [`native/`](packages/actors/native/README.md).
- [`packages/agents`](packages/agents/README.md): `@restatedev/agents`.
- [`packages/template`](packages/template/README.md): the tutorial.
- [`packages/examples`](packages/examples/README.md): examples, each a file you can run with Node.
- [`packages/e2e`](packages/e2e/README.md): tests against a real Restate server, as well as tests of the packages as a
  user installs them.

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to build, test, package, and release the repository, including running
tests against a real Restate server (`pnpm test` runs all unit tests without a Restate server).
