## ADDED Requirements

### Requirement: Code trees are checked before every dispatch

`runFactory` SHALL accept `codeTrees`, a list of `{ label, root }` naming
directories whose files a node may execute or read. When the loaded factory
pins a library, the runner SHALL add the library's materialized tree with the
label `library`. It SHALL NOT add the project root itself. A root named twice
SHALL be checked once, under its first label.

Before the first dispatch of a run, and before the first dispatch of a resumed
run, the runner SHALL record for each tree its root with every symlink resolved,
and for every entry under it, at any depth:

- a directory: that it is one;
- a regular file: its size, whether any executable bit is set, and the SHA-256
  of its bytes;
- a symlink: its target string. A symlink SHALL NOT be followed;
- anything else: that it is something else.

A directory named `.git` or `__pycache__` SHALL be left out with everything in
it. A symlink or a file of either name SHALL be recorded. A root that does not
exist SHALL be recorded as absent, and an entry that cannot be read as
unreadable.

Before dispatching any node, whatever its executor, the runner SHALL compare
every tree with its record. (SCARIFW-3612 checked only `command` nodes;
SCARIFW-3628, change `factory-dir-token`, widened it: a `claude` gate reads, and
may run, the factory's scripts, and a node that judges the run must not be handed
scripts the run itself rewrote.) When an entry was added, removed or differs, or the
root resolves elsewhere, appeared or is gone, it SHALL fail the node about to be
dispatched: the node is recorded `failed`, the run ends `node_failed` with that
node as `proximateNodeId`, and nothing of the node is dispatched. It SHALL
compare everything but file contents across a tree before it reads any file in
that tree.

The runner SHALL emit one `stderr` event for that node, a single line reading
`code_tree_changed: <label> <relpath>: recorded <what>, found <what> (path
"<absolute path>")`. `<relpath>` SHALL be `.` for the root. A name read from disk
SHALL be escaped as in a JSON string, so that it cannot break the line.

The check does not cover:

- a file changed after the check, while the node runs;
- code outside the trees, or where a symlink in a tree leads;
- `.git` directories, and a file in `__pycache__` a command names by path;
- a tree already changed when the run starts or resumes.

#### Scenario: A rewritten script fails the command node

- **WHEN** an agent node rewrites `skills/x/scripts/gate.sh` in a checked tree
  `factory`, directly or through a symlink to it, and a `command` node follows
- **THEN** the command node is not dispatched, the run ends `failed` with reason
  `node_failed` and that node as `proximateNodeId`, and the `stderr` line begins
  `code_tree_changed: factory skills/x/scripts/gate.sh:`

#### Scenario: A replaced symlink fails the command node

- **WHEN** a checked tree holds a symlink `x` and an agent node points it
  elsewhere, or replaces the tree's root with a symlink
- **THEN** the next `command` node fails the same way, naming `x`, or `.` for the
  root

#### Scenario: A changed size is reported before any file is read

- **WHEN** one file in a checked tree changes size, and only the contents of
  another change
- **THEN** the change reported is the first file's, with both sizes, and no file
  is hashed

#### Scenario: Bytecode left by an agent is not a difference

- **WHEN** an agent node's Python writes a `__pycache__` directory into a checked
  tree
- **THEN** the next `command` node is dispatched

#### Scenario: A resumed run is checked

- **WHEN** a parked run is resumed at a `command` node, and a checked tree changes
  after the trees are recorded and before that node is dispatched
- **THEN** the node fails the same way

#### Scenario: A claude gate after a rewritten script

- **WHEN** an agent node rewrites a script in a checked tree, and the next node's
  executor is `claude`
- **THEN** that node is not dispatched, its executor is never called, and the
  `stderr` line begins `code_tree_changed:` and names the script

#### Scenario: Without code trees nothing is compared

- **WHEN** a caller passes no `codeTrees` and the factory pins no library
- **THEN** no dispatch is refused for a change to a file it executes
