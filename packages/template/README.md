# Tutorial: a wallet, from a database to an assistant

In this tutorial you build one application step by step: a wallet for every
user. It starts as an actor with one handler, gets its own SQL database,
learns to move money safely between wallets, and ends with an AI assistant
on pi that keeps its conversation in a database of its own and deposits into
your wallet.

Each lesson is one file that runs on its own: the wallet so far, trimmed to
what the lesson needs, plus one new idea. The comment at the top of each file
explains the idea, and lists the commands to try it.

## Before you start

You need Node 24 or later and Docker. This directory is a project of its
own: copy it, and install it with npm.

```sh
npx degit restatedev/actors/packages/template#v0.19.0 wallet
cd wallet
npm install
```

In a checkout of this repository, run `pnpm install && pnpm build` at its
root instead, as for the examples: the lessons then run against the
repository's own packages.

Then, from the project's directory, run a lesson, start Restate, and tell
Restate where the lesson is:

```sh
node src/01_actor.ts                                                            # the lesson, on port 9080
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080   # tell Restate where it is
curl localhost:8080/wallet/alice/hello
```

Restate runs from the runtime's image that serves actors
([getting started](https://github.com/restatedev/actors/blob/main/docs/start/first-actor.md#run-it)).
It runs in Docker, so it reaches the lesson at `host.docker.internal`.

To move on, stop the lesson, start the next one, and run the `register`
command again. Keep Restate running: the wallets you filled in one lesson are
still there in the next, just as a real application keeps its data across
releases.

Lesson 09 uses OpenAI's models, with your API key in `OPENAI_API_KEY`.

## Part 1 · A database per key

| Lesson                                 | You learn                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------- |
| [`01_actor.ts`](src/01_actor.ts)       | An actor: handlers that Restate calls by key                                |
| [`02_database.ts`](src/02_database.ts) | `ctx.db`: every wallet has its own SQL database; a zod schema for its input |
| [`03_views.ts`](src/03_views.ts)       | Views: reading the database while a handler is running                      |
| [`04_schema.ts`](src/04_schema.ts)     | Changing the tables of databases that already exist                         |

## Part 2 · Changes that happen once

| Lesson                                       | You learn                                                     |
| -------------------------------------------- | ------------------------------------------------------------- |
| [`05_transaction.ts`](src/05_transaction.ts) | Transactions: spending fails as a whole, leaving no trace     |
| [`06_retries.ts`](src/06_retries.ts)         | Retries run a handler again: an id makes a deposit count once |
| [`07_calls.ts`](src/07_calls.ts)             | Calling another actor, with an idempotency key                |
| [`08_sends.ts`](src/08_sends.ts)             | Transfers: a send that is delivered only if the debit commits |

## Part 3 · An assistant

| Lesson                     | You learn                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [`09_pi.ts`](src/09_pi.ts) | pi on an actor with `ask` and `transcript`: a conversation that survives a crash, and stops when cancelled |

## Tips

- Restate's UI, at <http://localhost:9070>, shows every request and what it
  did, including the retries of lesson 06.
- A request that fails keeps being retried after you move on, against
  whatever lesson serves port 9080 then. Cancel it in the UI if it gets in
  the way.
- To start over with empty wallets, stop Restate and start it again: the
  container keeps its data only while it runs (`docker run --rm`).

## With a coding agent

This project carries skills for coding agents, in `.claude/skills/`:
[`restate-actors`](.claude/skills/restate-actors/SKILL.md) for building
with actors, and [`restate-agents`](.claude/skills/restate-agents/SKILL.md)
for pi on an actor. An agent that does not read `.claude/skills` finds them
through [`AGENTS.md`](AGENTS.md).

## Next

- [`@restatedev/actors`](https://github.com/restatedev/actors/blob/main/packages/actors/README.md) covers everything the
  lessons use, in full, and [`@restatedev/agents`](https://github.com/restatedev/actors/blob/main/packages/agents/README.md) the
  integrations, pi's, LangGraph's and OpenCode's.
- [The examples](https://github.com/restatedev/actors/blob/main/packages/examples/README.md) put pi, LangGraph and OpenCode on an
  actor, with a tool that moves money in another actor.
