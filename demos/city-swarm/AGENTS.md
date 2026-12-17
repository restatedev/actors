# Agents

This project is a demo: an agent swarm on Restate actors (`@restatedev/actors`) with pi (`@restatedev/agents`). A
task board starts an agent for each task of a graph as soon as its dependencies are done; the agents (planner,
coders, reviewers, a surveyor, a builder and an inspector per district, an integrator), each in its own sandbox,
build a browser city-builder and settle its land, hundreds at once. See `README.md` for the script and the layout of
`src/`.

Before writing code, read the skill for the task:

- `.claude/skills/restate-actors/SKILL.md`: any actor, handler, view, schema, call or send.
- `.claude/skills/restate-agents/SKILL.md`: an agent on pi (`ask`, tools, stopping a turn).

The rules that matter most here:

1. A retry runs the handler again from its first line against what `ctx.db` committed: make it safe to run again by
   writing under a stable id (`ctx.invocation.id`, the key, or the input). The board's handlers check that the task
   is still running and run by the sender, so a message delivered again finds nothing to do.
2. A pi tool keys each call by `${restate.ctx.key}:${callId}`; a handler's own calls and sends use
   `ctx.invocation.id`.
3. Agents send the board their results, and the board starts agents with `tx.send`: neither calls the other. Never
   let a callee call back into a key that waits on it.
4. Slow work of your own (a sandbox command, a copy) goes in `ctx.working`. An actor has no `ctx.run`, `ctx.sleep`
   or key/value state. What one task must remember across its attempts, and no longer (that it pulled the volume),
   goes in `ctx.invocation.storage`, not in a table.
5. Every file an agent touches goes through `Sandbox` in `src/sandbox.ts`, so that Modal sandboxes can replace the
   local directories without changing the tools.
6. Think of the run at a thousand districts: work that every agent does over what every other agent made (pulling
   every district's file, reading the whole board) grows with the square of the land. Keep what an agent pulls and
   reads to what its task needs (a builder reads its own district's survey, `plots/<id>.json`), and keep a tool's
   result under pi's cap (50 KB or 2,000 lines), or the model's turn fails. Keep work off the swarm's one thread,
   which pi already keeps busy: start no child process from the swarm itself (it forks the swarm's memory,
   gigabytes at that size) and copy no files in it. Commands and pulls go through the sandbox to `src/runner.ts`.

`src/chaos.ts` crashes agents mid-turn on purpose (the **Crash 10 agents** button): a turn's own work must stop with
its attempt, so give slow work the abort signal pi or the attempt hands it.

The dashboard draws what the agents do from `work/<run>/trace.log` (`src/trace.ts`), which it reads a piece at a time:
`attempt`, `model`, `crash`, `sandbox`, and a builder's `place` and an inspector's `reject`. A trace line is for the
dashboard only; an agent works from its sandbox and its database, never from the trace. A new kind of line needs its
case in `Trace.take` in `src/trace.ts`. The stage (`public/stage.html`) draws what `/api/stage` gives it, with the
game's own `engine.js` and `draw.js` from the volume; the game's page (`src/scripted/game/index.html`) is the game
alone, as deployed.

The model is scripted (`src/scripted/model.ts`): its turns are worked out from the task's brief and the tool results
so far, so a change to a tool's arguments or result needs the same change there. Never commit model API keys: they
come from the environment.

Run it with Node 24 as `README.md` says (`npm run board` and `npm run swarm`, two deployments, `npm run dashboard`,
Restate in Docker, `npm run register`), and check types with `npm run typecheck`. The board's handlers (`board.ts`) read
and write only the rows of the tasks they change, through the `deps` table and its index on `dep`: keep it so, since
every task's start and end goes through the one key. A row a change writes takes the change's `version`, so that the
view `changes` (an index range on `version`) answers the dashboard only the rows it has not seen: a new write to
`tasks` sets `version` too. The schema has no migration steps: each run's keys are new, so a change to it is
made in place and holds for new runs (an older run's keys keep the schema they ran).
