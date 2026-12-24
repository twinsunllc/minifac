## Why

Every node of a run writes under the same `$MINIFAC_HOME/outputs/<run-id>/`
tree as the same user, so a later node can overwrite a finished node's outputs.
minifac indexed each output's path, size and mtime and never compared them, so
a node after that read the replacement as if the first node had written it
(SCARIFW-3610).

## What Changes

- **ADDED** `graph-runner` "Output digests": each indexed output carries the
  SHA-256 of what its node finished with.
- **ADDED** `graph-runner` "A changed output refuses the next dispatch": before
  each dispatch every earlier output is checked, whether or not the node names
  it in a token, and one that no longer matches its size and digest fails that
  node.
- **ADDED** `run-storage` "Schema v7 adds `sha256` to `node_outputs`", so the
  check survives a park and resume.

Why a digest and not a read-only directory: ADR 0057.

## Impact

- `src/factory/schema.ts`, `src/runner/outputs.ts`, `src/runner/substitute.ts`,
  `src/runner/run.ts`, `src/runner/resume.ts`, `src/storage/`, and their tests.
- A factory in which a later node edits or deletes an earlier node's output now
  fails at the node after it. Such a node has to declare its own output.
- A `RunStore` that rewrites an output's file while it records the node's end
  has to update the entry's `sha256` and `size`, or the next node fails.
- An entry without a `sha256` (a row written before v7, a store or resume
  caller that supplies none) is not checked.
- Every declared output is read once more when its node ends, once before each
  later dispatch, and once per token that names it.
