# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The `[Unreleased]` section is union-merged (`CHANGELOG.md merge=union` in
`.gitattributes`), so two branches that each append a bullet merge without a
conflict; a duplicate or oddly-ordered bullet is tidied when a release is cut.

## [Unreleased]

### Added

- **`CommandExecutor` `killGroup` and `beforeResult` options, and `runFactory`'s
  `outputsRoot`** (SCARIFW-3683). `killGroup(pgid, signal)` replaces
  `process.kill(-pgid, signal)` for every signal sent to a command's group, so an
  embedder whose `launchPrefix` runs commands as another user can still reach them.
  `beforeResult(ctx)` is awaited after the last command settles and before the
  `result_file` is read or `result.json` written, so an embedder can take the outputs
  dir back first; a throw fails the node `before_result: <message>`. `outputsRoot`
  puts the run's outputs tree somewhere other than `${MINIFAC_HOME}/outputs`. Unset,
  each behaves as before.

### Changed

- **`result.json` and `result_file` no longer follow a planted link or block on a
  FIFO** (SCARIFW-3683). `result.json` is written through a temp file of a random
  name, created with `O_CREAT | O_EXCL | O_NOFOLLOW`. A `result_file` is opened
  `O_NOFOLLOW | O_NONBLOCK` after the existing outside-the-dir check, and refused
  unless it is a regular file with a single link, of at most 4 MiB, that is the same
  file its resolved path names.

- **`CommandExecutor` refuses a relative `launchPrefix[0]`** (SCARIFW-3648). The
  constructor throws when the prefix's first element is not an absolute path, so the
  launcher is never looked up on the command's PATH, which the node's environment
  sets. The boundary test now runs `/usr/bin/unshare ... -- /usr/bin/tini -s --`:
  with tini as the namespace's init an orphan the shell leaves is reaped, not left a
  zombie, and a shell killed by signal N reports exit 128+N. CI installs tini.
- **`CommandExecutor` `launchPrefix`** (SCARIFW-3620). An argv each command's
  `/bin/sh -c <run>` is spawned under, for example `unshare --user --pid --fork
  --kill-child --`, so an embedder can run each command in a pid namespace the
  kernel kills whole when the command's shell ends, which reaches a process that
  left the group with `setsid`. The prefix process leads the command's group, so
  the timeout, abort and exit kills still reach it; the command's exit code is the
  prefix's. With a prefix, the timeout and abort SIGKILL the group at once, with no
  SIGTERM and no grace: the shell is the namespace's init, which drops a SIGTERM it
  has no handler for, so it would go on to the run's next line. Unset, commands spawn
  as before. CI runs the real-process test with
  `MINIFAC_REQUIRE_NODE_BOUNDARY=1`, so a runner that refuses unshare fails it.
- **`{{ run.factory_dir }}`: a step can name the pinned factory checkout**
  (SCARIFW-3628, ADR 0059). `runFactory` takes `factoryDir`, the absolute path of
  the factory's checkout the embedder materialized. The token resolves to it in a
  prompt, `base`, `cwd`, a command's `run` (as an env variable) and a step input,
  and every command's env carries `MINIFAC_FACTORY_DIR`. Without `factoryDir` the
  token fails the node that binds it, as `run.base_sha` does, and a relative
  `factoryDir` makes `runFactory` throw. A factory that isn't a target has no
  checkout under cwd; read it through the factory token or .claude/skills.
- **`cwd_factory_path` load warning** (SCARIFW-3628). The loader warns on a node
  whose `cwd`, `with` strings, command `run`/`cwd` or step inputs name
  `<name>-factory` relative to the run's cwd (bare, `./`, `../`, or
  `{{ run.cwd }}/`, `$PWD/`, `${PWD}/` or `$(pwd)/`, bare or in double quotes):
  that clone is writable by the run and is not the pinned
  checkout. A warning only; `strictBudgets` does not promote it.

- **A finished node's outputs are tamper-evident** (SCARIFW-3610, ADR 0057). The
  runner records a SHA-256 of every declared output when its node ends (the
  outputs index's new `sha256`, kept in runs.db by schema v7), and checks the
  outputs of every earlier node before it dispatches the next one, whether or
  not that node names them in a token. An output that changed or disappeared
  since fails the node about to start, before it is dispatched, naming the
  producing node, the output, the digest recorded and what was found. The size is
  compared first, so an output replaced by a huge file is refused without being
  read. A directory output's digest follows symlinks, to files and to
  directories. A factory whose node edits or deletes an earlier node's output
  must declare a new output instead. A `RunStore` that rewrites an output while
  recording the node's end must update the entry's `sha256` and `size`. Outputs
  recorded without a digest (runs from before v7) are not checked.
- **A command node can be held to the code its run started with**
  (SCARIFW-3612, ADR 0058). `runFactory` takes `codeTrees`, directories whose
  files a `command` node may execute: a factory's own checkout, the skills
  exposed from it. The runner records every file, directory and symlink in them
  before the run's first node, and compares them before each `command` dispatch.
  An edited, added, removed or replaced entry, a changed executable bit or a
  retargeted symlink fails that node before it starts, with
  `code_tree_changed: <tree> <path>: recorded …, found …`. A pinned library's
  materialized tree is checked without being asked for. `.git` and `__pycache__`
  directories are not compared. The CLI passes no `codeTrees`, because there the
  project is the repository the run is changing. `LoadedFactory` gains
  `libraryRoot`.
- **A `command` node's Python ignores `__pycache__`** (SCARIFW-3612, ADR 0058).
  Every command gets `PYTHONDONTWRITEBYTECODE=1` and a `PYTHONPYCACHEPREFIX`
  naming an empty directory of its own, removed when the command ends, so
  bytecode another node left beside a module is not what runs. Both replace a
  value inherited from the environment.

- **A `claude` node's Python ignores `__pycache__`** (SCARIFW-3628, ADR 0059).
  The `claude` executor spawns each node with `PYTHONDONTWRITEBYTECODE=1` and a
  `PYTHONPYCACHEPREFIX` naming an empty directory of that node's own, removed
  when the node ends, both set after the inherited environment. Before, an
  earlier node could plant bytecode stamped with a checked module's mtime and
  size in its `__pycache__`, which the code-tree check skips, and a `claude`
  gate's Python ran it. An embedder with its own `claude` executor must do the
  same.

### Changed

- **The code-tree check runs before every node, not only `command` nodes**
  (SCARIFW-3628, ADR 0059 amending ADR 0058). A `claude` gate reads, and may run,
  the factory's scripts, so a changed `codeTrees` entry now fails the next node
  of any executor with `code_tree_changed:` before its executor is called. A
  graph whose node writes into a checked tree now fails at its next node of any
  kind, where it used to fail only at its next `command` node.

### Fixed

- **A token in a node's `cwd` fails the node instead of rejecting the run**
  (SCARIFW-3628). A node `cwd` binding `{{ run.base_sha }}` (or the new
  `{{ run.factory_dir }}`) on a run without that value made `runFactory` reject,
  leaving the node's row running and the run's row unfinalized. The `cwd` is now
  substituted with the prompt and commands, so the node fails with
  `template substitution error:` and the run ends `failed` and is finalized.

## [0.7.0] — 2026-12-24

### Added

- **`{{ run.base_sha }}` and `MINIFAC_BASE_SHA`** (SCARIFW-3607). A caller of
  `runFactory` may pass `runBaseSha`, the commit it recorded as the run's base
  before any node ran. A full lowercase hex object id (40 or 64 characters) is
  accepted; anything else counts as absent. The token renders it, and fails the
  node that binds it when the run has none, rather than rendering a branch name
  or the empty string. Every command of an `executor: command` node gets it as
  `MINIFAC_BASE_SHA` (empty when absent) and also gets
  `GIT_NO_REPLACE_OBJECTS=1`, so git ignores `refs/replace/*`; both override a
  value inherited from the environment. The `minifac` CLI passes no base.

## [0.6.0] — 2026-12-24

### Added

- **`github_credential` on `executor: command`** (SCARIFW-3604). A command
  node's or step's `with:` accepts `github_credential: none` or `write`,
  carried unread as `secrets` is; any other value is a load error at
  `with.github_credential`. minifac withholds nothing itself: `none` is for a
  consumer that builds the node's environment, such as Scarif's worker, which
  reads it to run the node's commands without the GitHub credential.
- **`github_credential` on `executor: claude`** (SCARIFW-3614). A claude
  node's or step's `with:` accepts `github_credential: none` or `write`,
  carried unread: the argv, the spawn options and the stdin envelope are the
  same as without it. Any other value fails dispatch with `invalid_with`
  naming `github_credential`. minifac withholds nothing itself: `none` is for
  a consumer that builds the node's environment, such as Scarif's worker.

## [0.5.0] — 2026-12-06

### Added

- **Opt-in removal of a run's worktree when the run succeeds**
  ([ADR 0056](docs/decisions/0056-Worktree-Cleanup-On-Success.md); case
  global:disk-cleanup-1206). Off by default: with no setting, every
  worktree is kept and nothing new is printed, as before. Turn it on per
  project with `worktrees: { cleanup: on_success }` (values `never`, the
  default, and `on_success`) in `factory.yaml` or `.minifac/config.yaml`,
  or per run with `--cleanup-worktree` on `minifac run` (also with
  `--resume`) and `minifac autorun`, or `MINIFAC_WORKTREE_CLEANUP=on_success`.
  `--keep-worktree` / `MINIFAC_KEEP_WORKTREE=1` keeps the worktree whatever
  else says. Precedence: keep > `--cleanup-worktree` >
  `MINIFAC_WORKTREE_CLEANUP` > the project file > `never`. An invalid value
  refuses the run (exit 1) before a worktree is cut. With cleanup on, only a
  `succeeded` run's worktree is removed, by `git worktree remove` (never
  `--force`) and `git worktree prune`; a failed, escalated, quit or parked
  run keeps it for `--resume`, and so does a tree with uncommitted files.
  The branch, the `runs.db` record and the outputs are always kept. Each
  decision prints `[run] worktree removed: …` or `[run] worktree kept: …:
  <reason>` and is recorded in the run's event log. A resume of a run whose
  worktree is gone names the `git worktree add <path> <branch>` that
  restores it. `runFactory` is unchanged.

- **`library.range`** (SCARIFW-3294). A `library:` declaration may carry an
  optional `range` string, such as `"~> 2.23"`, beside `repo` and `ref`. The
  loader carries it on `LibraryDeclaration` and does not interpret it: the
  library is still resolved and fetched at `ref`. Scarif's droid preflight
  checks `ref` against it. A `range` that is not a non-empty string is a load
  error naming the file, and any other extra key is still refused.
- **`{{ brief.start_branch }}`** (SCARIFW-3040). The brief frontmatter may
  carry `start_branch`, the branch a run's working branch was cut from when a
  Scarif order named one apart from its `base_branch`. The token substitutes
  that value, or the empty string when the brief has none, like
  `{{ brief.base_branch }}`.

### Changed

- **`minifac runs show` prints runner actions** as `[runner] …` (node-less)
  or `[runner] <node> iter=<n>: …`, including the worktree decision above.
  They were stored but not printed. `--json` output is unchanged.

### Security

- **Dependabot waits 7 days for a routine update** (SCARIFW-3366; case
  security:minimum-age-7-routine-3-security: routine bumps 7 days, security
  fixes 3 days). `.github/dependabot.yml` sets `cooldown: default-days: 7` on
  npm (was 3) and on github-actions (had none). `.npmrc`
  `min-release-age=3` and `scripts/check-dep-freshness.mjs` stay at 3 as the
  security floor, since neither can tell a routine bump from a security fix;
  the comments there now say so.
- **zod 3 → 4** (SCARIFW-2406). zod is now `^4.6.7`, fixing
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
  (memory exhaustion validating oversized constrained collections), which has
  no 3.x patch. Load errors whose text comes from zod's defaults now use zod
  4's wording (`Unrecognized key: "x"` instead of
  `Unrecognized key(s) in object: 'x'`). Custom messages are unchanged. A
  route mapping with a non-integer `max_traversals` now reports
  `invalid route at max_traversals: <message>`.

## [0.4.0] — 2026-10-17

### Added

- **Value-conditioned edges** (SCARIFW-2251, twinsunllc/minifac#37,
  [ADR 0055](docs/decisions/0055-Value-Edges-And-Node-Routing.md)). An
  edge's `when` may be `{ output: <key>[.<prop>...], equals: <scalar> }` or
  `{ output: ..., in: [<scalar>, ...] }`, testing one of the `from` node's
  `type: value` outputs, so a three-way verdict (evaluate → implement |
  verify | escalate) can be written. On a success or a judged failure,
  every matching value edge is taken in place of the outcome's
  `on_success`/`on_failure` edges. With none matching, the node follows
  those edges and a `value_edges:` line goes to stderr. An error never
  takes a value edge. Loading fails when the key is not a declared value
  output of `from`, when its `schema:` rules the path or value out, or when
  two value edges from one node overlap on the same path. Value edges count
  for cycle budgets, and their `max_traversals` count is keyed
  `<from>-><to>:output:<path>=<JSON>` (carried through park/resume). A
  matched edge that is exhausted does not fall back. The serve viewer draws
  value edges in their own style with the condition as a tooltip.
  `FactoryEdge["when"]` widens to include the `ValueCondition` object; graphs
  using only outcome literals load and route as before. The ADR also
  designs node-chosen routing (`routes:`/`next:`, twinsunllc/minifac#54),
  which is built in SCARIFW-2252.
- **Node-chosen routing** (SCARIFW-2252, twinsunllc/minifac#54,
  [ADR 0055](docs/decisions/0055-Value-Edges-And-Node-Routing.md)). A node
  may declare `routes: [<id> | { to: <id>, max_traversals: <n> }, ...]`, and
  the loader gives it a synthesized value output `next` whose schema is
  `{ enum: [<route ids>..., null] }`, written as `next.json` or through
  `mcp__minifac__report_next`. On a success or a judged failure, a `next`
  naming a route takes that route alone, ahead of value edges and outcome
  edges. `null` or no `next` falls through to them. An error ignores
  `next`. A `next` outside `routes` fails the node with
  `output_schema_mismatch: output "next" ...` and it routes `on_failure`.
  Loading fails when a route names an undeclared node, when its target
  cannot reach a terminal node, or when a routing node declares its own
  `next` output. `routes:` is refused on a step. Routes count as edges for
  start nodes and cycle budgets. Their `max_traversals` count is keyed
  `<from>-><to>:route` and carried through park/resume. A chosen route that
  is exhausted does not fall back. Each routed hop is recorded as a
  `runner-action` event carrying `chosen_by: <node id>` and `to`. The serve
  viewer draws routes in their own style. `examples/routing.yaml` shows an
  evaluate with `routes: [implement, checks_gate]`. A graph without
  `routes:` loads and routes as before. ADR 0055 is amended for the
  terminal-reachability rule and the `chosen_by` event.
- **A `terminal_routes` load warning** (SCARIFW-2259, from SCARIFW-2252).
  A `terminal: true` node that declares `routes:` loads with a warning
  naming the node: its success ends the run before `next` is read, so its
  routes are taken only on a judged failure. It reaches the same surfaces
  as an `uncovered_cycle` warning. `docs/concepts/Factory.md` states the
  rule.
- **`RunOptions.preludeEvents`** (SCARIFW-2259, from SCARIFW-2255). Events
  `runFactory` writes to the run store, in order, right after the run's
  row is created or reopened, without passing them to `onEvent`.

### Changed

- **`FactoryLoadWarning` is a union on `code`** (SCARIFW-2259):
  `UncoveredCycleWarning` (`code: "uncovered_cycle"`, with `nodes` and
  `edge`, unchanged) or `TerminalRoutesWarning` (`code:
  "terminal_routes"`, with `node`). Both are exported. Code that formats a
  warning with `formatFactoryLoadWarning` or reads `sourcePath`/`message`
  is unaffected; TypeScript code that reads `edge` or `nodes` narrows on
  `code` first.
- **`strictBudgets` refuses only `uncovered_cycle` warnings**
  (SCARIFW-2259). It turned every load warning into a load error; a
  `terminal_routes` warning stays a warning under it.

### Fixed

- **A resumed run reads a command node's REASON line** (SCARIFW-2259, from
  SCARIFW-2246). `resumeStateFromStore` rebuilt a failed `command` node's
  `reason` as the bare `command_failed`; it now reads the status event's
  `sentinel`, as the runner does, so `{{ priorResults.<id>.reason }}` after
  a resume is the REASON line. A `command_failed` status with no sentinel
  still reads `command_failed`.
- **`minifac serve` load warnings survive a daemon restart** (SCARIFW-2259,
  from SCARIFW-2255). The `__runner__` `warning:` events that open a serve
  run's event stream were held only in the daemon's memory; they are now
  also written to `runs.db` as the run's first events (through
  `preludeEvents`), so a restarted daemon replays them, once.
- **The serve viewer lays out a cycle closed only by value edges or
  routes** (SCARIFW-2259, from SCARIFW-2251). A value edge or route was
  treated as a back-edge only when its target reached its source over
  `on_success` edges, so a cycle of routes (or of value edges) left the
  layout to the order nodes were visited in. A value edge or route is now
  a back-edge when its target reaches its source over the edges already
  accepted for layout.
- **The serve viewer draws parallel edges as distinct curves**
  (SCARIFW-2259, from SCARIFW-2252). A route and an outcome edge between
  the same pair of nodes were drawn on the same path; each edge between a
  pair now gets its own lane.

## [0.3.0] — 2026-10-17

### Added

- **Step-declared outputs, and JSON Schema on `value` outputs**
  (SCARIFW-2250, twinsunllc/minifac#43,
  [ADR 0054](docs/decisions/0054-Step-Output-Schema.md)). A step file may
  declare a top-level `outputs:` map; a `uses:` node without its own
  `outputs:` inherits it, and a node's own map replaces it wholesale. A
  `type: value` output may declare `schema:`, a JSON Schema (draft
  2020-12) validated with Ajv 8 (`ajv` is now a direct dependency). An
  invalid schema is a load error naming the step, factory or layer file.
  At node completion a value that violates its schema is not indexed,
  and a succeeded node ends `failed` with outcome `failure` (routing
  `on_failure`) and reason `output_schema_mismatch: output "<key>" at
  <pointer>: <keyword> (<message>)`; a missing required output still
  wins as `missing_required_output`. Steps and nodes without `schema:`
  are unchanged.
- **`when: on_error` edges, and a node error distinct from a judged
  failure** (SCARIFW-2247, [ADR 0052](docs/decisions/0052-On-Error-Edges.md)).
  A node *errors* when its executor could not produce a judgment (a
  crash, a timeout, an API or rate-limit failure, an unparseable result,
  invalid configuration); it *fails* when it ran and reported failure.
  An errored node takes its `on_error` edges when it declares any and its
  `on_failure` edges otherwise, so a graph with no `on_error` edge routes
  as before; a judged failure never takes `on_error`. `on_error` edges
  count against `max_traversals`, and an exhausted one ends the run
  `budget_exhausted` rather than falling back. The outcome
  (`success | failure | error`, exported as `NodeOutcome`) is on the
  terminal `status` event (`outcome`, filled in by the runner on every
  one it delivers), `NodeResult.outcome`, `ExecutionLogEntry.outcome`,
  and runs.db `node_executions.outcome` (schema v6, via
  `RecordNodeEndInput.outcome`; an older build refuses a v6 database).
  `status`, `reason` and `RunReason` values are unchanged. The `claude`,
  `command` and `check-merge` executors map their failure reasons. A
  `RunResult.log` entry now records the `missing_required_output`
  override as `failed`.
- **Loop budgets per elementary cycle, warn-first** (SCARIFW-2248,
  [ADR 0053](docs/decisions/0053-Loop-Budgets-Per-Cycle.md)). Every cycle
  needs a `max_traversals` edge or a `max_iterations` node on it; a budget
  on another loop in the same component no longer covers an uncapped
  inner loop (scarif-factory FINDINGS F9). Such a factory still loads:
  `loadFactory` returns each uncovered cycle in `LoadedFactory.warnings`
  as a `FactoryLoadWarning` (`code: "uncovered_cycle"`, `sourcePath`,
  `nodes`, `edge: { from, to, when }`, `message`; exported with
  `formatFactoryLoadWarning`), `minifac run` writes a `warning:` line to
  stderr for each, and `minifac autorun` logs a `load-warning` event. The
  new `strictBudgets` loader option and `--strict-budgets` flag (on
  `minifac run`, including `--resume`, and `minifac autorun`) refuse it
  instead. A component with no budget anywhere is still a load error.
  Strict becomes the default at the next major version.
- **`POST /api/runs` returns the factory's load warnings** (SCARIFW-2255).
  The `201` body gains a `warnings` array (`FactoryLoadWarning[]`, empty
  when there are none); its other fields are unchanged.

### Changed

- **A `claude` result with `is_error: true` and no sentinel now fails the
  node, even on exit 0** (SCARIFW-2247,
  [ADR 0052](docs/decisions/0052-On-Error-Edges.md)). The node ends
  `failed` with outcome `error` (`meta.subtype` carries the result's
  subtype when it has one), so it takes its `on_error` edges when it
  declares any, and its `on_failure` edges otherwise. In 0.2.0 such a
  result on exit 0 with no sentinel ended the node `succeeded`.
- **A root output schema violation's pointer is RFC 6901's empty string**
  (SCARIFW-2255, [ADR 0054](docs/decisions/0054-Step-Output-Schema.md)).
  `OutputSchemaViolation.pointer`, and so `schema_errors` in the status
  event's `meta`, is `""` for the root instead of `/` (which in RFC 6901
  names the property `""`). The `output_schema_mismatch` reason and the
  stderr lines render it as `(root)`. Nested pointers are unchanged.

### Fixed

- **Load warnings reach the user in every entry point** (SCARIFW-2255). In
  `minifac autorun`'s TUI mode the `load-warning` event was suppressed with
  the rest of the log; it now reaches the TUI, which lists each warning
  once below the briefs. A run started through `minifac serve` dropped
  `LoadedFactory.warnings`; its event stream now opens with a `__runner__`
  `stderr` event, `warning: <file>: <message>`, per warning, replayed over
  SSE like any other buffered event.
- **The serve web graph draws `on_error` edges distinctly** (SCARIFW-2255).
  They were drawn as `on_success` edges; they now have their own class
  (`on-error`, a dotted stroke in their own colour) and arrowhead.
- **Concurrent in-place runs no longer race on mark-done** (SCARIFW-2255).
  Two runs ending together in one working tree (autorun with
  `--max-concurrent` above 1 and `mode: in-place` briefs) each moved their
  brief with `git mv` and `git commit`; the two calls contended for the
  index lock, or one commit carried both moves and the other found nothing
  to commit, leaving a brief in `inputs/`. `markBriefDone` now runs one
  call at a time per working tree within a process.

## [0.2.0] — 2026-10-17

### Added

- **A `command` executor runs a node's declared commands without a model**
  (SCARIFW-2245, [ADR 0051](docs/decisions/0051-Command-Executor.md)).
  `executor: command` takes `with.commands` (`id`, `run`, and optional
  `cwd`, `timeout_seconds` (default 600), `expect.exit` (default 0, or a
  list) and `tool`), plus `continue_on_red`, `result_from` and
  `result_file`. Each command runs as `/bin/sh -c` in its own process
  group, killed at its timeout (SIGTERM, then SIGKILL after 5 s), after
  it exits, and when the run is aborted. Running groups are also killed
  when minifac exits, and on SIGINT, SIGTERM or SIGHUP when no other
  listener for the signal is installed; a host with its own listener owns
  the drain, and `killAllCommandGroups()` is exported for it. A `tool`
  that does not resolve is red with `host_missing` and
  is never run or skipped. `<outputs_dir>/result.json` carries one entry
  per command with its exit code, duration and 8192-byte stdout/stderr
  tails, merged with the keys a `result_from` command or `result_file`
  emits. The last `REASON:` line becomes the node's failure reason.
  Template tokens reach `run` as environment variables, never spliced into
  the shell. The `with:` is validated at load time, naming the file and
  the key. Registered by default and exported as `CommandExecutor`.
- **`{{ node.iteration }}`, `{{ edge.traversals }}` and
  `{{ edge.max_traversals }}` template tokens** (SCARIFW-2249, minifac#42,
  [ADR 0050](docs/decisions/0050-Iteration-Traversal-Tokens.md)). They
  resolve at dispatch in `with.prompt`, `with.base`, `cwd` and `uses:`
  `inputs:` bindings: the dispatch's 1-based iteration, the traversal count
  of the edge that queued it (counting this traversal) and that edge's
  budget. A dispatch no edge queued renders `0` and the empty string; an
  edge with no budget renders the empty string. Unknown `node.*` / `edge.*`
  fields pass through verbatim with no error. `ParkedRun.via` and
  `ResumeState.via` carry the entering edge across a pause; a resume
  rebuilt from runs.db has none and renders `0` / empty for `edge.*`.
- **A workflow may declare top-level `needs:`** (SCARIFW-2229,
  [ADR 0049](docs/decisions/0049-Workflow-Needs.md)). A list of unique,
  non-empty capability tokens such as `[linux, android]`; a scalar, a map,
  an empty or non-string entry and a duplicate are load errors naming the
  file and the key. minifac carries it on the resolved factory and ignores
  it; Scarif merges it into a job's routing needs. It is taken from the
  loaded file only and is not inherited through `extends:`.

## [0.1.3] — 2026-10-10

### Added

- **A between-node hook can park a run, and a pause resume continues it**
  (SCARIFW-2222, [ADR 0048](docs/decisions/0048-Park-At-Node-Boundary.md)).
  `RunOptions.onNodeBoundary({ nodeId, iteration, first })` is consulted
  once the next dispatch is admitted by `max_iterations`, before it starts
  and before the run's first dispatch, and only while exactly one dispatch
  is pending. Returning `"park"` ends the run without dispatching that node:
  `status` and `reason` are `parked`, and `RunResult.parked` carries
  `{ nodeId, iteration, pending, edgeTraversals }`; the run row is finalized
  `parked`. A hook that throws, rejects or exceeds `nodeBoundaryTimeoutMs`
  (default 10 s) counts as continue and is reported as a `stderr` event.
  `ResumeState` gains `reason: "pause"`, `resumedAt` and `edgeTraversals`. A
  pause resume takes no `max_iterations` exemption, appends no human-answer
  block, renders `run.resumed_at` from `resumedAt`, and starts its edge
  budgets from the parked counts. A park before an answer, quota or
  failed-run resume's seed reports `parked.resumeSeed: true`; handed back
  as `ResumeState.resumeSeed`, it gives that one seed its exemption and,
  with an answer, its human-answer block again, so the pause does not
  change the run's outcome. Edge-traversal keys are now
  `<from>-><to>:<when>`. `RunStatus` gains `parked`; `GET
  /api/runs?status=parked` and `minifac briefs --activity parked` accept
  it.
- **Bearer SAST + secrets scan gates every PR** (SCARIFW-1550,
  [ADR 0047](docs/decisions/0047-Bearer-SAST-PR-Gate.md)). A new
  `.github/workflows/bearer.yml` runs Bearer at `critical,high` on pull
  requests and pushes to `main`; an unwaived finding fails the job. The CLI
  is a pinned release (2.1.1) checked against a hard-coded sha256 and runs
  with no token in its environment; no third-party action is added. The
  four findings Bearer reported on main are waived in a new `bearer.ignore`,
  each with its reason: the runner MCP server's CWE-319 is a false positive
  (it listens on a Unix domain socket in a 0700 directory, never TCP, now
  pinned by a test in `src/runner/mcp-server.test.ts`), two CWE-22s are
  false positives, and `resolveCwd`'s CWE-22 is accepted by design.
- **A `uses:` node may carry `with: { secrets }`** (SCARIFW-2072,
  [ADR 0046](docs/decisions/0046-Uses-Node-Secrets.md)). Beside `uses:`, a
  node may declare a `with:` whose only key is `secrets`, a list; the loader
  copies it unchanged into the inlined step's `with.secrets`. Any other
  `with:` key beside `uses:` is still refused, as are an empty `with: {}`, a
  non-list `secrets`, and a node `with.secrets` when the step's own `with`
  already declares `secrets` (no override, no union). Each refusal is one
  sentence naming the node.
- **`loadFactory(sourcePath, callerCwd, { env })`** (SCARIFW-1632). The new
  optional third argument (`LoadFactoryOptions`, exported) is merged into
  the environment of each library git child that reaches the remote (the
  mirror's clone and fetch, and the stale-pin `ls-remote`), over
  `process.env`. An embedder can lend library resolution a credential, such
  as a `GIT_CONFIG_*` insteadOf carrying a token, without writing it into
  its own `process.env`. minifac never modifies `process.env` with it. The
  per-process library memo is still keyed by home, repo and ref only, and
  never stores `env`; a failed resolution is forgotten as before, so a
  retry with a working `env` fetches again. `loadProjectLayout` and
  `resolveLibrary` take the same options.
- **Workflow `uses_services:`** (SCARIFW-1531,
  [ADR 0045](docs/decisions/0045-Workflow-Uses-Services.md)). A workflow may
  declare a top-level `uses_services:` list of unique, non-empty service
  names. minifac carries it on the resolved factory
  (`factory.uses_services`) and ignores it. It is not inherited through
  `extends:`. A scalar, a map, an empty or non-string entry, or a duplicate
  is a load error naming the file and the key. Other unknown top-level keys
  are still refused. A `services:` block in a factory repo's `factory.yaml`
  does not affect loading.
- **`{{ run.split }}` and `{{ run.split_integration }}`** (SCARIFW-1493,
  [ADR 0044](docs/decisions/0044-Split-Run-Context.md)). The new
  `RunOptions.split` marks a split child and `RunOptions.splitIntegration`
  a resumed split parent. The tokens render the object as JSON (`null`
  when absent), and a dotted sub-path such as
  `{{ run.split.parent_branch }}` renders one field (the empty string when
  missing). The sub-path resolves only under these two tokens; every other
  dotted token still passes through verbatim. A split run's prompts also
  start with a `## Split child (run.split)` or
  `## Split integration (run.split_integration)` block; other runs'
  prompts are unchanged.
- **Optional `effort` on the `claude` executor's `with:`** (SCARIFW-1474,
  `openspec/changes/claude-effort`). The value is trimmed. Blank or absent
  emits no flag, so the CLI applies its own default. One of `low`, `medium`,
  `high`, `xhigh`, `max` emits `--effort <level>` right after `--model`.
  Anything else fails the node with `invalid_with` before a spawn. A string,
  not an enum, so a step can bind it as `effort: "{{ inputs.effort }}"` and
  leave the input blank. No shipped factory sets it. Keeps the schema at
  parity with Scarif's worker, which gains the same key.
- **`{{ run.resumed_at }}`, `{{ run.follow_up }}` and `{{ run.prior_asks }}`**
  (SCARIFW-1469, [ADR 0043](docs/decisions/0043-Follow-Up-And-Resumed-At.md)).
  `run.resumed_at` names the node a resumed run was seeded with (empty
  when not resumed), so a gate re-dispatched after its answer re-planned
  an UPSTREAM node can tell that apart from being answered itself;
  `run.feedback` keeps its whole-run meaning. The new
  `RunOptions.followUp = { priorAsks? }` marks a follow-up run:
  `run.follow_up` renders `true` (else `false`) and `run.prior_asks` the
  asks as JSON (else `[]`), so a gate can skip itself. `followUp` does not
  change the start nodes. All three tokens always resolve; before this
  change they passed through verbatim.
- **Resume a run at one node** (SCARIFW-1285,
  [ADR 0042](docs/decisions/0042-Resume-At-Node.md)). A node that
  escalates fails with no `on_failure` edge, so the run ends naming
  that node and its `REASON` line is the ask — and until now there was
  no way back in. `RunOptions.resume = { at, priorResults, iterations,
  feedback }` seeds the queue with the named node ALONE (no declared
  start node runs), rehydrates the parked run's prior results and
  per-node iteration counters, and delivers the human's answer twice:
  as the new `{{ run.feedback }}` token for the whole run, and as a
  delimited `## Human answer (resume)` block appended to the seeded
  dispatch's prompt only. The seed is exempt from the resumed node's
  `max_iterations` and spends no `max_traversals` slot — the ask is not
  a cycle — while every dispatch after it is checked normally.
  `minifac run --resume <run> --at <node> [--feedback <file>]` builds
  that state from `runs.db` and continues the SAME run row in its
  recorded worktree and branch: no second run, no new worktree, no
  lockfile. `RunStore` gains two optional methods
  (`getNodeExecutions`, `reopenRun`) and `GetEventsOptions` a `kind`
  filter; both methods are optional so a structurally-typed adapter
  keeps compiling. Edge-traversal counters deliberately start fresh for
  the resumed segment — the consequence is stated in the ADR, and
  persisting them was deferred.
- **Declared start nodes** (#36, #50,
  [ADR 0040](docs/decisions/0040-Declared-Start-Nodes.md)). A start node
  is a node with no inbound edge from another node, of any kind, or one
  declaring the new `start: true`. A node reachable only through
  `on_failure` edges therefore no longer auto-starts, which is what makes
  an escalation / wait / re-poll node possible. Self-loops do not count
  as inbound. A graph with no start node is a load error naming the entry
  cycle and both fixes. **Breaking for one shape:** a cycle whose entry
  node has a back-edge into it now needs `start: true` on that node.
- **Failed-node outputs stay addressable** (#38, #51,
  [ADR 0041](docs/decisions/0041-Keep-Failed-Node-Outputs.md)). Declared
  `outputs:` are indexed on every node that produced them, whatever its
  status; status decides what is enforced, never what is kept. A failed
  node's present-and-satisfied outputs are on `priorResults` for
  downstream templates, a missing required output on a failed node is an
  `outputs_warning` event instead of a dropped index, and two new tokens,
  `{{ priorResults.<id>.status }}` and `{{ priorResults.<id>.reason }}`,
  let a step branch on how a node ended. Succeeded nodes behave as
  before. Edge payloads (`carries:`) were considered and deferred.
- **Library namespace with pinned fetch-at-ref resolution** (#44, #47,
  [ADR 0039](docs/decisions/0039-Library-Namespace.md)). A project pins
  one library with `library: { repo, ref }` in `factory.yaml` or
  `.minifac/config.yaml`; `extends: library:<name>` resolves the
  library's `workflows/<name>.yaml` at the pin and `uses: library:<name>`
  its `steps/`. Bare `uses:` resolves local → library → built-in. A
  factory repo (one with `factory.yaml`) gets root `steps/` and
  `workflows/` as its local layer. Only a tag or a full 40-character sha
  is an acceptable pin; branches, abbreviated shas, `HEAD`, `refs/…` and
  revision expressions are refused naming the ref, a moved tag is
  refused, and a stale pin fails naming the library's current head and
  latest tag. Libraries are cached as a bare mirror plus one
  content-addressed tree per sha under `$MINIFAC_HOME/cache/library/`,
  refreshed on every load and tolerated offline with a
  `MINIFAC_LIBRARY_OFFLINE` warning. `runs.db` schema v5 records
  `library_repo` / `library_ref` / `library_sha` on each run (one-way
  migration from v4), surfaced by `minifac runs --json`.
- **Cross-node session resume with model override** (#31,
  [ADR 0035](docs/decisions/0035-Cross-Node-Session-Resume.md)). A node
  MAY declare `resume: <node-id>`; the runner dispatches it with
  `--resume <that node's latest session id>` and this node's
  `with.model`, so a continuation inherits the prior node's full
  in-context history. The two nodes must share `cwd`; an unsatisfiable
  resume fails the dispatch before spawning. `runs.db` schema v4 records
  `node_executions.session_id`.

### Changed

- **`CHANGELOG.md` is union-merged** (SCARIFW-1304). Concurrent PRs each
  append a bullet to the same `## [Unreleased]` block, git sees two
  different lines added at the same position, and the conflict has to be
  resolved by hand — always the same way, "keep both bullets". A new root
  `.gitattributes` marks `CHANGELOG.md merge=union`, git's built-in
  line-union driver, so there is no `merge.*.driver` config and nothing
  for a contributor to install; it applies to `git rebase` as well as
  `git merge`. `src/packaging/changelog-union-merge.test.ts` proves it by
  execution rather than by reading the file: a throwaway repo in a temp
  directory seeded with this repo's real `.gitattributes` bytes, two
  branches inserting different bullets at the identical position, then
  assertions that the merge exits 0 with both bullets, no conflict
  markers and an empty unmerged index. The same helper then re-runs the
  identical scenario with only the `merge=union` line stripped and
  asserts it *does* conflict — the guard-deletion half, without which the
  positive assertions would survive someone deleting the line. Every git
  call is hermetic (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`,
  `GIT_ATTR_NOSYSTEM`, local identity, `commit.gpgsign=false`, hooks
  disabled), the test is not env-gated, and it runs in the existing
  `npm test` CI matrix. Accepted tradeoff, per the ticket: union merge is
  line-wise, so it can leave a duplicate or oddly-ordered bullet, which
  is tidied at release — no merge driver, changelog linter or
  `changelog.d/` fragment scheme is added. `.gitattributes` is not in the
  package `files` list, so nothing changes for consumers.

### Fixed

- The per-run outputs MCP socket now binds under a short per-run
  directory in `os.tmpdir()` instead of beneath `MINIFAC_HOME`, so a
  deep home no longer exceeds the platform `sun_path` limit
  (104 bytes on macOS/BSD, 108 elsewhere). The path is length-checked
  before anything is created, and a failure to start the server is now
  reported on stderr, as a stream event, and in the run log, naming that
  the `mcp__minifac__report_*` tools will be absent for the run (#35,
  #49). Set `TMPDIR` to a shorter directory if the guard trips.
- A `{{ priorResults.* }}` token passed through a `uses:` node's
  `inputs:` was erased to `""` at load time; load-time substitution now
  resolves `inputs.*` only and leaves other namespaces for dispatch
  (#33, #45).
- An `extends:` layer that overrides a node the base does not declare
  is a load error naming the layer and the base's nodes, unless the same
  layer's `edges:` wires the new node in (#34, #46). Previously the
  orphan node was added silently and, having no inbound edge, started at
  run begin.
- Pinned `fast-uri` to 3.1.7 to clear four high advisories
  (GHSA-5jgf-p345-68v8 and related) within the dependency cooldown (#32).

### Security

- **`minifac serve` refuses requests from foreign web pages**
  (SCARIFW-1550). A request whose `Host` is not `127.0.0.1`, `localhost`
  or `[::1]` at the bound port gets `403` (DNS rebinding), as does any
  non-`GET`/`HEAD` request whose `Origin` is not the daemon's own;
  `POST /api/runs` without `Content-Type: application/json` gets `415`.
  Before this, a page the operator visited could start one of their
  factories in a `cwd` of its choosing with a cross-origin `text/plain`
  POST.
- **A test fails on an unpinned Bearer install in CI** (SCARIFW-2125).
  `src/ci/bearer-install-pinned.test.ts` reads every workflow under
  `.github/workflows` and fails on `bearer/bearer-action`, on a downloaded
  script piped into a shell, on a fetch of Bearer's `install.sh`, and on a
  release install whose `BEARER_VERSION` is not an exact x.y.z or whose
  tarball is not checked with `sha256sum -c` against a 64-hex
  `BEARER_SHA256` before extraction. It also pins `bearer.yml`'s scan to
  `sast,secrets` at `critical,high` with no token and no persisted
  checkout credentials. The workflow itself is unchanged: it has installed
  the pinned release since SCARIFW-1550.

## [0.1.2] — 2026-06-18

### Security

- Cleared all `npm audit` findings (was 1 critical, 3 high, 1 low).
  Bumped `vitest` to `^4.1.8` (drops the vulnerable transitive
  `esbuild`), pinned `hono` to `4.12.25` (patched production
  dependency) and `nanoid` to `3.3.12` via `overrides`; `ws` resolves
  to `8.21.0`. `npm audit --audit-level=high` now exits clean and the
  dependency-freshness gate stays green.
- Added the `action-security` CI workflow: every push and PR now runs
  `twinsunllc/github-actions-security-checker` (SHA-pinned to v1.4.3)
  to enforce SHA-pinning and verified publishers across
  `.github/workflows`. See
  [`0034-Action-Pinning-Enforcement`](docs/decisions/0034-Action-Pinning-Enforcement.md).

## [0.1.1] — 2026-05-22

Initial public release.

### CLI

- `minifac init [--with-sdd]` — bootstrap `inputs/`, `.minifac/`, and
  (optionally) a starter SDD factory in the current repo
- `minifac run <change>` — execute a factory against a brief; default
  bounded-height TUI, `--raw` for pipes / CI, `--in-place` to skip
  worktree creation, `--factory <name>` to override the brief's
  declared factory, `--force` to override blocked-deps refusal
- `minifac brief <change>` — interactive brief authoring
- `minifac autorun` — long-running daemon that polls `inputs/` and
  dispatches ready briefs as they appear
- `minifac serve [dir]` — local web viewer at `http://127.0.0.1:4280`
  (localhost-only, no auth)
- `minifac runs [show <id>]` — query the run history persisted to
  `~/.minifac/runs.db`
- `minifac merge <change|run-id>` — fast-forward (or any-merge) a
  finished run's branch back into the base
- `minifac briefs` — see what's queued, blocked, ready, running, done
- `minifac prune` — reclaim disk from finished worktrees and outputs
- `minifac steps` — list reusable steps in scope

### Runtime

- Fresh git worktree per run at `~/.minifac/worktrees/`
- Run-scoped branches: `run/<change>-<slug>`
- Structured event log persisted to SQLite, replayable after the fact
- Claude executor with streaming output and sentinel-based
  success/failure signaling
- Two-pane interactive TUI by default for both `minifac run` and
  `minifac autorun`
- Bundled `hello.yaml` (one-node smoke test) and `sdd.yaml` (the
  spec-driven loop)
- Factory composition via `extends:` and reusable steps via `uses:`
- Dependent briefs (`depends_on:` in frontmatter) with cycle detection

### OSS infrastructure

- MIT licensed (`LICENSE`)
- Contribution guide (`CONTRIBUTING.md`)
- GitHub Actions for CI, dependency review, scheduled npm audits,
  and CodeQL — all actions SHA-pinned per
  `docs/decisions/0024-CI-Security-Policy.md`
- CI rejects dependencies published less than 3 days ago
  (`scripts/check-dep-freshness.mjs`)
- npm publish gated through OIDC trusted publisher with provenance

[Unreleased]: https://github.com/twinsunllc/minifac/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/twinsunllc/minifac/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/twinsunllc/minifac/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/twinsunllc/minifac/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/twinsunllc/minifac/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/twinsunllc/minifac/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/twinsunllc/minifac/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/twinsunllc/minifac/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/twinsunllc/minifac/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/twinsunllc/minifac/releases/tag/v0.1.1
