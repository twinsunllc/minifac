## 1. Check

- [x] 1.1 `src/runner/code-trees.ts`: `snapshotCodeTree`, `verifyCodeTrees`,
      `describeCodeTreeChange`
- [x] 1.2 `src/runner/run.ts`: `RunOptions.codeTrees`, recorded before the first
      dispatch and compared before each `command` dispatch
- [x] 1.3 `src/factory/loader.ts`: `LoadedFactory.libraryRoot`

## 2. Python bytecode

- [x] 2.1 `src/executor/command.ts`: `PYTHONDONTWRITEBYTECODE` and a
      `PYTHONPYCACHEPREFIX` directory per command, removed when it ends

## 3. Tests and docs

- [x] 3.1 `src/runner/code-tree-tamper.e2e.test.ts`,
      `src/runner/code-trees.test.ts`, `src/executor/command.test.ts`,
      `src/library/library.test.ts`
- [x] 3.2 ADR 0058, `docs/concepts/Runner.md`, `docs/concepts/Executor.md`,
      `CHANGELOG.md`
