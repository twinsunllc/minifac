## ADDED Requirements

### Requirement: `--cleanup-worktree` and `--keep-worktree`

`minifac run` (with or without `--resume`) and `minifac autorun` SHALL accept
`--cleanup-worktree` and `--keep-worktree`, which set the worktree cleanup
policy as the `worktree-management` requirement "Opt-in worktree removal
when a run succeeds" defines. With an in-place run (`--in-place` or a brief's
`mode: in-place`), either flag SHALL exit `1` naming the flag.

`minifac run --resume` of a run whose recorded worktree is gone SHALL, when
the run recorded a branch, name `git worktree add <path> <branch>` in its
refusal.

#### Scenario: --keep-worktree with --in-place is refused

- **WHEN** `minifac run <brief> --in-place --keep-worktree` is invoked
- **THEN** the CLI exits `1` with `--keep-worktree is not meaningful with an
  in-place run`

### Requirement: `minifac runs show` prints node-less runner actions

`minifac runs show <id>` (without `--json`) SHALL render a `runner-action`
event as `[runner] <line>` on stderr when its node id is null, and as
`[runner] <nodeId> iter=<n>: <line>` otherwise. It SHALL NOT read the run's
worktree, so a run whose worktree was removed shows like any other.

#### Scenario: A removed worktree shows

- **WHEN** a run's worktree was removed on success and `minifac runs show
  <id>` is invoked
- **THEN** it exits `0` and prints `[runner] worktree removed: <path>; branch
  <branch> kept`
