## MODIFIED Requirements

### Requirement: Per-node authority controls in claude executor `with:`

The `claude` executor's `with:` schema SHALL accept three optional
fields that opt the node into broader CLI authority. The fields are
opt-in: when unset, the executor SHALL spawn the CLI without the
corresponding flags, preserving the pre-existing restrictive default
behavior. It SHALL also accept an optional `github_credential` field,
which is carried unread and does not change the CLI's authority.

- `permission_mode` (string): one of the literal values `"default"`,
  `"accept_edits"`, or `"bypass_permissions"`. When set to
  `"accept_edits"` or `"bypass_permissions"`, the executor SHALL pass
  `--permission-mode <camelCase-value>` to the CLI, mapping snake_case
  YAML values to the CLI's camelCase choices: `accept_edits` →
  `acceptEdits`, `bypass_permissions` → `bypassPermissions`. The value
  `"default"` SHALL emit no `--permission-mode` flag, so the CLI's own
  default policy applies.
- `allowed_tools` (string array): each element a non-empty tool pattern.
  When set, the executor SHALL pass `--allowedTools <comma-joined-list>`
  to the CLI as a single flag whose value is the array joined by `,`.
- `add_dirs` (string array): each element a non-empty directory path.
  When set, the executor SHALL pass `--add-dir <dir>` once per element,
  in array order.
- `github_credential` (string, optional): one of `"write"` or `"none"`,
  carried unread. `none` asks the consumer that runs the graph (Scarif's
  worker) to withhold the GitHub credential from the node; the executor
  SHALL emit no flag for it, SHALL NOT change the child's environment, and
  SHALL run the node exactly as it does without the key.

Validation rules:

- `permission_mode` SHALL be rejected with `invalid_with` meta if its
  value is not one of the three permitted literals.
- `allowed_tools` and `add_dirs` SHALL be rejected with `invalid_with`
  meta if any element is an empty string or not a string.
- `github_credential` SHALL be rejected with `invalid_with` meta if its
  value is not one of `"write"` or `"none"`.
- The schema SHALL remain strict — unknown keys in `with:` are
  rejected, as today.

Flag ordering: when both new typed fields and the existing `with.args`
passthrough are set, the executor SHALL emit the typed flags first and
append `with.args` after them.

#### Scenario: Defaults emit no new flags

- **WHEN** a node sets only `prompt` in `with:`
- **THEN** the spawned `claude` CLI argv contains none of
  `--permission-mode`, `--allowedTools`, or `--add-dir`, and matches
  the pre-change wire format exactly

#### Scenario: `permission_mode` translates to `--permission-mode`

- **WHEN** a node sets `permission_mode: accept_edits`
- **THEN** the spawned argv contains `--permission-mode acceptEdits`
  (snake_case YAML value mapped to the CLI's camelCase choice)

#### Scenario: `permission_mode: default` emits no flag

- **WHEN** a node sets `permission_mode: default`
- **THEN** the spawned argv contains no `--permission-mode` flag, so the
  CLI's own default policy applies

#### Scenario: Unknown `permission_mode` is rejected

- **WHEN** a node sets `permission_mode: yolo`
- **THEN** the executor yields a final
  `{ kind: "status", status: "failed", meta: { reason: "invalid_with", ... } }`
  event and spawns no child process

#### Scenario: `allowed_tools` joins on comma

- **WHEN** a node sets `allowed_tools: ["Bash(openspec:*)", "Write"]`
- **THEN** the spawned argv contains exactly one
  `--allowedTools Bash(openspec:*),Write` flag

#### Scenario: Empty `allowed_tools` element is rejected

- **WHEN** a node sets `allowed_tools: ["Write", ""]`
- **THEN** the executor yields a final `failed` status with
  `meta.reason === "invalid_with"` and spawns no child process

#### Scenario: `add_dirs` repeats the flag

- **WHEN** a node sets `add_dirs: ["/tmp/x", "/tmp/y"]`
- **THEN** the spawned argv contains
  `--add-dir /tmp/x --add-dir /tmp/y` in that order

#### Scenario: Typed flags precede `with.args`

- **WHEN** a node sets `permission_mode: bypass_permissions` and
  `args: ["--debug"]`
- **THEN** the spawned argv contains `--permission-mode bypassPermissions`
  earlier in the argv than `--debug`

#### Scenario: `github_credential` is accepted and carried

- **WHEN** a node sets `github_credential: none` (or `write`) beside
  `prompt`
- **THEN** the executor spawns the CLI with the same argv, spawn options
  and stdin as the same node without the key, and the resolved node's
  `with` still carries the key

#### Scenario: Any other `github_credential` value is rejected

- **WHEN** a node sets `github_credential: read_only`
- **THEN** the executor yields a final `failed` status with
  `meta.reason === "invalid_with"`, naming `github_credential`, and
  spawns no child process
