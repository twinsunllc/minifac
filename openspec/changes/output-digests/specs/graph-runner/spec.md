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
    resolves to none), a newline. A link to a directory SHALL NOT be descended;
  - anything else: `<relpath>`, a NUL, `other`, a newline.

A present output whose digest cannot be computed SHALL count as unsatisfied and
SHALL NOT be indexed.

The digests SHALL describe the outputs after the executor's event stream has
ended: the runner SHALL validate a node's outputs then even when the nudge loop
already validated them at a turn boundary.

A `RunStore` MAY rewrite an output's file while it records the node's end only
if it also sets that entry's `sha256` to the digest of what it wrote. The entry
handed to `recordNodeOutputs` is the one later substitutions verify against.

#### Scenario: Every indexed output carries its digest

- **WHEN** a node ends with a `value`, a `file` and a `directory` output present
- **THEN** each entry of its `NodeResult.outputs` has a `sha256` of 64 lowercase
  hex characters equal to the digest of what is on disk

#### Scenario: A write after the last turn is what gets digested

- **WHEN** a nudge-capable executor's node rewrites its output after its last
  turn was validated and before its event stream ends
- **THEN** the recorded digest is that of the rewritten file, and a later
  `:read` of it succeeds

### Requirement: Substitution refuses a changed output

Before substituting `{{ priorResults.<id>.outputs.<key> }}` or its `:read` form,
the runner SHALL compute the output's digest again when its entry has a
`sha256`. When the digest differs, or the output is missing, unreadable or no
longer a regular file (for `value` and `file`) or directory (for `directory`),
it SHALL fail the node whose `with:` binds the token as every substitution error
does: the node is recorded `failed`, the run ends `node_failed` with that node
as `proximateNodeId`, and nothing of the node is dispatched. It SHALL NOT
substitute the changed content, a path to it, or the empty string.

The error SHALL read `output changed after its node finished (node "<id>",
output "<key>", path "<path>", expected sha256 <recorded>, found <found>)`,
where `<found>` is the digest computed or says why none could be.

For `:read`, the bytes verified SHALL be the bytes substituted. A changed output
that also exceeds the `:read` cap SHALL be reported as changed.

An entry without a `sha256` SHALL be substituted without a check.

The check does not cover:

- a node that rewrites its own outputs before it ends: the digest is of what it
  ended with;
- a consumer that opens a substituted path later than the check, made when the
  consumer was dispatched;
- output paths an agent reads out of the prior-results preamble of its prompt,
  which no token substituted. The preamble carries each entry's `sha256`;
- a process that can write the run store, such as a node of a run using the
  default SQLite store, and so can change a recorded digest between a park and
  its resume.

#### Scenario: An overwritten value fails the node that reads it

- **WHEN** node A writes `result.json`, node B overwrites that file, and node C
  binds `{{ priorResults.a.outputs.result:read }}`
- **THEN** C is not dispatched, the run ends `failed` with reason `node_failed`
  and `proximateNodeId` C, and the `stderr` event names node A, output `result`,
  the digest A finished with and the digest found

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
- **THEN** its tokens substitute whatever is on disk
