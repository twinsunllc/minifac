---
tags: [concept]
aliases: [runs-db, runs.db, run-history]
---

# Runs DB

Persistent storage for [[Run]] history. SQLite file at
`~/.minifac/runs.db` (configurable). Survives daemon restarts; lets
the viewer show prior runs; designed to extend for brief state when
[[Auto-Mode]] earns its way in.

## Storage choice

SQLite, not Dolt, not beads. SQL queries cover the realistic uses
("show me all failed verify nodes this month"); WAL mode handles
concurrent writers across processes; one file, no daemon. See
[[0011-SQLite-for-Runs]].

## Location

`~/.minifac/runs.db` — global, machine-local, alongside worktrees
and locks. Run history is per-machine and append-only; doesn't
belong in git. See [[0012-Where-State-Lives]].

## Schema (sketch)

- **runs**: id, factory, brief_path, change, status, reason,
  proximate_node_id, started_at, ended_at, base_branch, worktree_path
- **events**: run_id, seq, node_id, iteration, kind, payload,
  emitted_at
- **node_executions**: run_id, node_id, iteration, status, started_at,
  ended_at, exit_code, sentinel_status, session_id (schema v4) — the
  executor session this node execution ran in. Nullable (a dispatch
  that crashed before announcing one, or that the runner failed before
  spawn, stores `NULL`) and **not** unique: when one node resumes
  another's conversation (see [[Runner#Cross-node session resume]])
  both rows carry the same id. It is the join key from a finished run
  back to the session transcript — which is what makes splitting a
  cascade's cost by model possible after the fact.
- **node_outputs** (schema v3): run_id, node_id, iteration,
  output_key, output_type, path, size, mtime, sha256 (schema v7, nullable;
  what the output is checked against before each later dispatch) — an index of declared
  [[Outputs]] produced per node iteration. Contents stay on disk
  under `~/.minifac/outputs/<run-id>/<node-id>/<iteration>/`; the row
  records location + metadata only.

Exact schema lives in the implementation (the
`run-history-persistence` proposal). Treat the above as an indication
of intent.

## Future-proofing

The schema deliberately has room for brief state — `ready`,
`in-progress`, `blocked-on-deps`, `done` — so the `brief-deps-and-state`
change can extend `runs.db` rather than introduce a new store. The
[[Brief]] file remains the *intent*; the [[Runs-DB]] holds the
*runtime state*.

## Access

- The [[Runner]] writes runs + events as they happen
- The daemon viewer reads from here for prior-run replay
- `minifac runs` / `minifac runs show <id>` query and replay from the
  terminal (with `--follow` to tail an in-flight run)
- Future: `auto-mode` queries "which briefs are ready to claim"

## Pluggability

The storage interface is pluggable. SQLite is the only shipped adapter.
A [[Dolt]] adapter is deferred (git-versioning isn't actually useful
for append-only machine-generated data). A [[Beads]] adapter could
slot in if richer state semantics earn their way.

## Related

- [[Run]] — what's stored here
- [[Runner]] — what writes here
- [[Worktree]] — sibling concept in `~/.minifac/`
- [[0011-SQLite-for-Runs]]
- [[0012-Where-State-Lives]]
