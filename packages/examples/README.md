# Examples

Each one is a file you run with Node (24 or later), from here, after
`pnpm install && pnpm build` at the repository's root (see
[Run an example](#run-an-example)). New to it all? Begin with
[the tutorial](../template/README.md), one concept per file.

| File                                             | What                                                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| [`notes.ts`](basic/notes.ts)                     | SQL in an actor, with `ctx.db`                                                                       |
| [`orders.ts`](basic/orders.ts)                   | Orders with spans, calls and a send: the program of the README's pictures of Restate's UI            |
| [`pi.ts`](basic/pi.ts)                           | pi-durable on an actor, with a tool that books rooms in another actor (`OPENAI_API_KEY`)             |
| [`langgraph.ts`](basic/langgraph.ts)             | The same on LangGraph, its checkpoints in the key's database (`OPENAI_API_KEY`)                      |
| [`opencode.ts`](basic/opencode.ts)               | The same on OpenCode, its state in the key's `opencode` database (`OPENAI_API_KEY`)                  |
| [`opencode-coding.ts`](basic/opencode-coding.ts) | OpenCode as a coding agent with its own tools, each key in a directory of its own (`OPENAI_API_KEY`) |

The framework examples use each framework's own API, with
[`@restatedev/agents`](../agents/README.md) for its storage and for what a
turn needs to survive a crash and to stop. Each defines an `assistant` actor
with a `chat` handler that answers a message once per invocation, and a
view `history` that reads the framework's own history back without waiting
for a running turn: pi's gives the user's and the assistant's messages with
their text, and each tool the assistant called (pi's system prompt and the
tools' results are left out); LangGraph's and OpenCode's give the same rows. The `book_room` tool books rooms
through another actor, `bookings`, whose view `list` lists the bookings it
recorded, one per booking however often the turn was retried. In pi and
LangGraph, `ask` keeps each model request alive, and the tools await `ctx.rpc`
directly outside `ctx.working` so the invocation may suspend while `bookings`
runs (OpenCode keeps each model step and tool run alive, holding the process).
A cancelled invocation stops its turn: the model request or the tool's call in
flight is aborted at once, what the framework stores as it stops is stored, and
the next message is answered with one model request.

## Run an example

Restate runs from the image that serves actors
([getting started](../../docs/start/first-actor.md#run-it)):

```sh
node basic/notes.ts                                                           # the example, on port 9080
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
npx @restatedev/restate -y deployments register http://host.docker.internal:9080 # tell Restate where it is
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list
```

Restate in Docker reaches the example at the host's address, as the
container sees it: `host.docker.internal`. Each file's top comment has its
own commands. Without the CLI, register through the admin API:
`curl localhost:9070/deployments --json '{"uri": "http://host.docker.internal:9080"}'`.

To run another example on the same port with the same Restate, stop the
first and register again with `--force`, since the address now serves
other services:
`npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080`.
