## Why

Several factories' gate steps read their own scripts from the factory
repository's clone under the run's cwd (`<cwd>/<name>-factory/`). That clone is
there only because the repository is attached to the work item: a node of the run
can write it, it sits at the branch the run works on rather than the pinned
factory ref, and it is not a code tree. A node of the run could therefore edit the
scripts that later judge it. And the code-tree check of ADR 0058 ran only before
`command` nodes, so a `claude` gate reading the factory's scripts was not checked
at all (SCARIFW-3628, a follow-up of SCARIFW-3612 and SCARIFW-3623).

## What Changes

- **ADDED** `graph-runner` "Pinned factory directory": `runFactory` takes
  `factoryDir`, an absolute path the embedder names. `{{ run.factory_dir }}`
  resolves to it and every command's env carries `MINIFAC_FACTORY_DIR`. With no
  `factoryDir` the token fails the node that binds it, as `run.base_sha` does,
  and a relative `factoryDir` makes `runFactory` throw.
- **ADDED** `factory-schema` "Cwd-relative factory path warning": the loader
  warns (`cwd_factory_path`) on a node that names `<name>-factory` relative to the
  run's cwd. It is never a load error.
- **ADDED** `node-executor` "Claude executor Python bytecode isolation": each
  `claude` node gets an empty `PYTHONPYCACHEPREFIX` of its own and
  `PYTHONDONTWRITEBYTECODE=1`, as each command already does, because the
  code-tree check skips `__pycache__`.
- **CHANGED** the code-tree check (change `code-tree-digests`, not yet archived,
  amended in place): it runs before every dispatch, whatever the executor, not
  only before `command` nodes.

Why, and the alternatives: ADR 0059.

## Impact

- `src/runner/run.ts`, `src/runner/substitute.ts`, `src/executor/types.ts`,
  `src/executor/claude.ts`,
  `src/factory/cwd-factory-paths.ts` (new), `src/factory/loader.ts`,
  `src/index.ts`, and their tests.
- A graph whose node writes into a checked tree now fails at its next node of any
  kind, where before it failed only at its next `command` node.
- `minifac run` and `minifac serve` pass no `factoryDir`, so a factory there that
  binds `{{ run.factory_dir }}` fails at that node.
