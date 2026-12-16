# The storage engine

Each key's database consists of SQLite pages stored in the actor's Restate state and, for large databases, tiered to an
object store. The storage engine in `restate-sdk-shared-core` maps these pages onto a five-operation key/value store
(`get`, `put`, `delete`, `sync`, `keys`) backed by the attempt's VM
([the explicit recovery protocol](explicit-recovery.md#from-sql-to-restate)). Full format notes live in the Rust crate
under `src/state/docs/`.

## The layout

A database at version `n` is the sum of checkpoint `c` and the tail of commits after it:
`state(n) = checkpoint(c) + tail(c+1..n)`.

```mermaid
flowchart TB
    Head["v22/head: the one key that changes"]
    Head -->|"checkpoint"| M2["manifest c2"]
    Head -->|"previous, kept for views"| M1["manifest c1"]
    Head -->|"tail"| Tail["tail entries c2+1 .. n"]
    M2 --> L0["L0 packs, in Restate"]
    M2 --> L1["L1 packs, in the object store"]
    L0 -.-> Cache["the process's page cache: memory and disk"]
    L1 -.-> Cache
```

| Key                               | What                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `v22/head` (`v22/db/<name>/head`) | the version, the current and previous checkpoints, the tail's entries; written by every commit      |
| `v22/tail/<v>-<nonce>/<part>`     | one commit: the pages it changed, each as a zstd diff against its previous image, in parts of 1 MiB |
| `v22/manifest/<v>-<nonce>/<part>` | one checkpoint: its packs and where each page is in them                                            |
| `v22/pack/l0/<v>-<nonce>/<part>`  | a pack kept in Restate                                                                              |
| `<base>/<segment>/l1/<v>-<nonce>` | a pack in the object store                                                                          |

- Every key except the head is immutable and includes a random nonce: caches never serve stale values, and a stale
  writer cannot overwrite a newer pack.
- Each commit writes one tail entry and updates the head in a single atomic group, becoming durable once Restate
  acknowledges the group.
- When the tail reaches 128 entries or 1 MiB (or less on a small database), a checkpoint folds the tail into a pack and
  a manifest and starts a fresh tail.

## Packs

- Packs group pages into 4-page frames compressed together. When a checkpoint updates a page inside an existing frame,
  it writes a single-page patch against that frame as long as patches stay at or below half the frame's size; beyond
  that threshold, it rewrites the full frame. Patches are never chained, so reading any page requires at most one frame
  and one patch.
- Databases of 16 pages or fewer are read in full when opened.
- Each checkpoint compacts packs that are less than half live, starting with the sparsest and moving up to 64 MiB per
  checkpoint.

## The object store

- When `RESTATE_SQL_OBJECT_STORE` is set and the L0 packs in Restate plus the tail reach `RESTATE_SQL_L0_BYTES` (4 MiB
  by default; 0 tiers every checkpoint), the checkpoint merges them into a single L1 pack in the object store. Packs
  never move back from L1 to L0.
- If an object store upload fails, the commit remains in the tail and checkpointing backs off up to once every 64
  flushes.
- Each database namespace (`<service>/<key>` and database name) maps to one object store directory: letters `a-z`,
  digits, and `-` are kept as-is, other bytes are escaped, and names over 128 bytes are truncated with a SHA-256 suffix.
  No key's directory nests inside another's.

## Two checkpoints, and garbage

- The head references both the current and previous checkpoints plus all tail entries since the previous checkpoint. A
  view reads its snapshot within that two-checkpoint window without locking; if handlers complete two further
  checkpoints before the view finishes, its snapshot expires ([views](../actors/views.md)).
- After each checkpoint, packs not referenced by either manifest are deleted. The engine lists the object store only
  when a checkpoint resides there or has just dropped an L1 pack reference.

## The page cache

- Each process maintains one shared page cache in memory (`RESTATE_SQL_CACHE_MEMORY`, 256 MiB) and on disk
  (`RESTATE_SQL_CACHE_DISK`, 1 GiB). It caches only immutable objects — manifests, tail entries, L0 packs, and byte
  ranges of L1 packs — while always taking the head sent by Restate.
- Cache keys include each database's random id so a single process can serve multiple Restate clusters.
- The memory budget also bounds what the process retains per database between attempts: its latest committed state and
  a parked SQL engine ([the SQL engine](sql-engine.md#what-the-process-keeps)). If another commit has overtaken a
  state since it opened, that state is refused rather than overwriting the newer one. If an earlier commit's outcome is
  uncertain, the next open syncs with Restate before running.

Next: [the SQL engine](sql-engine.md).
