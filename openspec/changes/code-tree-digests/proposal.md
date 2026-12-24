## Why

A `command` node runs scripts from the factory's checkout, often through a
`.claude/skills/<name>` symlink, with the credentials in its environment. An
agent node earlier in the run executes as the same user and can rewrite the
script or replace the symlink, and nothing compared either with what the run
started with (SCARIFW-3612).

## What Changes

- **ADDED** `graph-runner` "Code trees are checked before every command
  dispatch": the directories a caller names in `codeTrees`, and the pinned
  library's tree, are recorded before the first dispatch and compared before
  each `command` dispatch. A difference fails that node before it starts.
- **ADDED** `command-executor` "Python bytecode isolation": the check skips
  `__pycache__`, so a command's Python must not read one.

Why a check and not a read-only directory, and what it does not cover: ADR 0058.

## Impact

- `src/runner/code-trees.ts` (new), `src/runner/run.ts`,
  `src/executor/command.ts`, `src/factory/loader.ts`, `src/index.ts`, and their
  tests.
- A run from the CLI passes no `codeTrees`: its project is the repository it is
  changing. Only a pinned library's tree is checked there.
- A factory whose nodes write into a checked tree fails at its next `command`
  node.
