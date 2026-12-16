# Choose an integration

`@restatedev/agents` provides one integration per framework: `@restatedev/agents/pi`, `@restatedev/agents/langgraph`,
and `@restatedev/agents/opencode`. Each runs its framework inside your handler, stores its state in the key's
database, and exposes `ask` for turns and `transcript` / `messages` for history. All three share what actors provide: a database and
queue per key, retries from the first line, keep-alive, suspension, cancellation, and UI spans.

- **pi:** runs the agent loop while you define tools and agent settings. It compacts long conversations and re-runs
  tools cut off by a crash when marked safe to replay.
- **LangGraph:** runs a graph compiled once at module scope. Its history can be read in a view while a turn runs.
- **OpenCode:** runs its own loop with your tools registered as plugins, storing state in a separate database beside
  `ctx.db`.

```mermaid
flowchart TB
    Start["which integration?"] --> Q1{"read the history while a turn runs,<br/>or shape the loop as a graph?"}
    Q1 -->|yes| LG["LangGraph"]
    Q1 -->|no| Q2{"building on OpenCode's agents and plugins?"}
    Q2 -->|yes| OC["OpenCode"]
    Q2 -->|no| PI["pi: the loop, compaction, tools that run again"]
```

See [turns](../agents/turns.md#where-the-frameworks-differ) and [tools](../agents/tools.md#where-the-frameworks-differ)
for a side-by-side comparison, [conversations](../agents/conversations.md#where-each-framework-keeps-it) for storage
layout, and [limits](../agents/limits.md) for what each framework does that you may not expect.
