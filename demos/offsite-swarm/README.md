# Agent swarm: 40 agents plan the Lisbon offsite

A demo of agent swarms on Restate actors (`@restatedev/actors` and `@restatedev/agents` from npm, started from the
[template](https://github.com/restatedev/actors/tree/main/packages/template)).

A coordinator agent gets one request: _plan the team offsite in Lisbon, 40 people, €60,000_. It briefs an agent for
each attendee, all at once. Each attendee's agent books a flight, a hotel and an activity, racing the others for
limited places, and asks a manager when it wants business class. You can kill the process at any point.

**An agent is an actor:** an address (its key), a mailbox (its turns, one at a time) and private memory (its own SQL
database, holding its pi conversation). The rest of the world is actors too: a hotel or an activity is a key with a
fixed number of places, and the budget is a key with one ledger. Each key has one writer at a time, so forty agents
racing for twelve kayak places end up with exactly twelve bookings, and there are no locks in the code.

## Run it

Node 24 and Docker. Four terminals, from this directory:

```sh
npm install
npm run swarm          # 1. the actors, on port 9080
npm run dashboard      # 2. the dashboard, on http://localhost:3000
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors                                   # 3. Restate
npm run register       # 4. tell Restate where the swarm is (again after each code change)
```

On a host without IPv6, give Restate IPv4 addresses: add
`-e RESTATE_BIND_ADDRESS=0.0.0.0:5122 -e RESTATE_INGRESS__BIND_ADDRESS=0.0.0.0:8080 -e RESTATE_ADMIN__BIND_ADDRESS=0.0.0.0:9070`
to the `docker run`.

Open <http://localhost:3000> and press **Plan the offsite**. Each run has its own id (`?run=lisbon-…`, **New run**
for a fresh one): every key is prefixed with it, so a run starts from empty databases without restarting Restate.

Without `MODEL`, the agents run on a scripted model ([`src/scripted.ts`](src/scripted.ts)): no key, no network, and
each answer takes a few seconds (`THINK_MS`, default 4000). With a real model:

```sh
MODEL=anthropic/claude-sonnet-5-5 ANTHROPIC_API_KEY=… npm run swarm
MODEL=openai/gpt-6-sol OPENAI_API_KEY=… npm run swarm      # COORDINATOR_MODEL to give the coordinator another
```

## The script

| Beat | Do                                            | On screen                                                                                                                                                                                            | What it shows                                                                                                                                 |
| ---- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **Plan the offsite**                          | The coordinator thinks, then 40 tiles turn blue at once                                                                                                                                              | One agent per key, each with its own database, started by one tool call                                                                       |
| 2    | Wait                                          | Tiles flash amber as agents book; Hotel Alfama and the kayak tour fill up and show FULL; the feed shows agents taking their next choice                                                              | One writer at a time per key: 12 of 12 kayak places, never 13                                                                                 |
| 3    | `npm run kill` (a `kill -9`), mid-swarm       | A red banner; the tiles freeze; the two approvals stay on screen                                                                                                                                     | Nothing was in memory that matters                                                                                                            |
| 4    | `npm run swarm`                               | The tiles carry on where they were; **sent again after a crash** counts the model requests the kill cut off, **completed ones sent again** stays at 0; bookings charged ends at exactly 120 (3 × 40) | Recovery without replay: each agent resumes from its database; each booking's call has an idempotency key, so the retry gets the first result |
| 5    | **Approve** Rosa, **Reject** Gabe             | Rosa books business; Gabe's agent books economy                                                                                                                                                      | A tool waiting for a person: the agent's invocation suspended, holding no process, and survived the kill                                      |
| 6    | Wait                                          | The coordinator reports: 40 of 40 booked, hotels, activities, spend                                                                                                                                  | The coordinator suspended on 40 calls and resumed with their answers                                                                          |
| 7    | Open the Restate UI (<http://localhost:9070>) | An attendee's invocation: model spans, tool spans, calls to `inventory` and `budget`, commits, and its attempts before and after the kill                                                            | Observability for free                                                                                                                        |
| 8    | Show the code                                 | [`attendee.ts`](src/attendee.ts), [`coordinator.ts`](src/coordinator.ts), [`world.ts`](src/world.ts)                                                                                                 | About 450 lines with comments, for agents and world                                                                                           |

## The code

| File                                                                             | What                                                                                                                                                                                   |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/coordinator.ts`](src/coordinator.ts)                                       | The coordinator agent (key `lisbon-…`). Its tool `brief_attendees` calls 40 attendee agents at once and waits for all of them, outside `ctx.working`, so it can suspend                |
| [`src/attendee.ts`](src/attendee.ts)                                             | An attendee's agent (key `lisbon-…:ana`): pi with three tools, `book_flight`, `book_hotel`, `join_activity`, each call keyed by `${ctx.key}:${callId}`                                 |
| [`src/world.ts`](src/world.ts)                                                   | `inventory` (a key per hotel or activity, with its places), `budget` (the ledger), `approvals` (a workflow per manager decision) and `board` (what the agents post, for the dashboard) |
| [`src/roster.ts`](src/roster.ts)                                                 | The 40 attendees and what they want, the fares, the hotels and activities                                                                                                              |
| [`src/scripted.ts`](src/scripted.ts), [`src/model.ts`](src/model.ts)             | The scripted model, and the switch to a real one                                                                                                                                       |
| [`src/dashboard.ts`](src/dashboard.ts), [`public/index.html`](public/index.html) | The dashboard: its own process, reading the actors' views through Restate                                                                                                              |

Only calls flow down: coordinator → attendees → inventory, budget and approvals. Nothing calls back up, since a
waiting caller holds its key and a call back would wait behind it. Status goes up to the board by send.

## What to know

- **Model requests cut off by the kill are sent again.** pi stores every completed model reply in the agent's
  database, so the retried turn asks only for the replies it never got. The dashboard counts both kinds (from
  `model-requests.log`, which the scripted model writes).
- **No Stop button yet.** Cancelling the coordinator while it is suspended does not cancel the attendees' calls
  (`docs/agents/limits.md`): a Stop would cancel each attendee's invocation itself.
- **Status, not steering.** An agent cannot be redirected mid-turn: cancel it, or send it a new message after its
  turn.
- The scripted model is deterministic in what it books, not in who wins a race: which twelve get the kayak tour
  changes from run to run.
