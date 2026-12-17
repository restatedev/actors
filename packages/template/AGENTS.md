# Agents

This project is a tutorial: a wallet built on Restate actors (`@restatedev/actors`), one lesson per file in `src/`,
up to an assistant on pi (`@restatedev/agents`) in `src/09_pi.ts`.

Before writing code, read the skill for the task:

- `.claude/skills/restate-actors/SKILL.md`: any actor, handler, view, schema, call or send.
- `.claude/skills/restate-agents/SKILL.md`: an assistant on pi (`ask`, `transcript`, tools, stopping a turn).

The three rules that matter most:

1. A retry runs the handler again from its first line against what `ctx.db` committed: make it safe to run again by
   writing under a stable id (`ctx.invocation.id`, the key, or the input).
2. Give a call that changes something an idempotency key made from that id; writes that belong together go in one
   `ctx.db.transaction`, and a message that must follow them is its `tx.send`.
3. Slow work of your own goes in `ctx.working`. An actor has no `ctx.run`, `ctx.sleep` or key/value state.

Run a lesson with Node 24 (`node src/01_actor.ts`, on port 9080), start Restate as `README.md` says, register it
(`npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080`), and call it
(`curl localhost:8080/wallet/alice/hello`).
