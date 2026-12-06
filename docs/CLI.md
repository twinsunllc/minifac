---
tags: [reference]
aliases: [cli, command-reference]
---

# CLI Reference

Complete command reference for the `minifac` binary. Each section covers
synopsis, description, arguments, flags, exit codes, and examples. For
conceptual background on the terms used here see [[Brief]], [[Factory]],
[[Run]], [[Worktree]], and [[Runs-DB]].

## Commands at a glance

| Command | What it does |
|---|---|
| [`run`](#run) | Execute a factory against a brief (or directly by factory name) |
| [`init`](#init) | Bootstrap the directory layout in a new repo |
| [`brief`](#brief) | Author a new brief interactively or from a file |
| [`briefs`](#briefs) | List briefs with their doneness and activity state |
| [`merge`](#merge) | Merge a run's branch into the default branch |
| [`prune`](#prune) | Remove stale worktrees per the hybrid cleanup policy |
| [`runs`](#runs) | List persisted runs from `runs.db` |
| [`runs show`](#runs-show) | Print (or tail) the event log for one run |
| [`steps`](#steps) | List reusable step files |
| [`autorun`](#autorun) | Long-running daemon: poll `inputs/` and run ready briefs |
| [`serve`](#serve) | Start the local web viewer and HTTP API daemon |

---

## Global flags

```
minifac [options] [command]

Options:
  -V, --version   Output the version number
  -h, --help      Display help for command
```

---

## `run`

### Synopsis

```
minifac run [options] <thing>
minifac run --resume <run> --at <node> [--feedback <file>]
```

### Description

Resolves `<thing>` as a brief path, a brief name, or a factory name and
executes the corresponding factory. When `<thing>` is a brief, minifac
creates an isolated [[Worktree]], claims a per-change lockfile, checks
`depends_on` deps, runs the factory graph, and moves the brief to
`inputs/done/` on success. When `<thing>` is a factory name, no brief is
loaded and the factory runs in a fresh worktree without marking anything
done. The run's exit code, stdout/stderr stream, and final status are all
recorded in [[Runs-DB]].

Resolution order for `<thing>`:
1. If it looks like a path (contains `/` or ends in `.md`) — load it as a
   brief file directly.
2. Otherwise try `inputs/<thing>.md` in the current working directory as a
   brief name.
3. Otherwise try `.minifac/factories/<thing>.yaml`, then
   `examples/<thing>.yaml` as a factory name.

### Arguments

| Argument | Description |
|---|---|
| `<thing>` | Brief path, brief name (resolved under `inputs/`), or factory name. Optional, and mutually exclusive with `--resume` |

### Options

| Flag | Default | Description |
|---|---|---|
| `--in-place` | off | Skip [[Worktree]] creation; run the factory in the current working directory |
| `--cleanup-worktree` | off | Remove the run's worktree when the run succeeds (`git worktree remove`, never `--force`; the branch is kept). Overrides `MINIFAC_WORKTREE_CLEANUP` and the project's `worktrees.cleanup`. Also applies with `--resume`. See [[0056-Worktree-Cleanup-On-Success]] |
| `--keep-worktree` | off | Keep the run's worktree whatever the cleanup setting. Beats every other setting. Also applies with `--resume` |
| `--raw` | off (auto) | Force raw `[nodeId] line` output even when stdout is a TTY |
| `--tui` | off (auto) | Force the interactive [[Run-TUI]] even when stdout is not a TTY |
| `--force` | off | Override a blocked-deps refusal. Does **not** bypass cycle detection |
| `--factory <name>` | (brief's declared factory) | Override the factory for this invocation. Only valid when `<thing>` resolves to a brief — see [[0020-Factory-Override-At-Invocation]] |
| `--require-clean` | off | Refuse to run if the brief (or any `depends_on` ancestor) is uncommitted. No-op for brief-less factory invocations |
| `--resume <run>` | — | Resume a recorded run at `--at` instead of starting a new one. Takes a run id or a prefix of at least 6 characters (hex digits and hyphens, so a whole id from `minifac runs` works) |
| `--at <node>` | — | With `--resume`: the node to resume at. Required |
| `--feedback <file>` | — | With `--resume`: a file whose contents are the human answer to deliver |
| `--strict-budgets` | off | Refuse a factory with a cycle that carries no budget (exit `1`, no node runs) instead of warning. Also applies with `--resume`. See [[0053-Loop-Budgets-Per-Cycle]] |

`--raw` and `--tui` are mutually exclusive. When neither is passed, the
TUI is used when stdout is a TTY; raw output is used otherwise (e.g. in CI).

`--in-place` is also implied when the brief's own frontmatter sets
`mode: "in-place"`.

Without `--strict-budgets`, a factory with an uncovered cycle (one with no
`max_traversals` edge and no `max_iterations` node on it, inside a loop that
carries a budget elsewhere) still runs, after one stderr line per cycle:

```
warning: /abs/path/f9.yaml: Cycle implement → review → implement is not covered by a budget: add `max_traversals` to the on_failure edge review → implement, or `max_iterations` to a node in the cycle.
```

#### Removing a succeeded run's worktree

Off by default: every run's worktree is kept, as it always was. To turn
it on for a project, put this in `factory.yaml` or `.minifac/config.yaml`
(not both):

```yaml
worktrees:
  cleanup: on_success   # or: never (the default)
```

Per run, `--cleanup-worktree` or `MINIFAC_WORKTREE_CLEANUP=on_success`
turns it on, and `MINIFAC_WORKTREE_CLEANUP=never` turns it off over the
project's setting. `--keep-worktree` / `MINIFAC_KEEP_WORKTREE=1` keeps
the worktree whatever else says. Precedence: keep > `--cleanup-worktree`
> `MINIFAC_WORKTREE_CLEANUP` > the project file > `never`.

With cleanup on, only a run that ends `succeeded` loses its worktree
(`git worktree remove`, then `git worktree prune`). The branch, the
`runs.db` record and `$MINIFAC_HOME/outputs/<run-id>/` stay. The worktree
is kept when the run failed for any reason (including a node that
escalated, a budget exhaustion or a quit), was parked, or still has
modified or untracked files, which git refuses to remove without
`--force`. Each decision prints one line, and `minifac runs show <id>`
prints it again from the event log:

```
[run] worktree removed: /Users/me/.minifac/worktrees/run-add-login-3f9a1c; branch run/add-login-3f9a1c kept
[run] worktree kept: /Users/me/.minifac/worktrees/run-add-login-77b20e: the run failed (node_failed); kept for inspection and `minifac run --resume`
```

See [[0056-Worktree-Cleanup-On-Success]].

#### Resuming a parked run

A node that escalates fails with no `on_failure` edge, so the run ends
naming that node and its `REASON` line is the ask (see
[[0042-Resume-At-Node]]). `--resume` is how the answer gets back in:

```
minifac run --resume 3f9a21 --at evaluate --feedback answer.txt
```

That dispatches `evaluate` ALONE — no declared start node runs — in the
run's own recorded worktree and on its own branch, with the parked run's
`priorResults` rehydrated so `{{ priorResults.<id>.outputs.<key>:read }}`,
`.status` and `.reason` resolve exactly as they did. The answer arrives
twice: as `{{ run.feedback }}` for the whole resumed run, and as a
delimited `## Human answer (resume)` block appended to the seeded
dispatch's prompt (and to that dispatch only).

The seeded dispatch is exempt from the resumed node's `max_iterations`
and spends no `max_traversals` slot — the ask is not a cycle. Every
dispatch after it is checked normally against the rehydrated counters.
The seed's `{{ node.iteration }}` is the iteration it would have had
(the rehydrated count plus one). runs.db does not record which edge
queued a dispatch, so the seed renders `{{ edge.traversals }}` as `0` and
`{{ edge.max_traversals }}` empty ([[0050-Iteration-Traversal-Tokens]]).

The resumed dispatches append to the SAME `runs.db` row: no second run,
no new worktree, no lazy prune, no lockfile. Refusals — an unknown or
ambiguous run, a missing or unknown `--at`, a worktree that is gone, an
unreadable `--feedback` file, `--resume` alongside `<thing>` — each exit
non-zero with one sentence naming the problem.

#### Brief cleanliness

By default, `minifac run` on an uncommitted brief writes a warning to
stderr and (on a TTY) pauses for 3 seconds before proceeding, so the
operator sees that the run worktree will be cut from the committed
tip and may differ from the working-tree file they just saved. Pass
`--require-clean` for CI / strict invocations: an uncommitted brief
(or ancestor) becomes a hard error and exits non-zero with no lock,
no worktree, no node execution. A non-git working directory disables
the gate silently. See `docs/decisions/0033-Brief-Cleanliness-Gate.md`
and [[Auto-Mode]] → "Cleanliness gate".

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Run succeeded |
| `1` | Usage error, resolution failure, lock conflict, or worktree setup failure |
| `2` | Run failed (`node_failed`, `graph_drained`, `unknown_executor`, `resume_unknown_node`, or `user_quit`) |
| `3` | Run failed due to budget exhaustion (`budget_exhausted`) |

### Environment variables

| Variable | Description |
|---|---|
| `MINIFAC_HOME` | Override the minifac state root (default `~/.minifac`). Affects where worktrees, locks, and `runs.db` are stored |
| `MINIFAC_WORKTREE_CLEANUP` | `never` or `on_success`: the worktree cleanup policy for this run, over the project's `worktrees.cleanup` and under `--cleanup-worktree`. Any other value refuses the run |
| `MINIFAC_KEEP_WORKTREE` | Set (to anything but empty, `0`, `false`, `no`) to keep every run's worktree, like `--keep-worktree` |
| `LANG` / `LC_ALL` / `LC_CTYPE` | Picked up by the TUI glyph selector; a UTF-8 locale enables Unicode spinners and status glyphs |

### Examples

Run a brief by name (brief file lives at `inputs/add-login.md`):

```
minifac run add-login
```

Run a brief with a factory override for a one-off A/B test:

```
minifac run add-login --factory sdd-experimental
```

Run a factory directly (no brief, no worktree branch tracking):

```
minifac run sdd
```

Resume a parked run at the node that escalated, with the answer:

```
minifac run --resume 3f9a21 --at evaluate --feedback answer.txt
```

---

## `init`

### Synopsis

```
minifac init [options]
```

### Description

Bootstraps the minifac directory layout in the current working directory.
Creates `inputs/`, `.minifac/`, `.minifac/factories/`, and a README in
`.minifac/factories/`. Existing paths are preserved — the command is safe
to re-run.

### Options

| Flag | Default | Description |
|---|---|---|
| `--with-sdd` | off | Also write a starter `.minifac/factories/sdd.yaml` that extends the bundled `minifac:sdd` factory. The bundled factory and its `minifac:openspec-*` steps ship inside the installed package, so the starter is runnable end-to-end after `npm install` — no need to copy `examples/` from the source tree. |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Succeeded (or already initialized) |
| `1` | A filesystem error prevented one or more paths from being created |

### Examples

Minimal init (inputs + .minifac skeleton):

```
minifac init
```

Init with a starter SDD factory config:

```
minifac init --with-sdd
```

---

## `brief`

### Synopsis

```
minifac brief [options] <name>
```

### Description

Authors a new [[Brief]] at `inputs/<name>.md` via a one-question-at-a-time
interactive prompt, or non-interactively from a YAML/JSON answers file. The
authoring flow mirrors the `/brief` skill in Claude Code — both surfaces
share the same question schema and produce the same file format. Running
`minifac brief` in a non-TTY without `--from` is an error.

During interactive mode, entering `:q` or sending EOF stops the session
early. A partial brief is written if `change` and `factory` were answered;
otherwise nothing is saved.

### Arguments

| Argument | Description |
|---|---|
| `<name>` | Change name, used as the default answer for the `change` frontmatter field and as the output filename |

### Options

| Flag | Default | Description |
|---|---|---|
| `--from <file>` | — | Non-interactive mode: read answers from a `.yaml`, `.yml`, or `.json` file |
| `--out <path>` | `inputs/<name>.md` | Override the output path |
| `--force` | off | Overwrite an existing brief file |

#### Answers file schema (for `--from`)

Required fields: `change`, `factory`, `background`, `what_to_do`,
`acceptance_criteria`. Optional: `out_of_scope`, `base_branch`, `model`.
Unknown keys are rejected.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Brief written successfully |
| `1` | File already exists and `--force` not passed; parse error in `--from` file; non-TTY stdin without `--from`; early exit without enough frontmatter to save |

### Examples

Interactive authoring:

```
minifac brief add-login
```

Non-interactive from a YAML answers file:

```
minifac brief add-login --from answers/add-login.yaml
```

---

## `briefs`

### Synopsis

```
minifac briefs [options]
```

### Description

Lists all briefs discovered in `inputs/` (active) and `inputs/done/` (done),
joined against [[Runs-DB]] for activity data. The default table shows change
name, doneness state, activity, dependency summary, and the last run's id,
branch, and end time. A brief can be active with `succeeded` activity when
the run landed but the file has not yet been moved to `inputs/done/` — this
is normal and expected.

### Options

| Flag | Default | Description |
|---|---|---|
| `--state <s>` | (all) | Filter by doneness: `active`, `done`, or `missing` |
| `--activity <s>` | (all) | Filter by activity: `none`, `running`, `succeeded`, or `failed` |
| `--ready` | off | Shortcut filter: active briefs with all deps satisfied and no in-flight or succeeded run |
| `--inputs <d>` | `<cwd>/inputs` | Override the inputs directory |
| `--json` | off | Emit a JSON array instead of a table |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Succeeded (including zero results) |
| `1` | Invalid filter value or could not open `runs.db` |

### Examples

Show all briefs:

```
minifac briefs
```

Show only briefs that are ready to run:

```
minifac briefs --ready
```

---

## `merge`

### Synopsis

```
minifac merge [options] <arg>
```

### Description

Merges the git branch produced by a run into the repository's default
branch. Accepts either a run-id prefix (6 or more hex characters, resolved
against [[Runs-DB]]) or a change name. The command verifies that the working
tree is clean, checks out the default branch if necessary, attempts a
fast-forward merge, and falls back to a merge commit if fast-forward fails.
If both fast-forward and merge-commit fail (conflicts), the merge is aborted
and the conflicting paths are printed.

Minifac detects the default branch by reading git's `origin/HEAD` or falling
back to a local `main`. To pin a specific branch, set `default_branch:` in
`~/.minifac/config.yaml` or `.minifac/config.yaml`.

### Arguments

| Argument | Description |
|---|---|
| `<arg>` | A run-id prefix (6+ hex chars) or a change name |

### Options

| Flag | Default | Description |
|---|---|---|
| `--ff-only` | off | Refuse the merge-commit fallback; fail if fast-forward is not possible |
| `--pick` | off | When multiple runs match a change name, show an interactive picker |
| `--force` | off | Allow merging a run whose status is not `succeeded` |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Branch merged successfully |
| `1` | Resolution failure, dirty working tree, checkout failure, fast-forward failure (with `--ff-only`), or merge conflict |

### Examples

Merge by change name (picks the single succeeded run for that change):

```
minifac merge add-login
```

Merge by run-id prefix:

```
minifac merge a3f7c9
```

---

## `prune`

### Synopsis

```
minifac prune [options]
```

### Description

Removes stale [[Worktree]] directories under `~/.minifac/worktrees/` (or the
configured `worktrees_dir`) per the hybrid cleanup policy defined in
[[0010-Worktree-Cleanup-Hybrid]]. Without flags, the default policy removes
worktrees whose branch has merged to the default branch and are older than
the configured age cutoff. `minifac run` performs a lazy best-effort prune
before each new run; explicit `minifac prune` is for intentional bulk
cleanup.

### Options

| Flag | Default | Description |
|---|---|---|
| `--all` | off | Remove fresh, merged-old, and unmerged-old worktrees (does not touch failed by default) |
| `--merged` | off | Remove worktrees whose branch has merged to the default branch (this is the implicit default policy) |
| `--older-than <duration>` | (config default) | Override the age cutoff. Format: `<int><m\|h\|d>` — e.g. `7d`, `12h`, `30m` |
| `--failed` | off | Also remove worktrees from failed runs |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Prune completed (some or zero worktrees removed) |
| `1` | Invalid `--older-than` format or config load error |

### Examples

Remove all merged worktrees older than the default cutoff:

```
minifac prune --merged
```

Remove everything older than 3 days, including failed runs:

```
minifac prune --all --older-than 3d --failed
```

---

## `runs`

### Synopsis

```
minifac runs [options]
```

### Description

Lists runs persisted in [[Runs-DB]], most recent first. The table shows id
prefix, change/factory label, status, start time, branch name, and duration.
A run is stored as `running` while in flight and updated to `succeeded` or
`failed` when it terminates; you may see `running` rows for abandoned runs if
the process was killed without a clean exit.

### Options

| Flag | Default | Description |
|---|---|---|
| `--factory <name>` | (all) | Filter by factory name |
| `--change <name>` | (all) | Filter by brief change name |
| `--status <s>` | (all) | Filter by status: `running`, `succeeded`, or `failed` |
| `--limit <n>` | `20` | Cap the number of rows returned |
| `--json` | off | Emit a JSON array instead of a table |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Succeeded (including zero results) |
| `1` | Invalid `--status` or `--limit` value, or could not open `runs.db` |

### Examples

List the 20 most recent runs:

```
minifac runs
```

Show only failed runs for a specific change:

```
minifac runs --change add-login --status failed
```

---

## `runs show`

### Synopsis

```
minifac runs show [options] <id>
```

### Description

Prints the persisted event log for a single run identified by its full UUID
or an unambiguous prefix. Events are rendered in the same `[nodeId] line`
format as the raw `run` output. A summary line (`[run] succeeded` or
`[run] failed (reason)`) is appended when the run has a terminal status.

`--follow` polls the store at ~250 ms intervals until the run reaches a
terminal status, making it useful for watching an in-flight run from a
second terminal. The poll loop stops automatically after reaching an internal
ceiling (approximately 150 seconds) to prevent indefinite blocking.

### Arguments

| Argument | Description |
|---|---|
| `<id>` | Full run UUID or an unambiguous prefix |

### Options

| Flag | Default | Description |
|---|---|---|
| `--follow` | off | Tail an in-flight run via short-interval polling; exits when the run reaches a terminal status |
| `--json` | off | Emit NDJSON — one JSON event object per line |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Log printed successfully (or poll ceiling reached with `--follow`) |
| `1` | Run not found, ambiguous prefix, or could not open `runs.db` |

### Examples

Print the log for a completed run:

```
minifac runs show a3f7c9b2
```

Tail an in-flight run:

```
minifac runs show a3f7c9b2 --follow
```

---

## `steps`

### Synopsis

```
minifac steps [options]
```

### Description

Lists reusable step YAML files discovered in `.minifac/steps/` (local) and
`examples/steps/` (built-in). The table shows name, version, source, and
description. Steps that fail to parse are listed with an error note rather
than being silently omitted. Local steps sort before built-in steps; within
each group, steps are sorted by name.

### Options

| Flag | Default | Description |
|---|---|---|
| `--source <s>` | `all` | Filter by source: `local`, `built-in`, or `all` |
| `--json` | off | Emit a JSON array instead of a table |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Succeeded (including zero results) |
| `1` | Invalid `--source` value |

### Examples

List all available steps:

```
minifac steps
```

List only local steps defined in this repo:

```
minifac steps --source local
```

---

## `autorun`

### Synopsis

```
minifac autorun [options]
```

### Description

Polls the inputs directory for ready [[Brief|briefs]] and runs them
automatically. Long-running by default; use `--once` for single-shot CI
pipelines. A brief is considered ready when its doneness is `active`, its
`depends_on` deps are all satisfied, and there is no currently running or
recently succeeded run for that change. Briefs are dispatched in mtime order
(oldest file first) up to `--max-concurrent` parallel slots.

Signal behavior: the first `SIGINT` or `SIGTERM` stops accepting new briefs
and waits for in-flight runs to finish. Pass `--force` to make the first
signal kill in-flight executors immediately (exit 2 if any were killed); a
second signal always kills immediately even without `--force`.

An `fs.watch` listener provides sub-interval wake-ups when new files appear;
polling continues at `--interval` as a fallback.

Per-session failure cap: after `--max-failures` consecutive failures
of the same change (default `3`), autorun stops scheduling that change
and emits `skipped reason=failure-cap`. The counter is purely
in-memory — restart autorun to reset. Pass `--max-failures 0` to
disable. See [[Auto-Mode]] for which failure reasons count.

Cleanliness gate: autorun refuses to dispatch a brief whose
`inputs/<change>.md` (or any `depends_on` ancestor's file) is in an
unclean git state — untracked, modified, or staged. The skip event
carries `reason=unclean` with a `detail` of the porcelain status code
(root offender) or `<offending> (<code>)` (ancestor offender).
Recovery: commit the brief, stash it, or invoke `minifac run`
(which has its own warn-and-pause flow). There is no autorun flag to
bypass this gate. A non-git working directory disables the gate; the
scheduler emits exactly one startup `info` event noting the
degradation. See [[Auto-Mode]] → "Cleanliness gate" and
`docs/decisions/0033-Brief-Cleanliness-Gate.md`.

### Options

| Flag | Default | Description |
|---|---|---|
| `--watch <dir>` | `<cwd>/inputs` | Directory to poll for brief files |
| `--max-concurrent <n>` | `1` | Maximum number of parallel runs |
| `--max-failures <n>` | `3` | Per-session failure cap per change (consecutive failures). `0` disables the cap (legacy indefinite-retry behavior). Restart autorun to reset the counter |
| `--interval <ms>` | `10000` | Poll cadence in milliseconds |
| `--once` | off | Run a single poll cycle, wait for all dispatched runs, then exit |
| `--filter <expr>` | (all) | Glob (e.g. `feat-*`) or `/regex/` matched against the brief's change name |
| `--dry-run` | off | Run a single poll cycle, print scheduling decisions, invoke no runs |
| `--json` | off | Emit log lines as one JSON object per line (includes a `startup` event with resolved options) |
| `--force` | off | On first `SIGINT`/`SIGTERM`, kill in-flight child executors instead of waiting for them to finish |
| `--strict-budgets` | off | A brief whose factory has a cycle that carries no budget fails its run at factory load (`completed status=failed reason=factory load: …`) instead of logging a `load-warning` event and running. See [[0053-Loop-Budgets-Per-Cycle]] |
| `--cleanup-worktree` | off | Remove each run's worktree when it succeeds. See `minifac run --cleanup-worktree` and [[0056-Worktree-Cleanup-On-Success]] |
| `--keep-worktree` | off | Keep each run's worktree whatever the cleanup setting |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Clean stop (all in-flight runs finished normally) |
| `1` | Invalid options or could not open `runs.db` |
| `2` | Stopped with `--force` and at least one in-flight run was killed |

### Environment variables

| Variable | Description |
|---|---|
| `MINIFAC_HOME` | Override the minifac state root (affects `runs.db` path and lock directory) |

### Examples

Long-running daemon on the default inputs directory:

```
minifac autorun
```

CI one-shot with a glob filter:

```
minifac autorun --once --filter "feat-*"
```

Preview scheduling decisions without starting anything:

```
minifac autorun --dry-run
```

---

## `serve`

### Synopsis

```
minifac serve [options] [dir]
```

### Description

Starts the local minifac daemon, which provides a web-based run viewer and
an HTTP API backed by [[Runs-DB]]. The server runs until it receives
`SIGINT` or `SIGTERM`. The `[dir]` argument controls which directory the
server watches for factory YAML files (used by the web viewer's factory
browser).

**Loopback only.** The `--host` value is validated against an explicit
allow-list (`127.0.0.1`, `::1`, `localhost`, `::ffff:127.0.0.1`); any other
value is refused at startup with a clear error message. This is intentional:
the daemon has no authentication, no TLS, and no audit logging. Exposing it
on a network interface is a separate proposal — auth must land first.

### Arguments

| Argument | Default | Description |
|---|---|---|
| `[dir]` | `.` | Directory to watch for factory YAML files |

### Options

| Flag | Default | Description |
|---|---|---|
| `--port <number>` | `4280` | TCP port to bind |
| `--host <string>` | `127.0.0.1` | Loopback host to bind. Only `127.0.0.1`, `::1`, `localhost`, or `::ffff:127.0.0.1` are accepted — non-loopback values fail startup |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Clean shutdown after receiving `SIGINT` or `SIGTERM` |
| `1` | Invalid `--port`, non-loopback `--host`, or daemon failed to start |

### Examples

Start the viewer on the default port:

```
minifac serve
```

Bind to a different port and watch a specific directory:

```
minifac serve --port 4281 ./my-project
```

---

## Configuration reference

Most path-related defaults can be overridden in `~/.minifac/config.yaml`
(global) or `<repo>/.minifac/config.yaml` (per-repo). Per-repo settings
take precedence for `worktrees_dir` and `default_branch`; `locks_dir` is
machine-state and is only read from the global config.

| Key | Default | Description |
|---|---|---|
| `worktrees_dir` | `$MINIFAC_HOME/worktrees` | Where run worktrees are created |
| `locks_dir` | `$MINIFAC_HOME/locks` | Where per-change lockfiles are stored (global only) |
| `default_branch` | (auto-detected from `origin/HEAD` or `main`) | The branch `minifac merge` targets |
| `runs_db` | `$MINIFAC_HOME/runs.db` | Path to the SQLite run history database |

`MINIFAC_HOME` defaults to `~/.minifac` and can be overridden by the
environment variable of the same name.
