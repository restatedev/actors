# Your first actor

Build and run an actor from an empty directory. You need Node 24 or later and Docker to run Restate.

## Make a project

Create the directory and install `@restatedev/actors`:

```sh
mkdir notes && cd notes
npm init -y
npm pkg set type=module
npm install @restatedev/actors
```

The package includes its prebuilt native addon for Linux on x64 and arm64 (glibc 2.35 or later) and macOS on arm64. On
other platforms, check out this repository, run `pnpm install && pnpm build`, and run the example from
[`packages/examples`](../../packages/examples/README.md).

## Write an actor

Save this as `notes.ts` (Node 24 runs TypeScript files directly):

<!-- from: packages/examples/docs/getting-started.ts#program -->

```ts
import * as restate from '@restatedev/actors';

const notes = restate.actor({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, text: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
    },
  },
  views: {
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map((row) => row.text);
    },
  },
});

await restate.serve(notes);
```

- `@restatedev/actors` re-exports the Restate TypeScript SDK (1.18.2), adds `actor`, and serves actor handlers on the
  explicit recovery protocol. Import it in place of `@restatedev/restate-sdk`.
- Every key of `notes` (`alice`, `bob`, …) has its own SQLite database, `ctx.db`, stored in Restate with the actor's
  state.
- `schema` creates each key's tables. Each step runs once per key before the handler's first statement.
- `add` is a handler: Restate runs one at a time per key, and it may write.
- `list` is a view: it runs beside the handlers and only reads.
- `restate.serve` listens on port 9080, or on `PORT`.

## Run it

Start the service:

```sh
node notes.ts                                   # the service, on port 9080
```

In a second terminal, start Restate. Actors require the explicit recovery protocol, which no released Restate version
serves yet; run the actor runtime image `ghcr.io/restatedev/restate:1.8.2-actors`:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-actors
```

Port 8080 is Restate's ingress for requests. Port 9070 serves the admin API and UI (<http://localhost:9070>), which
shows each invocation, its attempts, and its spans. `--add-host` lets the container reach your host service at
`host.docker.internal`.

In a third terminal, register the service and call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/add --json '"Call the dentist"'
curl localhost:8080/notes/alice/list           # ["Buy milk","Call the dentist"]
curl localhost:8080/notes/bob/list             # []: bob's database is not alice's
```

`bob` was never written: the view applies the schema in its own session without storing it, then reads empty tables.

Without the CLI, register through the admin API with
`curl localhost:9070/deployments --json '{"uri": "http://host.docker.internal:9080"}'`. Restate keeps its data inside
the container, so a new container starts empty.

## What happened

```mermaid
sequenceDiagram
    participant C as curl
    participant R as Restate
    participant P as notes.ts
    C->>R: notes/alice/add "Buy milk"
    R->>P: attempt 1, with alice's database head
    P->>R: commit: the schema's tables (the key's first invocation)
    P->>R: commit: INSERT
    P-->>R: result
    R-->>C: result
```

- Restate queued the request on `notes/alice` and started an attempt on your process, sending the head of alice's
  database with it.
- The handler opened the database at that head, found no tables, and committed the schema.
- The `INSERT` committed on its own, sending its changed pages and a new head in one write that Restate acknowledged.

See [the storage engine](../architecture/storage-engine.md) for how pages are stored.

## When something goes wrong

- **The process dies while `add` runs.** Restate runs `add` again from its first line against the committed database.
  Because an `INSERT` committed before the crash stays, this `add` can store a note twice
  ([retries](../actors/retries.md)).
- **The database rejects a statement.** An SQL error fails the invocation with a `TerminalError`, which Restate does
  not retry ([the database](../actors/database.md#errors)).
- **Restate lacks the explicit recovery protocol.** Any released Restate version cannot run an actor: deployment
  registration fails with "the Restate server is too old", and an invocation of another protocol is answered with
  HTTP 415.

## Validate the input

A handler can declare its input with a schema (`npm install zod`; any Standard Schema library works):

<!-- from: packages/examples/docs/input-schema.ts#handler -->

```ts
import { z } from 'zod';

const Note = z.string().min(1);

const notes = restate.actor({
  name: 'notes',
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: {
      input: restate.serde.schema(Note),
      handler: async (ctx, text) => {
        await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
      },
    },
  },
});
```

- The schema types the parameter: `text` is a `string`, without an annotation.
- An input the schema refuses, such as `""`, ends the invocation with a `TerminalError` of code 400 whose message says
  what failed. The handler does not run, and Restate does not retry.
- Discovery carries the schema as JSON Schema. Restate's admin API lists it as the handler's `input_json_schema`.
- With `restate.serde.json` or no `input`, the parameter is untyped: annotate it, as `add: async (ctx, text: string)`
  does above.
- A typed client (`ctx.rpc`, `ctx.send`) takes the type the schema produces, so a field with a default is required of
  a caller.

## Next

- [Your first agent turn](first-agent.md): a pi assistant running on an actor.
- [The tutorial](../../packages/template/README.md): a wallet built one concept per file.

## Exactly

- [S-4](../semantics.md#attempts): a handler is exclusive per key; a view is shared.
- [S-1](../semantics.md#attempts): every attempt runs the function from its first line.
- [S-5](../semantics.md#attempts), [S-7](../semantics.md#attempts): a view's schema steps are never stored; an
  exclusive attempt opens the database as it starts.
- [S-34](../semantics.md#how-an-attempt-ends): an SQL error becomes a `TerminalError`.
- [S-38](../semantics.md#how-an-attempt-ends): another protocol is answered with 415; an input that cannot be
  deserialized ends the invocation with a `TerminalError` of code 400.
- [A-12](../semantics.md#restate): the database head is sent with the invocation's start.
