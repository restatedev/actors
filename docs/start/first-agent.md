# Your first agent turn

An agent on an actor is a handler that calls an integration's `ask`. The framework stores the conversation in the key's
database, so each key holds its own conversation and a retried attempt resumes the turn from what was stored. Build an
assistant on pi in the project from [your first actor](first-actor.md)
([choose an integration](../integrations/overview.md) compares pi, LangGraph, and OpenCode).

## Write the assistant

Save this as `assistant.ts`:

<!-- from: packages/examples/docs/first-agent.ts#program -->

```ts
import * as restate from '@restatedev/actors';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { ask, messages } from '@restatedev/agents/pi';

const models = createModels();
models.setProvider(openaiProvider());
const options = { models, agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } } };

const assistant = restate.actor({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
    history: (ctx) => messages(ctx, options),
  },
});

await restate.serve(assistant);
```

- `ask` runs one turn: it stores the message, runs pi until it answers, and returns the answer's text.
- `messages` returns the conversation as pi stores it.
- `agent` names the model a new conversation is created with. Use a model your API key can call.

## Run it

Install `@restatedev/agents` and pi's packages, then start the service with your OpenAI key in its environment (pi
reads the key from the process, not from Restate):

```sh
npm install @restatedev/agents @earendil-works/pi-ai@~1.8.0 @earendil-works/pi-durable@~1.8.0 @earendil-works/chord@~1.8.0
OPENAI_API_KEY=… node assistant.ts
```

With Restate running as in [your first actor](first-actor.md#run-it), register the service and call two keys:

```sh
npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080
curl localhost:8080/assistant/alice/chat --json '"My garden has rosemary and thyme."'
curl localhost:8080/assistant/alice/chat --json '"Which two herbs did I mention?"'
curl localhost:8080/assistant/alice/history
curl localhost:8080/assistant/bob/chat --json '"Which herbs did I mention?"'
```

The second turn on `alice` remembers the herbs because both turns used alice's database. `bob` starts with an empty
conversation.

## What a turn does

```mermaid
sequenceDiagram
    participant C as caller
    participant H as chat, attempt 1
    participant DB as alice's database
    participant M as the model
    C->>H: assistant/alice/chat
    H->>DB: store the message under ctx.invocation.id
    H->>M: model request, with the conversation
    M-->>H: reply
    H->>DB: store the reply
    Note over H: the process dies before it answers
    participant H2 as chat, attempt 2
    H2->>DB: the message is there, and answered
    H2-->>C: the stored answer, no second model request
```

- `ask` stores the message under the invocation id, which stays the same across attempts. A retry finds the stored
  message and resumes the turn instead of starting a new one.
- `ask` keeps the attempt alive while the model answers, and a cancellation stops the request in flight
  ([long work](../actors/long-work.md)).
- Each model request appears as a span on the invocation's page in Restate's UI.

When a client may send the same message twice as two invocations, pass a caller-generated id
([turns](../agents/turns.md#what-a-turn-is), [clients](../applications/clients.md)).

## Next

- [Agents on actors](../agents/README.md): conversations, turns, tools, and limits.
- [pi](../integrations/pi.md): tools, history, request ids, and failure handling.
