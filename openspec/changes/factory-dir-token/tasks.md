## 1. Token

- [x] 1.1 `src/runner/run.ts`: `RunOptions.factoryDir`, refused when relative,
      `run.factory_dir` in the run scope, `MINIFAC_FACTORY_DIR` in every command's
      env
- [x] 1.2 `src/runner/substitute.ts`: `run.factory_dir`, failing closed when absent
- [x] 1.3 `src/runner/run.ts`: substitute a node's `cwd` inside the try that
      fails the node on a `TemplateSubstitutionError`, so a `cwd` token without
      its value fails the node and finalizes the run

## 2. Code trees before every dispatch

- [x] 2.1 `src/runner/run.ts`: compare the trees before every dispatch, not only
      `command` ones
- [x] 2.2 Amend `code-tree-digests`' graph-runner delta in place

## 3. Warning

- [x] 3.1 `src/factory/cwd-factory-paths.ts`, `src/factory/loader.ts`,
      `src/index.ts`: `cwd_factory_path`

- [x] 3.2 `src/factory/cwd-factory-paths.ts`: also `$PWD/`, `${PWD}/`,
      `$(pwd)/` and `"{{ run.cwd }}"/`

## 4. Tests and docs

- [x] 4.1 `src/runner/run.factory-dir.test.ts`, `src/runner/substitute.test.ts`,
      `src/runner/code-tree-tamper.e2e.test.ts`,
      `src/factory/cwd-factory-paths.test.ts`
- [x] 4.2 ADR 0059, `docs/concepts/Runner.md`, `docs/concepts/Factory.md`,
      `docs/concepts/Step.md`, `docs/concepts/Executor.md`, `CHANGELOG.md`

## 5. Claude nodes' Python bytecode

- [x] 5.1 `src/executor/claude.ts`: an empty `PYTHONPYCACHEPREFIX` per node and
      `PYTHONDONTWRITEBYTECODE=1`, set after the inherited environment
- [x] 5.2 `src/executor/claude.test.ts`, `src/runner/code-tree-tamper.e2e.test.ts`
      (planted bytecode under a command gate and a claude gate, with contrasts)
- [x] 5.3 ADR 0058 and 0059, `docs/concepts/Executor.md`, `docs/concepts/Runner.md`
