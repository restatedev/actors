# SwarmCity2000: a task board and its agents build a city

A demo of agent swarms on Restate actors (`@restatedev/actors` and `@restatedev/agents` from npm, started from the
[template](https://github.com/restatedev/actors/tree/main/packages/template)).

A planner agent gets one goal: _build a browser city-builder with 16 kinds of buildings in production chains, and
settle its land_. It posts a task graph to a **task board**, and the board starts an agent for each task as soon as
the tasks it depends on are done. The game's tech tree is the task graph: the mill grinds the farm's wheat, so the
mill's coder starts once the farm is built and reviewed. Coders write and test a building in their own sandbox;
reviewers run the city's tests and send a building back when it breaks them. Meanwhile a surveyor splits the land
into **districts** (200 by default) and zones each by its ground: forestry by the woods, quarries on rock, wells on
the shore. It posts a builder and an inspector for every district, and each builder starts the moment the buildings
its zone needs are approved, so hundreds of agents work at once. An inspector sends a district back when a building
stands on the wrong ground. Last, an integrator runs the release check, waits for a person to approve, and deploys.
The dashboard is the city: on each district a 👷 builder places its buildings one at a time, each a tool call of its
own, and a 🕵️ inspector checks them; a close-up follows one district at a time. You can crash a few agents mid-turn
while the rest work on, watch Restate retry them in its UI, or kill the agents' whole process.

**An agent is an actor key.** `<run>:district:d42` is district 42's builder: an address, a mailbox (its turns, one
at a time), private memory (its own SQL database, holding its pi conversation) and its own sandbox. The board is a
key too, the only writer of the run's tasks, served by a process of its own. An agent sends the board its result and
waits for nothing; the board finds the tasks that just became ready and starts their agents with `tx.send`, in the
same transaction: a crash never starts an agent twice and never loses one.

## Run it

Node 24 and Docker. Five terminals, from this directory:

```sh
npm install
npm run board          # 1. the task board, on port 9081
npm run swarm          # 2. the agents, on port 9080
npm run dashboard      # 3. the dashboard, on http://localhost:3000
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors                                   # 4. Restate
npm run register       # 5. tell Restate where the board and the agents are (again after each code change)
```

On a host without IPv6, give Restate IPv4 addresses: add
`-e RESTATE_BIND_ADDRESS=0.0.0.0:5122 -e RESTATE_INGRESS__BIND_ADDRESS=0.0.0.0:8080 -e RESTATE_ADMIN__BIND_ADDRESS=0.0.0.0:9070`
to the `docker run`.

Open <http://localhost:3000>, pick how many districts to settle (or `?districts=500`), and press **Build the city**.
**Details** (`/board`) shows the same run as a task board, with its counters and what happened. At 200 districts a run starts about 450 agents, up to about 170 at once, and takes about
100 seconds; at 1000 it is 2,100 agents, up to about 750 at once, in about five minutes. Each run has its own id
(`?run=city-…`, **New run** for a fresh one): every key is prefixed with it, so a run starts from empty databases
without restarting Restate.

The agents are pi on `openai/gpt-6-sol`, but no model is called: a scripted model
([`src/scripted/model.ts`](src/scripted/model.ts)) answers as an OpenAI model would, with real tool calls, so the
files are really written, the tests really run and the reviews really pass or fail. Each answer takes a moment
(`THINK_MS`, default 2000; the agents that write the game the districts wait for think quicker, and the builders and
inspectors the city shows at the full pace). The code the agents write is in [`src/scripted/game/`](src/scripted/game): the script's
smelter forgets, on its first try, to check that the city has the ore and wood it spends, and the reviewer's test
catches it; about one builder in twenty puts its lumberjack, quarry, mine or well on plain grass, and the inspector
catches that. `REAL_MODEL=1 OPENAI_API_KEY=… npm run swarm` switches to the real model.

## The script

At 200 districts.

| Beat | Do                                                            | On screen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | What it shows                                                                                                              |
| ---- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1    | **Build the city**                                            | The planner breaks the goal into tasks, then a coder writes the game's engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A task graph on one key, and an agent per task                                                                             |
| 2    | Wait                                                          | The land appears. Along the bottom, the 16 buildings light up as coders write them and reviewers test them; the surveyor splits the land into 200 districts, which dim                                                                                                                                                                                                                                                                                                                                                                                                            | An agent that adds to the graph it is part of                                                                              |
| 3    | Wait                                                          | Districts open in waves, each as soon as the buildings of its zone are approved. On each, a 👷 builder walks in and places its buildings one at a time, then a 🕵️ inspector goes from building to building; approved districts turn solid. On the right, the close-up follows one district: its buildings, ticked off as they are placed, and what its agent is doing. Under it, **The swarm**: a tree of the agents, each under the one that posted its task (the planner, then the surveyor, whose builders and inspectors fill up as they work); **agents at work** passes 100 | Agents spawned when their task is ready, by a send that commits with the board's change; each building a durable tool call |
| 4    | **💥 Crash 10 agents**                                        | Ten districts get a red fence and their agents turn 😵, over the buildings they already placed. The close-up jumps to one, a builder halfway through: _Its builder crashed. Restate retries it in 12 s_, its placed buildings still ticked. **agents at work** drops by ten, **10 down** appears, a red note above the map says _10 agents down mid-turn; the other 141 work on_, and the tree's builders show 💥 10                                                                                                                                                              | One agent's failure is its own: each agent is a key with its own invocation                                                |
| 5    | **Its invocation in Restate ↗**, in the close-up              | The Restate UI, on that builder's invocation: **Backing off**, _the agent crashed_, and attempt 1's timeline: the `place` calls it made, and `set("pulled")`, the note that its sandbox has the volume                                                                                                                                                                                                                                                                                                                                                                            | Restate holds the agent's turn and retries it; nothing of ours keeps a queue                                               |
| 6    | Back to the city                                              | 8 to 16 seconds after the crash Restate retries each agent, one by one: ⚡ _Back on attempt 2: the 3 placed are kept, it goes on with building 4_. Then the note above the map: **All 10 crashed agents are back, each where it was**, with 0 tasks started twice and 0 completed model requests sent again                                                                                                                                                                                                                                                                       | Recovery without replay, agent by agent: each resumes from its database, with its conversation and its sandbox             |
| 7    | Reload the Restate UI's tab                                   | The same invocation, **Succeeded**: attempt 1 failed with _the agent crashed_, a retry, then attempt 2 with the `place` calls it had left, none of attempt 1's done again                                                                                                                                                                                                                                                                                                                                                                                                         | Observability for free: model spans, tool spans, attempts                                                                  |
| 8    | `npm run kill` (a `kill -9`), then `npm run swarm` (optional) | The agents' whole process (the board's stays up): the city turns grey (**The swarm's process is down**), then carries on: **Back up: every agent picked up where it was**                                                                                                                                                                                                                                                                                                                                                                                                         | Nothing was in memory that matters                                                                                         |
| 9    | Wait                                                          | About ten districts get a red ✖ on a building: an inspector found it on the wrong ground, and its builder walks back in with a 🔧 and moves it (the close-up follows one); the Smelter along the bottom turns red the same way while its coder fixes it                                                                                                                                                                                                                                                                                                                           | The board's graph changes at run time; the fix goes to the same key, an agent that remembers its work                      |
| 10   | Wait                                                          | The town centers come last; the integrator runs the release check over the whole land and the board asks **Release SwarmCity2000?**                                                                                                                                                                                                                                                                                                                                                                                                                                               | A task waiting for a person holds no process and survives a kill                                                           |
| 11   | **Approve the release**                                       | **SwarmCity2000 is live**: about 450 tasks done; **Open the game**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The end of the graph                                                                                                       |
| 12   | Open **Details**                                              | The same run as a task board: every task, the counters (model requests, those the kill cut off and sent again) and what happened                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The swarm, task by task                                                                                                    |
| 13   | Restate UI, **Actors**, `builder` / `<run>:district:d42`      | The agent's own database: its pi conversation, in tables of its own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | An agent is an actor key, with its own SQL database                                                                        |
| 14   | Show the code                                                 | [`board.ts`](src/board.ts), [`agents.ts`](src/agents.ts), [`tools.ts`](src/tools.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Under 700 lines with comments, for the board, the agents and their tools                                                   |

## The code

| File                                                                   | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/main.ts`](src/main.ts), [`src/board-main.ts`](src/board-main.ts) | The two deployments: the agents (and chaos) on port 9080, the board on port 9081. Kill the agents' process and the board keeps the graph and answers the dashboard                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [`src/board.ts`](src/board.ts)                                         | The task board (key: the run): the tasks, a `deps` table indexed by dependency, and each task's count of the dependencies it still waits on. A `Change` is one transaction: finishing a task counts down the tasks that wait on it (`release`) and starts those that reach zero (`start`). Agents send it their results (`plan`, `complete`, `review`, and `settle` for a turn that ended without finishing); a rejected review adds a fix for the agent that did the work (`sendBack`). Every row a change writes carries its `version`, and the view `changes` answers the rows changed since a version |
| [`src/agents.ts`](src/agents.ts)                                       | Seven actors, one per role (`planner`, `coder`, `reviewer`, `surveyor`, `builder`, `inspector`, `integrator`), each pi with its tools. An agent's key is `<run>:<task>`; a fix goes to the agent that did the work                                                                                                                                                                                                                                                                                                                                                                                        |
| [`src/tools.ts`](src/tools.ts)                                         | The agents' pi tools: `write_file`, `read_file`, `run` and a builder's `place` in the agent's sandbox, and `submit`, `verdict`, `post_tasks` and `deploy`, which send the board the result, each send keyed by `${ctx.key}:${callId}`                                                                                                                                                                                                                                                                                                                                                                     |
| [`src/sandbox.ts`](src/sandbox.ts)                                     | A sandbox per agent key and a volume per run, as local directories under `work/`, behind the interface a Modal sandbox will implement; [`src/runner.ts`](src/runner.ts) runs their commands, in a process of its own                                                                                                                                                                                                                                                                                                                                                                                      |
| [`src/chaos.ts`](src/chaos.ts)                                         | Chaos for the demo: crashes a few of a run's district agents mid-turn (`chaos/<run>/crash`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [`src/spec.ts`](src/spec.ts)                                           | The game's 16 buildings and what each takes from, and the task graph the planner posts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`src/scripted/`](src/scripted)                                        | The scripted model, the files it has the agents write, and the game itself: `survey.js` zones the land (`plots.json`, a survey per district under `plots/`, and `zones.txt` for the surveyor to read), `inspect.js` checks a district, `sim.js` is the release check                                                                                                                                                                                                                                                                                                                                      |
| [`src/trace.ts`](src/trace.ts)                                         | The trace the agents append to (`work/<run>/trace.log`): attempts, model requests, crashes, sandboxes, a builder's `place` and an inspector's `reject`; and `Trace`, which the dashboard reads it with, a piece at a time                                                                                                                                                                                                                                                                                                                                                                                 |
| [`src/dashboard.ts`](src/dashboard.ts), [`public/`](public)            | The dashboard: its own process. It keeps a copy of each run's tasks, brought up to date from the board's `changes` view through Restate, and reads the trace. It serves the city (`index.html`, with the stage, `stage.html`, which draws the land, the agents, the close-up and the swarm's tree with the game's own engine and renderer from `/game/<run>/`), the details (`board.html`), and the game as deployed (`/site/<run>/`)                                                                                                                                                                     |

Agents and the board only send each other messages: an agent sends its result and its turn ends, and the board starts
agents with sends. Nothing waits on anything, so nothing can wait in a circle, and an agent's turn ends without
waiting for the board's queue.

## What to know

- **Sandboxes are local for now.** `work/<run>/sandboxes/<agent>/` stands in for an agent's sandbox and
  `work/<run>/volume/` for the volume they share: an agent pulls the volume into its sandbox when its task starts
  and pushes its files when it submits. A builder or an inspector pulls the game, its own district and its own
  survey (`plots/<id>.json`), not the others' (the integrator pulls every district): copying every district into
  every sandbox would grow with the square of the land. A pull is one `cp` in the runner. Modal sandboxes replace [`src/sandbox.ts`](src/sandbox.ts); nothing else changes. A run of 200 districts
  uses about 435 sandboxes, one per agent key. `rm -rf work` clears every run's
  files.
- **The sandbox outlives the process.** A task pulls the volume once (`ctx.invocation.storage` records it, and keeps it
  across the task's attempts): a retry after a kill keeps what the agent wrote before it, because pi does not run a completed `write_file` again. So a
  sandbox has to survive the swarm's process, as a Modal sandbox does.
- **Model requests cut off by the kill are sent again.** pi stores every completed model reply in the agent's
  database, so the retried turn asks only for the replies it never got. The dashboard counts both kinds, and the
  tasks started more than once, from `work/<run>/trace.log`, which the swarm writes.
- **A command cut off by the kill runs again.** `run` is a tool call like any other: the retried turn runs the
  command again in the same sandbox. Tests, inspections and the release check are safe to run twice; a command that
  is not would need a key of its own.
- **Commands run in a process of their own.** Started from the swarm, each command would fork the swarm's memory,
  a few GB with hundreds of agents, at tens of milliseconds of its only thread; [`src/runner.ts`](src/runner.ts)
  starts them from a small process instead, as many at once as the machine has cores, the rest queued. On Modal, a
  command runs in the agent's sandbox.
- **The board is one key.** Every task's start and end goes through it, one message at a time: about 2,250 at 1000
  districts, in five minutes. A message reads and writes only the rows of the tasks it changes: the task, the tasks
  that wait on it (found through the index on `deps (dep)`) and their counts of what they still wait on; it never
  reads the whole graph. The agents themselves run side by side, each on its own key, all in the one swarm process,
  about 4 MB each.
- **The swarm's process is the limit at scale.** pi does its work on the process's one thread, about 20 ms of it per
  agent step, so one process takes about 45 steps a second: 200 districts settle in about a minute and a half, 1000
  in about four minutes, with stalls when hundreds of agents start at once. Serve the swarm from several processes
  (on Modal, several containers behind the deployment's URL): every agent is a key of its own and keeps nothing in
  memory between steps, so any process can run any step. Three processes on one machine settled 1000 districts in
  about 140 seconds, with no stall.
- **The dashboard reads only what changed.** Each change takes the next version (`max(version) + 1`, read off the end
  of the index on `tasks (version)`) and writes it on every row it touches. The dashboard asks the view `changes` for
  the rows past the version it has, a range of that index: a few rows a poll, not the two thousand tasks of a run at
  1000 districts, and the last 60 events. It works out the city's state again only when the version moved.
- **pi caps a tool result at 50 KB or 2,000 lines.** A longer result is cut, and a model reading JSON that was cut
  fails its turn. The surveyor reads `zones.txt` (one line per zone) rather than `plots.json`, and a builder its own
  district's survey, `plots/<id>.json`; if a turn fails all the same, the task ends as failed instead of waiting
  forever.
- **A building is a tool call.** A builder places its buildings with `place`, one per model reply, each writing the
  district's file in its sandbox. pi stores each completed call, so a builder crashed after its third building comes
  back with three and places the fourth. Each call also writes a line to the trace (`place`, and `reject` for the tile
  an inspector sends back), from which the dashboard draws the buildings as they go up; the agent itself reads its
  sandbox, not the trace.
- **Crashing an agent.** **Crash 10 agents** calls `chaos/<run>/crash` ([`src/chaos.ts`](src/chaos.ts)), which
  fails the turns of ten district agents at work, builders a few buildings in first, then inspectors, with an error
  that carries a `retryAfter` of 8 to 16 seconds (`DOWN_MS`, 8000, to twice that), so they come back one by one.
  Restate retries each of those invocations then, and the retry resumes the agent from its database; the close-up
  counts down to that moment. The agents share one process here, so a crash
  is a failed attempt rather than a dead machine; an agent on a machine of its own that died would look the same to
  Restate. The Restate UI shows the failure as a handler error, with its advice for one (_likely needs a code fix_):
  here it was the machine, not the code.
- **Status, not steering.** An agent cannot be redirected mid-turn: cancel it, or send it a new message after its
  turn.
