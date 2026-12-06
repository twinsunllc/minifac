## ADDED Requirements

### Requirement: Opt-in worktree removal when a run succeeds

minifac SHALL resolve a worktree **cleanup policy** for every run that
creates a worktree (`minifac run` in worktree mode, `minifac run --resume`
of a run that recorded one, and each `minifac autorun` run), before the
worktree is created, from the first of these that applies:

1. `--keep-worktree`, or `MINIFAC_KEEP_WORKTREE` set to a value other than
   empty, `0`, `false` or `no`: **keep**.
2. `--cleanup-worktree`: `on_success`.
3. `MINIFAC_WORKTREE_CLEANUP` set to `never` or `on_success`: that value.
4. `worktrees: { cleanup: never | on_success }` in
   `<project-root>/factory.yaml` or `<project-root>/.minifac/config.yaml`,
   where `<project-root>` is the directory minifac was invoked in.
5. `never`.

A `MINIFAC_WORKTREE_CLEANUP` value other than `never` or `on_success`, a
`worktrees:` that is not a mapping, a key under it other than `cleanup`, a
`cleanup` value other than `never` or `on_success`, or `worktrees.cleanup`
set in both files SHALL refuse the run (exit `1`) before a worktree is
created, with a message naming the variable or file.

After the run reaches a terminal status and before the per-change lockfile
is released:

- Under the default (rule 5) minifac SHALL NOT remove the worktree, print
  anything about it, or record anything about it.
- Under `on_success`, when the run's status is `succeeded` and the worktree
  lies under `worktrees_dir`, minifac SHALL run `git worktree remove <path>`
  WITHOUT `--force`, then `git worktree prune`.
- In every other case the worktree SHALL be kept: keep; `never` set
  explicitly; a run that `failed` for any reason (including an escalating
  node's `node_failed`, `budget_exhausted` and `user_quit`); a `parked` run;
  a path outside `worktrees_dir`; and a `git worktree remove` that refuses
  (for example, a tree with modified or untracked files).

minifac SHALL NOT delete the run's branch, its `runs.db` row or events, or
its outputs under `$MINIFAC_HOME/outputs/<run-id>/` on this path.

Whenever the policy was not the default, minifac SHALL print one stderr line,
`[run] worktree removed: <path>; branch <branch> kept` or
`[run] worktree kept: <path>: <reason>`, and append the same text to the
run's event log as a `runner-action` event with a null node id.

The library entry point `runFactory` SHALL NOT apply this policy.

#### Scenario: Default keeps a succeeded run's worktree silently

- **WHEN** no flag, env var or project setting is given and a worktree-mode
  run succeeds
- **THEN** its worktree exists afterwards and no `worktree removed` or
  `worktree kept` line is printed or recorded

#### Scenario: factory.yaml opts in

- **WHEN** `factory.yaml` declares `worktrees: { cleanup: on_success }` and
  a worktree-mode run succeeds with a clean tree
- **THEN** the worktree directory is gone, `git worktree list` does not list
  it, and the branch `run/<change>-<slug>` still exists

#### Scenario: A failed run keeps its worktree under on_success

- **WHEN** cleanup is `on_success` and the run fails
- **THEN** the worktree and branch exist and the kept line names
  `the run failed (<reason>)`

#### Scenario: A dirty tree is kept

- **WHEN** cleanup is `on_success`, the run succeeds, and the worktree has an
  untracked file
- **THEN** the worktree and the file exist and the kept line quotes git's
  refusal

#### Scenario: Keep beats everything

- **WHEN** `factory.yaml` declares `cleanup: on_success` and the run is
  invoked with `--cleanup-worktree --keep-worktree`
- **THEN** the worktree is kept and the kept line names `--keep-worktree`

#### Scenario: The run env beats the project file

- **WHEN** `factory.yaml` declares `cleanup: on_success` and
  `MINIFAC_WORKTREE_CLEANUP=never`
- **THEN** a succeeded run's worktree is kept and the kept line names
  `MINIFAC_WORKTREE_CLEANUP`

#### Scenario: An invalid setting refuses the run

- **WHEN** `factory.yaml` declares `worktrees: { cleanup: always }`
- **THEN** `minifac run` exits `1` naming `worktrees.cleanup` and creates no
  worktree
