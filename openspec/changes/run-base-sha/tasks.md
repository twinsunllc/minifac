## 1. Base commit

- [x] 1.1 `src/runner/run.ts`: `RunOptions.runBaseSha`, accepted only as a full
      lowercase hex object id
- [x] 1.2 `src/runner/substitute.ts`: `{{ run.base_sha }}`, throwing when absent
- [x] 1.3 `src/runner/run.ts`: `MINIFAC_BASE_SHA` in every command's env

## 2. Replace objects

- [x] 2.1 `src/runner/run.ts`: `GIT_NO_REPLACE_OBJECTS=1` in every command's env

## 3. Tests and docs

- [x] 3.1 `src/runner/substitute.test.ts` and `src/runner/run.base-sha.test.ts`
- [x] 3.2 `docs/concepts/Factory.md`, `docs/concepts/Executor.md`, `CHANGELOG.md`
