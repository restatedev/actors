# Agents

This project is a demo: an agent swarm on Restate actors (`@restatedev/actors`) with pi (`@restatedev/agents`). A
coordinator agent briefs 40 attendee agents, which book flights, hotels and activities from shared actors. See
`README.md` for the script and the layout of `src/`.

Before writing code, read the skill for the task:

- `.claude/skills/restate-actors/SKILL.md`: any actor, handler, view, schema, call or send.
- `.claude/skills/restate-agents/SKILL.md`: an agent on pi (`ask`, tools, stopping a turn).

The rules that matter most here:

1. A retry runs the handler again from its first line against what `ctx.db` committed: make it safe to run again by
   writing under a stable id (`ctx.invocation.id`, the key, or the input).
2. A pi tool keys each call by `${restate.ctx.key}:${callId}`; a handler's own calls and sends use
   `ctx.invocation.id`.
3. Calls only flow down (coordinator → attendees → `inventory`, `budget`, `approvals`); status goes up to `board` by
   send. Never let a callee call back into a key that waits on it.
4. Slow work of your own goes in `ctx.working`. An actor has no `ctx.run`, `ctx.sleep` or key/value state.

Run it with Node 24 as `README.md` says (`npm run swarm`, `npm run dashboard`, Restate in Docker,
`npm run register`), and check types with `npm run typecheck`.
