## Why

Scarif's worker withholds the GitHub credential from a `claude` node that
declares `with: { github_credential: none }` (SCARIFW-2159). A `command` node
cannot ask for the same: this executor's `with:` is strict, so the key is an
unknown-key load error. A command step that runs code a pull request
introduced (a verify gate, say) therefore runs with the job's token
(SCARIFW-3604).

## What Changes

- **MODIFIED** `command-executor` "Command executor `with:` schema": `with:`
  accepts an optional `github_credential`, `write` or `none`, carried unread
  as `secrets` is. Any other value is a load error at
  `with.github_credential`, and `invalid_with` at dispatch.

Withholding the credential is not this executor's job: the consumer that
builds the node's environment does it (scarif-worker, SCARIFW-3604). Under
minifac's own CLI the key has no effect.

## Impact

- `src/executor/command.ts`, its two test files, `docs/concepts/Executor.md`,
  `CHANGELOG.md`.
- A `uses:` node's own `with:` still accepts `secrets` only, so the key goes
  in the step file or on an inline node.
