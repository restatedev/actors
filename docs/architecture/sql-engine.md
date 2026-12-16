# The SQL engine

Above the storage engine sits the SQL engine in `restate-sdk-shared-core`: `turso_core`, Turso's Rust SQLite-compatible
engine, running over a custom virtual file layer (`KvIo`).

## Two files

| File            | Kept in                                        | Holds                                  |
| --------------- | ---------------------------------------------- | -------------------------------------- |
| `object.db`     | the storage engine's file `db`, of 4 KiB pages | the database                           |
| `object.db-wal` | memory only, up to 256 MiB                     | a transaction's pages until it commits |

```mermaid
flowchart TB
    Query["a statement or transaction"] --> Turso["turso_core"]
    Turso -->|"reads and writes"| KvIo["KvIo"]
    KvIo -->|"up to 16 reads at once"| State["file db: page cache, L0, L1"]
    KvIo --> Wal["the WAL, in memory"]
    Wal -->|"at commit: wal_checkpoint(TRUNCATE)"| Commit["one atomic group to Restate"]
```

- Reads satisfied by the in-memory WAL, open state, or page cache return immediately. Cold page misses are queued and
  fetched in batches of up to 16 concurrent reads rather than one round trip per page.
- Before compressing modified pages at commit, the engine zeroes unused free space inside each B-tree page (left by
  deleted rows) so the zstd diff against the prior page image encodes only live changes.
- A view opens its database session with `PRAGMA query_only`. Any schema steps applied to an unwritten key stay in the
  view's memory and are discarded when the view ends.

## A commit

1. The in-memory WAL folds into `object.db`, in memory.
2. Modified pages are handed to the storage engine as a new tail entry ([the layout](storage-engine.md#the-layout)).
3. The page writes, updated head, and any `tx.send` messages are sent in one atomic group named `commit` (nested under
   the active span in Restate's UI). Pages exceeding the 8 MiB group limit are written before the group opens
   ([the VM](explicit-recovery.md#the-vm)).
4. A transaction that modifies no pages but queues `tx.send` messages sends an atomic `commit` group containing only
   those sends.

## What the process keeps

- **Statements in place.** Every statement begins executing on the JavaScript thread. If it requires I/O or heavy work
  (opening the database, compiling SQL, fetching a cold page, committing, or running a statement that previously took
  250 µs or longer), execution shifts to the native addon's worker pool while the JavaScript thread continues.
- **Engines between attempts.** When an attempt ends cleanly at the key's latest head with no open transaction and
  having run no `PRAGMA`, `ATTACH`, `DETACH`, or `TEMP` statement, its engine is parked in the page cache's memory
  (using at most 64 MiB across parked engines). The key's next attempt at that same head reuses the parked engine
  without re-reading the schema.
- **Compiled statements, across keys.** Keys sharing an identical schema share a pool of up to 1024 compiled statements
  in all, across up to 256 schemas. Schema DDL and session-state statements (`PRAGMA`, `ATTACH`, `DETACH`, `TEMP`,
  `ANALYZE`, `VACUUM`, `REINDEX`, `EXPLAIN`) are never shared.

Next: [the API map](../reference/api.md).
