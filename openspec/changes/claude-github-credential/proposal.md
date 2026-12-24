## Why

Scarif's worker withholds the GitHub credential from a `claude` node that
declares `with: { github_credential: none }` (SCARIFW-2159). Under minifac the
claude executor's `with:` is strict, so the same node fails dispatch with
`invalid_with`: the key is an unknown key. A factory that declares it on its
claude nodes (ftp-factory FTP-490 / SR-77) therefore cannot run or validate
under minifac. minifac#122 (SCARIFW-3604) made the `command` executor accept
the key; this does the same for `claude` (SCARIFW-3614).

## What Changes

- **MODIFIED** `node-executor` "Per-node authority controls in claude executor
  `with:`": `with:` accepts an optional `github_credential`, `write` or
  `none`, carried unread. Any other value is `invalid_with` at dispatch and
  names `github_credential`.

Withholding the credential is not this executor's job: the consumer that
builds the node's environment does it. Under minifac's own CLI the key has no
effect: the argv, the spawn options and the stdin envelope are the same as
without it.

## Impact

- `src/executor/claude.ts`, `src/executor/claude.test.ts`,
  `src/executor/claude.load.test.ts`, `docs/concepts/Executor.md`,
  `CHANGELOG.md`.
- A claude node's `with:` is validated at dispatch only, so a bad value is
  not a load error, unlike a command node's.
- A `uses:` node's own `with:` still accepts `secrets` only, so the key goes
  in the step file or on an inline node.
