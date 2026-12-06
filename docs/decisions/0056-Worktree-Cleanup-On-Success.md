---
status: accepted
date: 2026-12-06
supersedes: []
superseded-by: null
tags: [decision]
---

# 0056: Opt-in removal of a run's worktree when the run succeeds

## Context

[[0010-Worktree-Cleanup-Hybrid]] keeps every [[Worktree]] for at least
seven days and rejected removing a run's worktree on success ("too eager;
merged status often isn't true until after the user merges"). That
rejection reasoned about the branch. In practice the worktree, not the
branch, holds the disk: a host running local `minifac run`s accumulated 13
run worktrees of about 1.2 GiB each, 16 GiB in all, every one of them from
a finished run (case global:disk-cleanup-1206). A succeeded run's work is
its commits, and they live on its branch, which `minifac merge` ships
without reading the worktree.

## Decision

A **cleanup policy** decides a finished run's worktree, before the
per-change lockfile is released. It is `never` (the default) or
`on_success`. The default leaves behaviour exactly as it was: nothing is
removed, printed or recorded.

Resolution, highest first:

1. `--keep-worktree`, or `MINIFAC_KEEP_WORKTREE` set to anything other than
   empty, `0`, `false` or `no`: keep, whatever else says.
2. `--cleanup-worktree` (means `on_success`), then
   `MINIFAC_WORKTREE_CLEANUP=never|on_success`.
3. `worktrees: { cleanup: never | on_success }` in the project's
   `factory.yaml` or `.minifac/config.yaml` (the two files a `library:` may be
   declared in, read from the directory `minifac run` is invoked in; setting
   it in both is an error, as it is for `library:`). The block takes only
   `cleanup`; any other key or value is a load error naming the file.
4. `never`.

An invalid setting (file or env var) refuses the run with exit `1` before a
worktree is cut.

Under `on_success`:

- **Removed** only when the run's terminal status is `succeeded`, by
  `git worktree remove <path>` and then `git worktree prune`. The branch
  `run/<change>-<slug>`, the run's `runs.db` row and events, and everything
  under `$MINIFAC_HOME/outputs/<run-id>/` are kept.
- **Kept** in every other case:
  - the run `failed`, whatever the reason: `node_failed` (which is how an
    escalating node ends a run, [[0042-Resume-At-Node]]), `budget_exhausted`,
    `graph_drained`, `unknown_executor`, `resume_unknown_node`, `user_quit`;
  - the run `parked` at a node boundary ([[0048-Park-At-Node-Boundary]]);
  - the run threw before it reached a terminal status;
  - the worktree has modified or untracked files: git refuses to remove it
    without `--force`, and minifac never passes `--force` here;
  - the path is not under `worktrees_dir` (an in-place run's cwd is never a
    candidate; `--keep-worktree` and `--cleanup-worktree` are refused with
    `--in-place`).

`minifac run --resume` needs the recorded worktree and refuses when it is
gone, so every state a resume continues from keeps it. A resume of a
succeeded run whose worktree was removed names the command that restores
it (`git worktree add <path> <branch>`).

Whenever the policy was set by anything but the default, the decision is
printed as `[run] worktree removed: …` / `[run] worktree kept: …: <reason>`
and appended to the run's event log as a `runner-action` event with no node,
which `minifac runs show <id>` prints as `[runner] …`.

It applies to `minifac run` (worktree mode), `minifac run --resume`, and
`minifac autorun` (which takes both flags). It does not apply to the library
entry point `runFactory`: a caller that cuts its own worktree (Scarif's
droid) owns that worktree's lifecycle.

## Consequences

- A project or host that opts in no longer pays a working tree of disk per
  succeeded run; a failed or parked one still does, until
  `minifac prune --failed` or the hybrid policy.
- Nothing changes for anyone who does not opt in, so the release is a minor.
- `minifac prune` keeps its own policy and still deletes the branch it owns
  ([[0019-Run-Scoped-Branches]]); this path never deletes one.

## Alternatives considered

- **On by default.** The first cut. Rejected by the captain (2026-12-06):
  a default change to what a run leaves on disk is not semver-safe in a
  minor, and a person who relied on the tree being there would lose it.
- **Remove with `--force`.** Rejected: it discards uncommitted work, the one
  thing that cannot be recovered from the branch.
- **A global `~/.minifac/config.yaml` setting.** Not now: the env var covers
  a host-wide opt-in, and the project file covers a factory.
- **A `minifac prune --succeeded` selector for the backlog.** Deferred:
  `prune` deletes branches, this policy keeps them, and folding both into one
  verb needs its own decision. Existing worktrees can be removed by hand with
  `git worktree remove`.

## Related

- [[Worktree]]
- [[0010-Worktree-Cleanup-Hybrid]]
- [[0019-Run-Scoped-Branches]]
- [[0042-Resume-At-Node]]
- [[0048-Park-At-Node-Boundary]]
