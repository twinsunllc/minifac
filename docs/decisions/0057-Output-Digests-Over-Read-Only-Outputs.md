---
status: accepted
date: 2026-12-24
supersedes: []
superseded-by: null
tags: [decision]
---

# 0057: Detect a changed output by digest, not by a read-only directory

## Context

A finished node's [[Outputs]] stay on disk under
`$MINIFAC_HOME/outputs/<run-id>/<node-id>/<iteration>/`, and later nodes run as
the same user in the same tree. A later node could overwrite an earlier one's
`result.json`, and the node after it would read the replacement as the earlier
node's own (SCARIFW-3610). That matters most where the reader is a gate: an
implementing agent could rewrite the plan, or a review, that a later node grades
it against.

## Decision

The [[Runner]] records a SHA-256 of each declared output when its node ends, and
compares it again whenever a `priorResults.<id>.outputs.<key>` token, with or
without `:read`, is substituted. A difference, or an output that is gone or
unreadable, fails the consuming node before it is dispatched, with an error that
names the producing node, the output, the path and both digests.

- `value` and `file` outputs hash their bytes. A `directory` hashes a sorted
  list of its files' relative paths and digests, so an added, changed, renamed
  or removed file changes it. The exact format is in the `graph-runner` spec's
  "Output digests" requirement and on `digestOutput`.
- `:read` hashes the very bytes it substitutes.
- The digest is kept in runs.db (`node_outputs.sha256`, schema v7), so a run
  resumed after a park is checked too.
- An entry without a digest is not checked: rows from before v7, and resume
  state built by a caller that supplies none.

## Consequences

- A tampered output ends the run loudly instead of feeding a later node. It is
  detected, not prevented, and the original content is not recovered.
- A factory whose node edits an earlier node's output in place breaks at the
  next consumer. The editing node has to declare its own output.
- A `RunStore` that rewrites an output while recording the node's end (Scarif's
  worker masks secrets that way) has to update the entry's `sha256`.
- The outputs of a nudge-capable node are validated once more after its last
  turn, because the digest has to be of what the node finished with. Hashing
  reads each output once when its node ends and once per token naming it.
- Not covered:
  - a node that rewrites its own outputs before it ends;
  - a path token's file changed after the consumer was dispatched;
  - a path an agent takes from the prior-results preamble rather than from a
    token. The preamble shows the digest, but nothing checks it;
  - a digest changed in runs.db itself, which a node running as the same user
    can write. A run that does not resume reads the digests from memory.

## Alternatives considered

- **Make a finished node's directory read-only.** Rejected: every node runs as
  the same user, and the owner of a file can `chmod` it back, or replace it
  through a directory it also owns. A different owner for the finished outputs
  needs root, which minifac does not have and should not need. It would also
  stop the store from rewriting an output with its secrets masked.
- **Snapshot the outputs and read the copy.** Rejected: the copy would live on
  the same disk under the same user, so it would need the same check, and a
  directory output can be large. Holding values in memory covers `:read` but not
  a path token, nor a resume in another process.
- **Compare size and mtime, which were already recorded.** Rejected: `touch -d`
  sets an mtime, and a same-size edit is easy to make.

## Related

- [[Outputs]]
- [[Runs-DB]]
- [[0027-Node-Outputs]]
- [[0028-Node-Outputs-Nudge]]
- [[0041-Failed-Node-Outputs]]
- [[0048-Park-At-Node-Boundary]]
