## Why

A command node that diffs a run's work against its base has to find that base
in a checkout an earlier agent node could write to. A local `main`, a moved
`refs/remotes/origin/main` and a `refs/replace/*` object each change what such
a node reads (SCARIFW-3607). The base has to be a value the caller recorded
before any node ran, kept outside the checkout and handed to the node.

## What Changes

- **ADDED** `graph-runner` "Recorded base commit": `RunOptions.runBaseSha`, the
  token `{{ run.base_sha }}`, and `MINIFAC_BASE_SHA` in every command's
  environment. The token fails the node when the run has no recorded base.
- **ADDED** `graph-runner` "Command nodes ignore git replace objects":
  `GIT_NO_REPLACE_OBJECTS=1` in every command's environment.

## Impact

- `src/runner/run.ts`, `src/runner/substitute.ts`, `src/executor/types.ts`
  (comment only), and their tests.
- `run.base_sha` is the one `run.*` token that throws when it is absent. A step
  that does not name it is unaffected.
- Every command node gains the two variables. A command that relied on
  `refs/replace/*` stops seeing the replacements.
- minifac stores nothing: a caller that resumes a run passes the value it
  recorded at the first start.
