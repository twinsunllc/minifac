## ADDED Requirements

### Requirement: Python bytecode isolation

Every command SHALL run with `PYTHONDONTWRITEBYTECODE=1` and with
`PYTHONPYCACHEPREFIX` naming an empty temporary directory made for that command.
The executor SHALL set both after the caller's `commandEnv`, so that neither an
inherited nor a supplied value survives. It SHALL remove the directory when the
command ends, and when the consumer stops iterating. A failure to remove it SHALL
NOT change the node's outcome.

The runner's code-tree check skips `__pycache__`, and Python runs a `.pyc` whose
recorded mtime and size match its source, so without this a planted one would run
in place of the module that was checked. Python started with `-I` or `-E` ignores
both variables and is not covered.

#### Scenario: Planted bytecode does not run

- **WHEN** a module's `__pycache__` holds bytecode of other source whose header
  matches the module's mtime and size, and a command imports the module
- **THEN** the module's own source runs

#### Scenario: Each command has its own cache

- **WHEN** a node runs two commands and `commandEnv` sets both variables for each
- **THEN** each command sees `PYTHONDONTWRITEBYTECODE=1` and a different, empty
  `PYTHONPYCACHEPREFIX` directory, and neither directory exists after the node
  ends
