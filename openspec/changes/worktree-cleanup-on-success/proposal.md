## Why

Run worktrees accumulate: a host running local `minifac run`s held 13 run
worktrees of about 1.2 GiB each, 16 GiB in all, every one from a finished run
(case global:disk-cleanup-1206). The hybrid prune policy (ADR 0010) keeps
every worktree for seven days and never removes an unmerged one, so nothing
removes them. A succeeded run's work is its commits on its branch; the
worktree is dead weight once the run succeeds. The captain ordered removal on
success, then amended it (2026-12-06): opt-in, default off, so the release is
a semver-safe minor.

## What Changes

- **ADDED** `worktree-management` "Opt-in worktree removal when a run
  succeeds": a cleanup policy `never` (default) | `on_success`, resolved from
  `--keep-worktree` / `MINIFAC_KEEP_WORKTREE` (keep, highest), then
  `--cleanup-worktree`, then `MINIFAC_WORKTREE_CLEANUP`, then
  `worktrees: { cleanup: ... }` in the project's `factory.yaml` or
  `.minifac/config.yaml`, then `never`. Under `on_success` only a
  `succeeded` run's worktree is removed (`git worktree remove`, no `--force`,
  then `git worktree prune`); the branch, run record and outputs are kept.
- **ADDED** `run-cli` "`--cleanup-worktree` and `--keep-worktree`" on
  `minifac run` (including `--resume`) and `minifac autorun`.
- **ADDED** `run-cli` "`minifac runs show` prints node-less runner actions".
- `minifac run --resume` of a run whose worktree is gone names the
  `git worktree add <path> <branch>` command that restores it.
- ADR 0056.

## Impact

- `src/worktree/cleanup.ts` (new), `src/cli.ts`, `src/cli/run-brief.ts`,
  `src/cli/autorun.ts`, `src/cli/resume-run.ts`, `src/cli/runs.ts`, tests,
  `docs/CLI.md`, `docs/concepts/Worktree.md`, `CHANGELOG.md`.
- Inert unless a project, run or host opts in. `runFactory` (the library entry
  point Scarif's droid uses) is unchanged.
