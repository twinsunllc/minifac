## 1. Digests

- [x] 1.1 `src/factory/schema.ts`: `NodeOutputEntry.sha256`
- [x] 1.2 `src/runner/outputs.ts`: `digestOutput`, and a digest on every entry
      `validateDeclaredOutputs` indexes
- [x] 1.3 `src/runner/run.ts`: validate again after the stream drains instead of
      reusing the nudge loop's last scan

- [x] 1.4 `src/runner/outputs.ts`: `scanOutput` walks a directory itself, so a
      link to a directory is followed on every Node version and a cycle ends

## 2. Verification

- [x] 2.1 `src/runner/substitute.ts`: verify before a path or `:read`
      substitution
- [x] 2.2 `src/runner/run.ts`: verify every prior output before each dispatch
- [x] 2.3 `src/runner/substitute.ts`: compare the size before hashing

## 3. Storage

- [x] 3.1 `src/storage/migrations/0007_add_node_output_sha256.sql` and its
      inline mirror
- [x] 3.2 `src/storage/sqlite.ts`, `src/storage/run-store.ts`,
      `src/runner/resume.ts`: write, read and rebuild `sha256`

## 4. Tests and docs

- [x] 4.1 `src/runner/output-tamper.e2e.test.ts`, and the unit tests of the
      files above
- [x] 4.2 ADR 0057, `docs/concepts/Outputs.md`, `docs/concepts/Runs-DB.md`,
      `CHANGELOG.md`
