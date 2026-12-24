## ADDED Requirements

### Requirement: Output digests

`NodeOutputEntry` SHALL carry an optional `sha256`: a lowercase hex SHA-256 of
the output's content. The outputs validator SHALL set it on every entry it
indexes, whatever the output's type:

- `value` and `file`: the digest of the file's bytes. For a `value` it SHALL be
  computed over the same read that was parsed and schema-checked.
- `directory`: the digest of the concatenation of one line per entry at any
  depth that is not itself a directory, sorted by path relative to the output
  directory (`/`-separated, compared by UTF-16 code unit):
  - a regular file: `<relpath>`, a NUL, the digest of its bytes, a newline;
  - a symlink: `<relpath>`, a NUL, `link:`, the digest of the link's target
    string, `:`, the digest of the regular file it resolves to (or `-` when it
    resolves to none), a newline. A link that resolves to a directory SHALL also
    be descended, its entries listed under the link's own path;
  - anything else: `<relpath>`, a NUL, `other`, a newline.

  The names in a directory SHALL be walked in sorted order, and a directory
  reached by more than one path SHALL be listed only at the first, so a cycle of
  links ends. The entry's `size` SHALL be the total size of the regular files the
  digest covers.

A present output whose digest cannot be computed SHALL count as unsatisfied and
SHALL NOT be indexed.

The digests SHALL describe the outputs after the executor's event stream has
ended: the runner SHALL validate a node's outputs then even when the nudge loop
already validated them at a turn boundary.

A `RunStore` MAY rewrite an output's file while it records the node's end only
if it also sets that entry's `sha256` and `size` to those of what it wrote. The entry
handed to `recordNodeOutputs` is the one later dispatches verify against.

#### Scenario: Every indexed output carries its digest

- **WHEN** a node ends with a `value`, a `file` and a `directory` output present
- **THEN** each entry of its `NodeResult.outputs` has a `sha256` of 64 lowercase
  hex characters equal to the digest of what is on disk

#### Scenario: A write after the last turn is what gets digested

- **WHEN** a nudge-capable executor's node rewrites its output after its last
  turn was validated and before its event stream ends
- **THEN** the recorded digest is that of the rewritten file, and a later
  `:read` of it succeeds

### Requirement: A changed output refuses the next dispatch

Before dispatching a node, whatever its executor and whether or not its `with:`
names an output, the runner SHALL compute again the digest of every output that
has a `sha256` in the prior results the node would be handed: every output of
every earlier dispatch, not only each node's latest iteration. It SHALL compare
the output's size with the entry's `size` first, and SHALL NOT read the contents
of one whose size differs. When a size or a digest differs, or an output is missing, unreadable or no longer a regular file (for
`value` and `file`) or directory (for `directory`), it SHALL fail the node about
to be dispatched as every substitution error does: the node is recorded
`failed`, the run ends `node_failed` with that node as `proximateNodeId`, and
nothing of the node is dispatched.

The runner SHALL make the same check when it substitutes
`{{ priorResults.<id>.outputs.<key> }}` or its `:read` form. It SHALL NOT
substitute the changed content, a path to it, or the empty string.

The error SHALL read `output changed after its node finished (node "<id>",
output "<key>", path "<path>", expected sha256 <recorded>, found <found>)`,
where `<found>` is the digest computed, or `<n> bytes where it finished with <m>`
when the size differs, or says why the output could not be read.

For `:read`, the bytes verified SHALL be the bytes substituted. A changed output
that also exceeds the `:read` cap SHALL be reported as changed.

An entry without a `sha256` SHALL NOT be checked, and its tokens SHALL be
substituted.

The check does not cover:

- a node that rewrites its own outputs before it ends: the digest is of what it
  ended with;
- a file changed after the check, while the node that reads it runs;
- a process that can write the run store, such as a node of a run using the
  default SQLite store, and so can change a recorded digest between a park and
  its resume.

#### Scenario: An overwritten value fails the node that reads it

- **WHEN** node A writes `result.json`, node B overwrites that file, and node C
  binds `{{ priorResults.a.outputs.result:read }}`
- **THEN** C is not dispatched, the run ends `failed` with reason `node_failed`
  and `proximateNodeId` C, and the `stderr` event names node A, output `result`,
  the digest A finished with and the digest found

#### Scenario: A node that names no output is checked too

- **WHEN** B overwrites or deletes A's `value` or `file` output, or changes or
  deletes its `directory` output, and C has no `priorResults` token
- **THEN** C is not dispatched and the run fails the same way, so an agent that
  opens paths from the prior-results preamble never reads the replacement

#### Scenario: An output replaced by a huge file is refused without reading it

- **WHEN** A's output is replaced by a sparse file far larger than what A wrote
- **THEN** C fails with both sizes in the error, and the file is not hashed

#### Scenario: A change behind a linked directory is found

- **WHEN** A's `directory` output holds a symlink to a directory, and a file in
  that directory changes after A ends
- **THEN** the output counts as changed

#### Scenario: A path token is checked too

- **WHEN** B deletes A's `result.json`, or adds, changes or removes a file in
  A's directory output, and C binds the output's path token
- **THEN** C fails the same way and never receives the path or an empty string

#### Scenario: An untouched output is substituted as before

- **WHEN** no node writes to A's outputs after A ends
- **THEN** C receives A's content, or its path, and the run succeeds

#### Scenario: The check survives a park and resume

- **WHEN** a run parks before C, A's `result.json` is overwritten while it is
  parked, and the run is resumed at C from its run store
- **THEN** C fails the same way

#### Scenario: An entry without a digest is not checked

- **WHEN** a prior result's entry has no `sha256`
- **THEN** it refuses no dispatch, and its tokens substitute whatever is on disk
