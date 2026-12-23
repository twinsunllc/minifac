## MODIFIED Requirements

### Requirement: Command executor `with:` schema

The executor's `with:` SHALL be strict and SHALL accept:

- `commands` (required): a non-empty list of strict entries, each with `id` (required, matching `[a-zA-Z_][a-zA-Z0-9_-]*`, unique in the list), `run` (required, non-empty string), `cwd` (optional string), `timeout_seconds` (optional positive integer, default 600), `expect` (optional `{ exit: <int> | <non-empty int list> }`, default `{ exit: 0 }`) and `tool` (optional non-empty string);
- `continue_on_red` (optional boolean, default `false`);
- `result_from` (optional): the id of a declared command;
- `result_file` (optional string), not together with `result_from`;
- `secrets` (optional list), carried unread (a `uses:` node's `with.secrets` is merged into the inlined step);
- `github_credential` (optional, `write` or `none`), carried unread. `none` asks the consumer that runs the graph to withhold the GitHub credential from the node; this executor withholds nothing and runs the node as it does without the key.

Defaults SHALL be applied by the executor, not written into the loaded factory. At dispatch an invalid `with:` SHALL fail the node with `meta.reason: "invalid_with"` before any command runs.

#### Scenario: A full shape is accepted

- **WHEN** `with:` declares two commands, every optional command field, `continue_on_red`, `result_from` naming the second command and `secrets`
- **THEN** validation succeeds

#### Scenario: Invalid at dispatch

- **WHEN** the executor is handed `with: { commands: [] }`
- **THEN** it yields `failed` with `meta.reason: "invalid_with"` and runs nothing

#### Scenario: `github_credential` is accepted and carried

- **WHEN** a `command` node or step declares `github_credential: none` (or `write`) beside its `commands`
- **THEN** validation succeeds, the resolved node's `with` still carries the key, and the executor runs the commands as it does without it

#### Scenario: Any other `github_credential` value is rejected

- **WHEN** a `command` node declares `github_credential: read_only`
- **THEN** validation fails at `with.github_credential`
