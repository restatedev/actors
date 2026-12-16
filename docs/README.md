# Documentation

Build stateful services on actors (`@restatedev/actors`) and run agent frameworks on them — pi, LangGraph, or OpenCode
(`@restatedev/agents`). Read the Start pages in order; after that, go to the page for your question.

**Prerequisites.** Node 24 or later, and a Restate server that speaks the explicit recovery protocol: the image
`ghcr.io/restatedev/restate:1.8.2-actors` ([your first actor](start/first-actor.md#run-it)).

## Contents

**Start**

- [The mental model](start/mental-model.md): actor, key, database; handler and view; invocation and attempt.
- [Your first actor](start/first-actor.md): from an empty directory to a running actor.
- [Your first agent turn](start/first-agent.md): a pi assistant with one conversation per key.

**Actors**

- [The database](actors/database.md): queries, writes, transactions, schema steps, and durability.
- [Views](actors/views.md): read a key's database snapshot while a handler writes it.
- [Retries](actors/retries.md): write handlers that run safely from their first line on retry.
- [Calls and sends](actors/calls-and-sends.md): call services, send messages, send in a transaction, and set idempotency
  keys.
- [Long work](actors/long-work.md): keep an attempt alive during slow work, or let it suspend.
- [Cancellation](actors/cancellation.md): how cancellation affects a handler, its calls, and its database.
- [Invocation storage and signals](actors/signals.md): wait for signals and keep state across attempts.

**Agents**

- [Agents on actors](agents/README.md): the layers of a turn and how to choose the key.
- [Conversations](agents/conversations.md): what each framework stores and who can read it.
- [Turns](agents/turns.md): what a turn is, how it ends, and how to stop one.
- [Tools](agents/tools.md): tools that survive retries, run long work, or wait for a person.
- [Known limits](agents/limits.md): current framework behaviours and workarounds.

**Integrations**

- [Choose an integration](integrations/overview.md): how pi, LangGraph, and OpenCode differ.
- [pi](integrations/pi.md), [LangGraph](integrations/langgraph.md), [OpenCode](integrations/opencode.md): install,
  configure, run turns, read history, and define tools.

**Applications**

- [Clients and progress views](applications/clients.md): how your backend sends requests and reads progress.
- [Operations](applications/operations.md): serving, environment variables, data layout, and limits.
- [Testing](applications/testing.md): test without Restate, test agents without a model, or test against a real Restate.

**Architecture**

- [The explicit recovery protocol](architecture/explicit-recovery.md): the wire protocol, the VM, and the path from SQL
  to Restate.
- [The storage engine](architecture/storage-engine.md): head, tail, checkpoints, packs, and the page cache.
- [The SQL engine](architecture/sql-engine.md): reads, commits, and what a process caches across attempts.

**Reference**

- [The specification](semantics.md): every rule for handlers, views, and turns, with rule ids, source locations, and
  tests. Where a page and the specification differ, the specification governs.
- [API map](reference/api.md): every export and where it is explained.
- [Configuration and limits](reference/configuration.md): options, errors, and limits.

## Elsewhere

- [The tutorial](../packages/template/README.md): a wallet built one concept per file, up to a pi assistant.
- Package READMEs: [`@restatedev/actors`](../packages/actors/README.md),
  [`@restatedev/agents`](../packages/agents/README.md), and the native addon's
  [storage](../packages/actors/native/README.md).
- [`internal/`](internal/README.md): historical design notes for code removed before this version, kept so each piece
  can be restored; not documentation of a callable API.
