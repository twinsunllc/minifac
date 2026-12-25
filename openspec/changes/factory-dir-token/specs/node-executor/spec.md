## ADDED Requirements

### Requirement: Claude executor Python bytecode isolation

The `claude` executor SHALL spawn each node's CLI with the runner's environment
plus `PYTHONDONTWRITEBYTECODE=1` and `PYTHONPYCACHEPREFIX` naming an empty
temporary directory made for that node, both set after the inherited
environment so that it cannot override them. The directory SHALL be removed when
the node ends.

The runner's code-tree check skips `__pycache__`, and Python runs a `.pyc` whose
header matches its source's mtime and size, so without this an earlier node
could plant bytecode beside a checked module that a `claude` gate's Python then
runs. Python started with `-I` or `-E` ignores both variables, and an agent can
unset them in its own shell; neither is covered.

#### Scenario: Planted bytecode does not run in a claude gate

- **WHEN** an earlier node compiles other source into a checked module's
  `__pycache__`, stamped with the module's own mtime and size, and a `claude`
  gate's agent then runs a script that imports that module
- **THEN** the code trees still match, and the script runs the checked source,
  not the planted bytecode

#### Scenario: The inherited environment cannot override the prefix

- **WHEN** the runner's environment sets `PYTHONPYCACHEPREFIX=/planted` and an
  empty `PYTHONDONTWRITEBYTECODE`
- **THEN** each `claude` node's CLI sees `PYTHONDONTWRITEBYTECODE=1` and a
  different, empty `PYTHONPYCACHEPREFIX` directory, and neither directory exists
  after its node ends
