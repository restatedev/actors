# Agent swarm: a task board and its agents build a game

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
The game on the dashboard plays itself with what is approved so far, and the land lights up district by district. You
can kill the process at any point.

**An agent is an actor key.** `<run>:district:d42` is district 42's builder: an address, a mailbox (its turns, one
at a time), private memory (its own SQL database, holding its pi conversation) and its own sandbox. The board is a
key too, the only writer of the run's tasks. When a task finishes, the board finds the tasks that just became ready
and starts their agents with `tx.send`, in the same transaction: a crash never starts an agent twice and never loses
one.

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

Open <http://localhost:3000>, pick how many districts to settle (the select in the header, or `?districts=500`), and
press **Build the game**. At 200 districts a run starts about 450 agents, up to about 150 at once, and takes about
100 seconds; at 1000 it is 2,100 agents, up to about 640 at once, in under four minutes. Each run has its own id
(`?run=city-…`, **New run** for a fresh one): every key is prefixed with it, so a run starts from empty databases
without restarting Restate.

The agents are pi on `openai/gpt-6-sol`, but no model is called: a scripted model
([`src/scripted/model.ts`](src/scripted/model.ts)) answers as an OpenAI model would, with real tool calls, so the
files are really written, the tests really run and the reviews really pass or fail. Each answer takes a moment
(`THINK_MS`, default 2000). The code the agents write is in [`src/scripted/game/`](src/scripted/game): the script's
smelter forgets, on its first try, to check that the city has the ore and wood it spends, and the reviewer's test
catches it; about one builder in twenty puts its lumberjack, quarry, mine or well on plain grass, and the inspector
catches that. `REAL_MODEL=1 OPENAI_API_KEY=… npm run swarm` switches to the real model.

## The script

At 200 districts.

| Beat | Do                                            | On screen                                                                                                                                                                                                                                                                                                           | What it shows                                                                                                    |
| ---- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1    | **Build the game**                            | The planner thinks, then the board fills with 37 tasks; the engine's coder starts                                                                                                                                                                                                                                   | A task graph on one key, and an agent per task                                                                   |
| 2    | Wait                                          | The six tier-1 buildings start at once, each in its own sandbox, and so does the surveyor; it writes `survey.js`, runs it and posts 400 tasks, a builder and an inspector for each district; the 200 plots appear, dimmed, on the game's land                                                                       | An agent that adds to the graph it is part of                                                                    |
| 3    | Wait                                          | Districts start in waves, each as soon as the buildings of its zone are approved: quarries first, then forests, riverside and farmland; **working now** passes 100; plots light up amber while built, blue while inspected, and fill with buildings when approved                                                   | Agents spawned when their task is ready, by a send that commits with the board's change                          |
| 4    | `npm run kill` (a `kill -9`), mid-swarm       | A red banner; the board freezes with dozens of agents mid-turn                                                                                                                                                                                                                                                      | Nothing was in memory that matters                                                                               |
| 5    | `npm run swarm`                               | The cards and plots carry on where they were; **sent again after a crash** counts the model requests the kill cut off, **completed requests sent again** and **tasks started twice** stay at 0                                                                                                                      | Recovery without replay: each agent resumes from its database, with its conversation and its sandbox             |
| 6    | Wait                                          | The smelter's review fails (`❌ review:smelter … exit 1`): the board adds **Fix the Smelter** for the coder that built it; the blacksmith and the mining districts wait; the fix passes, the review runs again and approves                                                                                         | The board's graph changes at run time; the fix goes to the same key, an agent that remembers writing the smelter |
| 7    | Wait                                          | About ten inspectors reject a district (`🔁 Inspect district 42: changes requested. FAIL: the Lumberjack at … stands on grass…`): its plot turns red, **Fix district 42** goes to the builder that built it, which moves the building, checks with `inspect.js` and submits; the inspection runs again and approves | The same, two hundred times over                                                                                 |
| 8    | Wait                                          | The town centers last, then the integrator runs `node sim.js 300` over the whole land (`200 districts, 971 buildings, 300 ticks`) and the board asks **Release Swarm City?**                                                                                                                                        | A task waiting for a person holds no process and survives a kill                                                 |
| 9    | **Approve the release**                       | The integrator deploys; the link opens the deployed game                                                                                                                                                                                                                                                            | The end of the graph: about 450 tasks done                                                                       |
| 10   | Open the Restate UI (<http://localhost:9070>) | A builder's invocation: model spans, tool spans (`run`, `write_file`, `submit`), the call to the board, and its attempts before and after the kill                                                                                                                                                                  | Observability for free                                                                                           |
| 11   | Show the code                                 | [`board.ts`](src/board.ts), [`agents.ts`](src/agents.ts), [`tools.ts`](src/tools.ts)                                                                                                                                                                                                                                | About 550 lines with comments, for the board, the agents and their tools                                         |

## The code

| File                                                                             | What                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/board.ts`](src/board.ts)                                                   | The task board (key: the run): the tasks and their dependencies, and `startReady`, which starts every task that just became ready. Agents call it to finish a task (`plan`, `complete`, `review`, `settle`); a rejected review adds a fix for the agent that did the work |
| [`src/agents.ts`](src/agents.ts)                                                 | Seven actors, one per role (`planner`, `coder`, `reviewer`, `surveyor`, `builder`, `inspector`, `integrator`), each pi with its tools. An agent's key is `<run>:<task>`; a fix goes to the agent that did the work                                                        |
| [`src/tools.ts`](src/tools.ts)                                                   | The agents' pi tools: `write_file`, `read_file` and `run` in the agent's sandbox, and `submit`, `verdict`, `post_tasks` and `deploy`, which call the board, each call keyed by `${ctx.key}:${callId}`                                                                     |
| [`src/sandbox.ts`](src/sandbox.ts)                                               | A sandbox per agent key and a volume per run, as local directories under `work/`, behind the interface a Modal sandbox will implement; [`src/runner.ts`](src/runner.ts) runs their commands, in a process of its own                                                      |
| [`src/spec.ts`](src/spec.ts)                                                     | The game's 16 buildings and what each takes from, and the task graph the planner posts                                                                                                                                                                                    |
| [`src/scripted/`](src/scripted)                                                  | The scripted model, the files it has the agents write, and the game itself: `survey.js` zones the land (`plots.json`, and `zones.txt` for the surveyor to read), `inspect.js` checks a district, `sim.js` is the release check                                            |
| [`src/dashboard.ts`](src/dashboard.ts), [`public/index.html`](public/index.html) | The dashboard: its own process, reading the board's view through Restate and serving the game as it is built (`/game/<run>/`) and as deployed (`/site/<run>/`)                                                                                                            |

Agents call the board; the board never calls an agent, it sends. A waiting caller holds its key, so a call back
would wait behind it.

## What to know

- **Sandboxes are local for now.** `work/<run>/sandboxes/<agent>/` stands in for an agent's sandbox and
  `work/<run>/volume/` for the volume they share: an agent pulls the volume into its sandbox when its task starts
  and pushes its files when it submits. A builder or an inspector pulls the game and its own district, not the
  others' (the integrator pulls them all): copying every district into every sandbox would grow with the square of
  the land. Modal sandboxes replace [`src/sandbox.ts`](src/sandbox.ts); nothing else changes. A run of 200 districts
  uses about 435 sandboxes, one per agent key. `rm -rf work` clears every run's
  files.
- **The sandbox outlives the process.** A task pulls the volume once (the agent's database records it): a retry
  after a kill keeps what the agent wrote before it, because pi does not run a completed `write_file` again. So a
  sandbox has to survive the swarm's process, as a Modal sandbox does.
- **Model requests cut off by the kill are sent again.** pi stores every completed model reply in the agent's
  database, so the retried turn asks only for the replies it never got. The dashboard counts both kinds, and the
  tasks started more than once, from `work/<run>/trace.log`, which the swarm writes.
- **A command cut off by the kill runs again.** `run` is a tool call like any other: the retried turn runs the
  command again in the same sandbox. Tests, inspections and the release check are safe to run twice; a command that
  is not would need a key of its own.
- **Commands run in a process of their own.** Started from the swarm, each command would fork the swarm's memory,
  a few GB with hundreds of agents, at tens of milliseconds of its only thread; [`src/runner.ts`](src/runner.ts)
  starts them from a small process instead. On Modal, a command runs in the agent's sandbox.
- **The board is one key.** Every task's start and end goes through it, one at a time; at 1000 districts it handles
  over 4,000 calls in under four minutes. The agents themselves run side by side, each on its own key, all in the one
  swarm process, about 4 MB each.
- **pi caps a tool result at 50 KB or 2,000 lines.** A longer result is cut, and a model reading JSON that was cut
  fails its turn. The surveyor reads `zones.txt` (one line per zone) rather than `plots.json`; if a turn fails all
  the same, the task ends as failed instead of waiting forever.
- **Status, not steering.** An agent cannot be redirected mid-turn: cancel it, or send it a new message after its
  turn.
