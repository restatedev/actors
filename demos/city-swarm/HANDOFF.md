# SwarmCity2000: handoff

Where the demo is and what's left, to carry on from a laptop with Modal access.

- **Repo and branch:** `restatedev/actors`, branch `claude/actors-repo-review-dgna0t`, folder `demos/city-swarm/`.
  The latest code commit is `109f7a9`, plus this file. There is no PR.
- **Read first:** [`README.md`](README.md) (the story, how to run it, the beats, design notes) and
  [`AGENTS.md`](AGENTS.md) (rules for changing the code). This file adds the state of things, the Modal plan and the
  traps.
- **Also deleted on this branch:** `demos/offsite-swarm`, an earlier idea, in commit `81c445c`.

## 1. The demo in one paragraph

This is a launch demo for agent swarms on Restate actors. A board actor turns one goal, "build a city-builder game",
into a task graph. pi agents work through it: about 450 at 200 districts, about 2,100 at 1000. Each agent is an actor
key with its own SQL database (its pi conversation) and its own sandbox.

Coders write the game's 16 buildings and reviewers test them. A surveyor splits the land into districts. For each
district, a builder places its buildings one tool call at a time and an inspector checks them. The integrator runs the
release check and a person approves the release.

The dashboard shows all of this as a city filling in. **Crash 10 agents** stops only those 10. Restate retries each one
8 to 16 s later, and it picks up where it was: placed buildings kept, 0 tasks started twice, 0 completed model
requests sent again. Everything else keeps working.

No model is called. A scripted model answers as an OpenAI model would, with real tool calls, so files are really
written and tests really run. `REAL_MODEL=1` with `OPENAI_API_KEY` switches to the real model.

The points the demo makes:

1. **Every agent is a key.** It has private memory (its own database), runs one turn at a time and has its own sandbox.
2. **Agents spawn when their task is ready,** by a `tx.send` in the same transaction as the board's change. An agent
   is never started twice and never lost.
3. **One agent's failure is its own.** Restate retries just that invocation, and it resumes from its database.
4. **Killing the whole swarm process loses nothing.** Every agent picks up where it was.

## 2. Run it locally

Node 24 and Docker, from `demos/city-swarm/`:

```sh
npm install
npm run board          # the task board, port 9081
npm run swarm          # the agents and chaos, port 9080
npm run dashboard      # http://localhost:3000
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
npm run register       # again after every code change
```

- Open http://localhost:3000, choose the number of districts (or add `?districts=1000`), then press **Build the
  city**. `/board` shows the same run as a task board.
- Every run has its own id (`?run=city-…`; **New run** makes one). All keys are prefixed with it, so each run starts
  from empty databases and **no data migration is ever needed**.
- `rm -rf work` clears every run's local files: sandboxes, volume, trace and site.

Settings (environment variables):

| Variable                          | Default                     | Meaning                                                   |
| --------------------------------- | --------------------------- | --------------------------------------------------------- |
| `THINK_MS`                        | 2000                        | How long a scripted answer takes                          |
| `DOWN_MS`                         | 8000                        | A crashed agent is retried after `DOWN_MS` to 2×`DOWN_MS` |
| `REAL_MODEL` (+ `OPENAI_API_KEY`) | unset                       | Use the real model                                        |
| `WORK`                            | `./work/`                   | Where runs keep their files                               |
| `PORT`                            | 9080, or 9081 for the board | Process port                                              |
| `RESTATE_INGRESS`                 | `http://localhost:8080`     | For the dashboard                                         |
| `SWARM`                           | `http://localhost:9080`     | For the dashboard                                         |
| `BOARD`                           | `http://localhost:9081`     | For the dashboard                                         |
| `RESTATE_UI`                      | `http://localhost:9070/ui`  | Where the stage's "Its invocation in Restate ↗" links     |
| `DASHBOARD_PORT`                  | 3000                        | Dashboard port                                            |

**Never commit keys** (`RESTATE_CONNECT_KEY`, model API keys). They come from the environment, and on Modal from its
secret.

## 3. Architecture

### Processes

```
 browser ──► dashboard :3000 ──► Restate ingress :8080 ──► board process :9081 (actor `board`, key = run)
   │            │  reads work/<run>/trace.log,                    │ tx.send(task) to <role>/<run>:<agent>/run
   │            │  the volume and the site from disk              ▼
   │            └────────────────────────────────────────► swarm process :9080
   │                                                         7 agent actors + `chaos`
   └──► Restate UI :9070 (invocations, actors' databases)    forks src/runner.ts for sandbox commands
```

### Actors and keys

Agent keys are `<run>:<agent>`.

| Actor        | Keys (one per…)                          | Does                                                                         | At 200 districts | At 1000 |
| ------------ | ---------------------------------------- | ---------------------------------------------------------------------------- | ---------------- | ------- |
| `board`      | run                                      | The only writer of the task graph; starts agents                             | 1                | 1       |
| `planner`    | `<run>:plan`                             | Breaks the goal into the game's tasks                                        | 1                | 1       |
| `coder`      | `<run>:engine`, `<run>:build:<building>` | Writes the engine and the 16 buildings, and fixes them when sent back        | 17               | 17      |
| `reviewer`   | `<run>:review:<building>`                | Runs the tests and approves or sends back                                    | 16               | 16      |
| `surveyor`   | `<run>:survey`                           | Runs `survey.js` and posts a builder task and an inspector task per district | 1                | 1       |
| `builder`    | `<run>:district:<d>`                     | Places the district's buildings, one `place` call each                       | 200              | 1000    |
| `inspector`  | `<run>:inspect:<d>`                      | Checks a district; sends a building back if it's on the wrong ground         | 200              | 1000    |
| `integrator` | `<run>:integrate`                        | Runs the release check, waits for the person, deploys                        | 1                | 1       |
| `chaos`      | run                                      | Crashes 10 agents mid-turn (the button)                                      | 1                | 1       |

That makes 436 agents at 200 districts and 2,036 at 1000. Each has a sandbox except the planner (435 and 2,035).
About 450 tasks at 200 districts, about 2,100 at 1000.

### Life of a task

1. `board/<run>/start` inserts the plan task and `tx.send`s it to `planner/<run>:plan/run`.
2. An agent's `run` handler, in `src/agents.ts`:
   - On the task's first attempt only, it pulls the volume into its sandbox. It records that in
     `ctx.invocation.storage` (`pulled`), which lasts across that one invocation's attempts. A retry therefore doesn't
     copy older files over what the agent already wrote.
   - Then it runs a pi turn with its role's tools (`src/tools.ts`).
3. The tools are durable: pi stores each completed call and model reply in the agent's database, and each tool call
   is keyed `${key}:${callId}`.
   - `post_tasks` sends new tasks to the board (`board.plan`).
   - `submit` pushes files to the volume and sends `board.complete`.
   - `verdict` sends `board.review`. If the work isn't approved, the board sends a fix task to the key that did it, so
     the fix lands on the agent that remembers the work.
   - `place` puts one building down.
   - `deploy` is the integrator's.
4. The board's handlers each run one transaction:
   - mark the task done;
   - count down the tasks that wait on it (through the index on `deps (dep)`);
   - `tx.send` those that reach zero.

   Agents and the board only send to each other; neither ever calls the other.

5. The approve task waits for a person: `board.decide`, the stage's **Approve** button.

### The board's SQL (`src/board.ts`)

- **`tasks`:** one row per task, with `status`, `waiting` (how many dependencies are still open) and `version`.
  Indexed on `version`.
- **`deps (task, dep)`:** primary key, plus an index on `dep`.
- **`events`:** the feed.
- **Writes are narrow.** A message reads and writes only the rows it changes, never the whole graph.
- **The dashboard reads only what changed.** Each change takes `max(version) + 1`, read off the end of the index, and
  stamps it on every row it touches. The dashboard polls the view `changes(since)`, a range scan of a few rows, and
  recomputes only when the version moved.

### Recovery

- **A crash** (chaos):
  - `chaos/<run>/crash` fails the current turn of 10 district agents: builders 2–3 buildings in first, then inspectors.
  - The error carries `retryAfter` (8–16 s). Restate retries those invocations, and the retry rebuilds the agent from
    its database.
  - Already-completed model replies and tool calls aren't redone.
- **A process kill** (`npm run kill`, then `npm run swarm`): the same at the scale of the whole process. The board
  keeps the graph because it runs in its own process.
- **What survives an attempt:**
  - the agent's database (its pi conversation);
  - the sandbox, found again by key;
  - invocation storage (`pulled`);
  - every commit the board made.

  Nothing is kept in memory between steps, except chaos's `turns` map (see §6).

### Sandboxes and the volume (`src/sandbox.ts`, `src/runner.ts`)

- Locally, a sandbox is `work/<run>/sandboxes/<agent>/` and the volume is `work/<run>/volume/`.
- The `Sandbox` interface is the seam Modal replaces: `exec`, `write`, `read`, `pull(except, plus)` and
  `push(paths)`.
- **What each agent pulls:**
  - A builder or an inspector pulls the game, minus every district's files and surveys, plus its own
    `plots/<d>.json` (its survey) and `districts/<d>.json`.
  - The integrator pulls everything.
  - Pulling every district into every sandbox would grow with the square of the land.
- **Commands and pulls run in `runner.ts`,** a small forked process. Forking from the swarm would copy GBs of memory,
  and copying files would use the swarm's single thread. The runner runs as many commands at once as there are cores
  and queues the rest.

### Dashboard (`src/dashboard.ts`, `public/`)

- **Sources:** the board's `changes` view (through ingress), and the trace `work/<run>/trace.log`, read incrementally.
  Agents append trace lines:
  - `attempt`, `model`, `crash`, `sandbox`;
  - `place` and `reject`, from which the stage draws buildings going up.
- **API:** `/api/state` serves both pages. `/api/stage` serves the city, the sites, the crash countdowns and the
  swarm tree.
- **Pages:**
  - `public/index.html` with `public/stage.html`: the city-first stage (map, close-up, swarm tree, strip, legend).
  - `public/board.html`: the task board at `/board`.
- **Served files:** `/game/<run>/` is the game being built (from the volume); `/site/<run>/` is the deployed game.
- **Reuse:** the stage draws with the game's own `engine.js` and `draw.js` from the volume, once the engine's coder
  has pushed them.

### Scripted model (`src/scripted/`)

- `model.ts` answers each role as an OpenAI model would, with tool calls.
- `game/` holds what the agents write: `engine.js`, `draw.js`, `index.html`, `survey.js`, `inspect.js`, `sim.js`.
- **Planted mistakes:**
  - The smelter's first version forgets to check its inputs; the reviewer's test catches it, and the coder fixes it.
  - About 1 builder in 20 puts a lumberjack, quarry, mine or well on the wrong ground; the inspector catches it, and
    the builder moves it.

## 4. Code map (lines)

| File                               | Lines | What it is                                                                                                                                   |
| ---------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/board.ts`                     | 321   | The board actor: schema, `start` / `plan` / `complete` / `review` / `decide` / `settle` / `note`, view `changes`                             |
| `src/agents.ts`                    | 173   | The 7 role actors (pi plus tools); the pull-once logic                                                                                       |
| `src/tools.ts`                     | 190   | pi tools: `read_file`, `write_file`, `run`, `post_tasks`, `submit`, `verdict`, `place`, `deploy`; the board handle (`restate.remote.object`) |
| `src/sandbox.ts`                   | 142   | The `Sandbox` interface and its local implementation, the volume, the site                                                                   |
| `src/runner.ts`                    | 59    | Process that runs sandbox commands and pulls, capped at the number of cores                                                                  |
| `src/chaos.ts`                     | 53    | Crash button; the in-process `turns` map                                                                                                     |
| `src/trace.ts`                     | 149   | Appending trace lines; `Trace`, the incremental reader                                                                                       |
| `src/dashboard.ts`                 | 368   | HTTP server and API                                                                                                                          |
| `src/spec.ts`                      | 121   | Goal, buildings, roles, defaults                                                                                                             |
| `src/main.ts`, `src/board-main.ts` | 12, 9 | The two deployments                                                                                                                          |
| `src/options.ts`, `src/work.ts`    | 5, 11 | Retry policy (200 ms → 2 s), work dir                                                                                                        |
| `src/scripted/model.ts`            | 419   | The scripted model                                                                                                                           |
| `public/stage.html`                | 944   | The city stage                                                                                                                               |
| `public/index.html`                | 457   | Stage shell: header, strip, cards                                                                                                            |
| `public/board.html`                | 678   | `/board`                                                                                                                                     |

## 5. Where things stand

**Verified on the final code** (200 districts, crash at 40 s):

- Deployed in 87 s: 449/449 tasks, 435 sandboxes, peak about 180 agents at once.
- 10 crashed and 10 back; 0 tasks started twice; 0 completed model requests sent again; no errors.
- **Map:** 10 red fences with 😵.
- **Close-up:**
  - It jumps to a builder 3 buildings in: "Restate retries it in 10 s", counting down.
  - Then: "⚡ Back on attempt 2: the 3 placed are kept, it goes on with building 4."
- **Rest of the stage:** the recovery note is in the strip above the map, and the live card stays until **Close**.
- **Deployed game:** sharp from the first paint.
- **Restate UI:** on a crashed builder it shows **Backing off**, _the agent crashed_, and attempt 1's timeline,
  including `set("pulled")`.

**Also verified at 1000 districts** (the run recorded for the video, on one swarm process):

- 2,096/2,096 tasks, 2,035 sandboxes, about 840 agents at once.
- 10 crashed and 10 back; 0 tasks started twice; 0 completed model requests sent again.
- Crash 10 agents with 846 at work answers in about 5 s, because the swarm's process is busy. The dashboard used to
  give up after 4 s with a 502, though the crash still went through; button calls now wait up to 30 s.

## 6. Moving to Modal

**What changes:**

1. **Sandboxes.**
   - Implement `Sandbox` with a Modal Sandbox named by the agent key.
   - Use a Modal Volume for `volume(run)`.
   - `exec` runs in the sandbox, so `runner.ts` goes away.
   - Keep `pull` and `push` semantics:
     - `pull(except, plus)` copies the volume minus the `except` folders, plus the `plus` files.
     - `push(paths)` copies files or folders back.
   - A sandbox must outlive the swarm process and be found again by name on a retry. On Modal it does both, as long as
     the name is derived from the key.
2. **Deployments.**
   - Serve the board (`board-main.ts`) and the swarm (`main.ts`) as two Modal web endpoints, then register both with
     Restate.
   - `npm run register` assumes `host.docker.internal:9080` and `:9081`; on Modal, use the endpoints' URLs.
3. **The deployed game.** `site(run)` is a local folder the dashboard serves. The `deploy` tool writes it; on Modal it
   could be a web endpoint, or a folder on the volume the dashboard serves.

**Scale the swarm horizontally.** One swarm process handles about 45 agent steps a second; pi uses about 20 ms of the
single thread per step. Agents keep nothing in memory between steps, so any container can run any step.

- I tested three `node:cluster` workers on one machine: 1000 districts settled in about 140 s instead of about 250 s,
  with no stall. That test is **not** in the repo.
- The board stays one key per run: about 2,250 messages at 1000 districts in 5 min, each touching a few rows. It is
  not the bottleneck.

**What breaks with more than one swarm process** (fix these before scaling out):

- **The crash button.** `chaos.ts` keeps `turns` (the current turn of every agent running in _this_ process) in
  memory. `tools.ts` updates each agent's placed count there. With several containers, a `chaos/<run>/crash` call
  reaches only the agents in the container that handled it. Options:
  - Fan the crash out to every container.
  - Turn it into a per-agent signal the agent checks, for example in `place`, or a flag row it reads.
  - Keep one container for the crash beat.
- **The trace.** `work/<run>/trace.log` is appended by the swarm process and read by the dashboard. Many containers
  appending to one file on a Modal Volume isn't safe. Options:
  - Give each container its own file (`trace.<host>.log`) and have `Trace` read them all.
  - Send trace lines somewhere else.
- **The dashboard's files.** It reads the volume (`plots.json`; `engine.js` and `draw.js`; the game for
  `/game/<run>/`) and the site from disk, so it needs the volume mounted, or another way to fetch those files.

**Secrets:** `RESTATE_CONNECT_KEY`, if you connect to Restate Cloud, and `OPENAI_API_KEY`, if `REAL_MODEL`. Put them in
the Modal secret, never in the repo.

## 7. Known issues and decisions

- **"Likely needs a code fix."** The Restate UI shows this advice on the crash's handler error. You decided not to
  change how the Restate UI displays errors; the README notes that here it was the machine, not the code.
- **No countdown in the Restate UI.** It shows backing off with time elapsed, not time left. Restate's SQL
  (`sys_invocation` on 1.8.2-rc.3) leaves `next_retry_at` and `retry_count` empty while an invocation backs off, so
  don't build on them. The stage's countdown comes from the crash's own `retryAfter`, which is when Restate retries.
- **Counts can disagree for about a second.** The header (`/api/state`) and the map and tree (`/api/stage`) are
  separate polls.
- **The 1000-district stall** comes from one process's CPU (see §6). More containers remove it.
- **Fixed in this round:**
  - Builders now read their own `plots/<d>.json` instead of running `node survey.js --plot`, which took 0.15 CPU-s
    each with 330 at once.
  - Pulls are one `cp` in the runner instead of JS copies on the swarm's thread.
  - The trace keeps one file descriptor per run open.

## 8. Traps when changing the code

- **Actor rules** (`@restatedev/actors` 0.18, see `AGENTS.md` and `.claude/skills/restate-actors`):
  - There is no replay: a retry reruns the handler from line 1 against what the database committed.
  - Use `tx.send` for a message that must follow a commit, and `ctx.send` with an idempotency key otherwise.
  - Put slow work in `ctx.working`.
  - Never `ctx.rpc` a key that waits on you.
  - Append schema steps; never edit one. In this demo every run uses new keys, so migrations never matter.
  - Use `ctx.invocation.storage` for what one task must remember across its attempts.
- **Node's type stripping:** no constructor parameter properties and no enums.
- **Register after every code change** (`npm run register`), and press **New run** for a clean run.
- **Stopping processes:** stop `node src/main.ts` by pid. `pkill -f 'node src/main.ts'` from a shell whose command line
  contains that string kills the shell too.
- **pi caps a tool result at 50 KB or 2,000 lines.** A model reading cut-off JSON fails its turn, which is why the
  surveyor reads `zones.txt` and builders read their own survey.

## 9. Assets that aren't in the repo

These live only in the cloud session's scratchpad, which disappears with that container:

- **The video,** sent in chat: `swarmcity2000.mp4` (1:29, 2560×1440, no captions, a small ×N badge on the sped-up
  parts), `swarmcity2000-clean.mp4` (the same cut with no overlay) and `swarmcity2000.srt` (the voice-over script,
  timed to the cut).
- **Recording scripts:**
  - a Playwright drive script: builds a city, crashes 10, approves, takes screenshots;
  - the recorder (`record8.mjs`: headful Chromium on Xvfb, captured by ffmpeg at 30 fps) and the edit
    (`mkedit8.mjs`, `mksrt.mjs`, `edit.sh`).

  Ask the cloud session to commit them if you want to re-record from the laptop.

- **Screenshots** of the last verified run.
