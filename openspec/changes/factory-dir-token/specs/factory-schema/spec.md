## ADDED Requirements

### Requirement: Cwd-relative factory path warning

After steps are inlined, the loader SHALL emit a `cwd_factory_path` load warning
for each node, field and match where a node names a path segment
`<name>-factory` relative to the run's cwd: at the start of the text or after
whitespace, a quote, a backtick or one of `=(:,;|&<>`, optionally after `./`,
`../`, or the run's cwd spelled `{{ run.cwd }}`, `$PWD`, `${PWD}` or `$(pwd)`
(bare or in double quotes) and a `/`, and followed by `/` or the end of the text. The fields
scanned SHALL be the node's `cwd`, every string value of its `with`, each
command's `run` and `cwd`, and each of its step inputs, defaults included.

A path under `{{ run.factory_dir }}`, an absolute path and a path under
`.claude/skills/` SHALL NOT be reported. The warning SHALL carry the node, the
field and the match, and its message SHALL tell the author to read the factory
through `{{ run.factory_dir }}` or `.claude/skills`. It SHALL NOT fail the load,
and `strictBudgets` SHALL NOT promote it.

The match is on path text only. A clone found another way (`find . -name
factory.yaml`) or named before whitespace or a shell separator rather than `/`
(`cd cudrc-factory && sh gates/check.sh`) is not reported.

#### Scenario: A gate reads the clone under cwd

- **WHEN** a node's command runs `python cudrc-factory/bin/gate.py`
- **THEN** the factory loads with a `cwd_factory_path` warning naming that node,
  `with.commands[0].run` and `cudrc-factory`

#### Scenario: A gate names the clone through the shell's cwd

- **WHEN** a node's command runs `sh "$PWD"/cudrc-factory/gates/x.sh`,
  `$(pwd)/cudrc-factory/...`, `${PWD}/cudrc-factory/...` or
  `"{{ run.cwd }}"/cudrc-factory/...`
- **THEN** the warning names that node, the field and the match, prefix included

#### Scenario: A step input defaults to the clone

- **WHEN** a `uses:` step's input `factory_dir` defaults to `jacently-factory`
- **THEN** the warning names the node and `inputs.factory_dir`

#### Scenario: The pinned checkout is not reported

- **WHEN** a node runs `sh {{ run.factory_dir }}/gates/check.sh` or
  `.claude/skills/x/scripts/y.sh`
- **THEN** no `cwd_factory_path` warning is emitted
