## ADDED Requirements

### Requirement: Pinned factory directory

`runFactory` SHALL accept an optional `factoryDir`: the absolute path of the
factory's checkout at its pinned ref, which the embedder materialized. When it is
set and not absolute, `runFactory` SHALL throw before any node is dispatched. The
empty string SHALL count as absent.

The runner SHALL resolve `{{ run.factory_dir }}` to `factoryDir` wherever it
resolves `{{ run.base_sha }}`: a node's prompt, `base`, `cwd`, each command's
`run` (as an environment variable, never spliced into the shell text) and `cwd`,
and a step input's value. When the run has no `factoryDir` it SHALL fail the node
whose `with:` or `cwd` binds the token, with a reason that names
`run.factory_dir`, and SHALL NOT substitute the empty string or the token itself.
A node failed this way SHALL be recorded as failed and the run SHALL end failed
and be finalized; `runFactory` SHALL NOT reject. The same SHALL hold for a node
`cwd` that binds `{{ run.base_sha }}` on a run without a base commit.

The runner SHALL set `MINIFAC_FACTORY_DIR` in the environment of every command of
an `executor: command` node, whether or not the command uses a token: the
`factoryDir`, or the empty string when there is none. It SHALL override a value of
that name inherited from the process environment.

The runner SHALL NOT persist `factoryDir`; a caller resuming a run passes it again.

#### Scenario: A gate runs the pinned script

- **WHEN** `runFactory` is called with `factoryDir` set and a command node runs
  `sh {{ run.factory_dir }}/gates/check.sh` and prints `$MINIFAC_FACTORY_DIR`
- **THEN** the script under `factoryDir` runs and the variable is `factoryDir`

#### Scenario: A claude gate's prompt names the pinned checkout

- **WHEN** a `claude` node's prompt, or a step input it binds, holds
  `{{ run.factory_dir }}/gates/check.sh`
- **THEN** the prompt the executor receives holds `<factoryDir>/gates/check.sh`

#### Scenario: No factory directory

- **WHEN** a command node binds `{{ run.factory_dir }}` in a run whose
  `factoryDir` is absent or empty
- **THEN** the node fails with a reason naming `run.factory_dir` and its command
  does not run, and a command that binds no token sees `MINIFAC_FACTORY_DIR`
  empty

#### Scenario: A node cwd binds the token on a run without it

- **WHEN** a node's `cwd` is `{{ run.factory_dir }}` (or `{{ run.base_sha }}`)
  in a run without that value, with a run store
- **THEN** `runFactory` resolves with status `failed`, the node's row is failed
  with outcome `error`, the run's row is finalized as failed, and the node's
  command does not run

#### Scenario: A relative factory directory

- **WHEN** `runFactory` is called with `factoryDir` `pinned-factory`
- **THEN** it throws and no node runs
