---
status: accepted
date: 2026-12-25
supersedes: []
superseded-by: null
tags: [decision]
---

# 0059: Code trees before every node, and the factory_dir token

## Context

[[0058-Code-Tree-Digests-Before-Command-Nodes]] holds a `command` node to the
code its run started with: the directories a caller names in `codeTrees` are
recorded before the first dispatch and compared before each `command` dispatch.
Two gaps remained (SCARIFW-3628, a follow-up of SCARIFW-3612 and SCARIFW-3623):

- A gate is not always a `command` node. A `claude` gate reads the factory's
  scripts, and may run them, with whatever its session can reach. It was not
  checked, so an earlier node could rewrite a script a `claude` gate then ran.
- A step had no way to name the pinned checkout. Several factories' gates read
  their scripts from the factory repository's clone under the run's cwd
  (`<cwd>/<name>-factory/`), found by a `factory_dir:` input or by searching for
  a `factory.yaml`. That clone is there only because the repository is attached
  to the work item: a node of the run can write it, it sits at the branch the run
  works on rather than the pinned ref, and no caller names it as a code tree.
  `.claude/skills` reaches only `skills/`, and only through a symlink that a
  copy-mode exposure does not have.

## Decision

- **Every dispatch is checked.** The runner compares the code trees before every
  node's dispatch, whatever its executor, at the same point and with the same
  `code_tree_changed:` line and failure as before. A node that judges the run must
  not be handed scripts the run itself rewrote, and the runner cannot tell a gate
  from any other node.
- **`{{ run.factory_dir }}`.** `runFactory` takes `factoryDir`, the absolute path
  of the pinned checkout the embedder materialized. The token resolves to it in a
  node's prompt, `base`, `cwd`, a command's `run` (as an environment variable,
  per [[0051-Command-Executor]]) and `cwd`, and a step input. Every command's env
  carries `MINIFAC_FACTORY_DIR`, the same path or the empty string. With no
  `factoryDir` the token fails the node that binds it, as `run.base_sha` does: an
  empty string would turn `{{ run.factory_dir }}/gates/x` into `/gates/x`. A
  node-level `cwd` is substituted with the prompt and commands, before the
  executor is dispatched, so a token there fails the node and the run finalizes
  as failed; before this ADR a `cwd` binding `run.base_sha` on a run without one
  made `runFactory` reject instead. A
  relative `factoryDir` makes `runFactory` throw, since it would resolve against
  whatever cwd a node has. An embedder that names `factoryDir` names the same
  directory as a code tree, so what a step reads through the token is compared
  before every node; minifac does not add it on the embedder's behalf, as it adds
  nothing to `codeTrees` but the library.
- **A `claude` node's Python ignores `__pycache__`.** The check skips
  `__pycache__` (0058), and Python runs a `.pyc` whose recorded mtime and size
  match its source. Before this, only the `command` executor kept Python from
  reading one; an agent node's Python, and a script a `claude` gate ran, read
  bytecode an earlier node had planted beside a pinned module, and every tree
  still matched. The `claude` executor now spawns each node with
  `PYTHONPYCACHEPREFIX`, an empty temporary directory of that node's own,
  removed when the node ends, and `PYTHONDONTWRITEBYTECODE=1`, both set after
  the inherited environment so it cannot override them. An embedder that runs
  `claude` nodes with an executor of its own (Scarif's worker) must do the same.
- **`cwd_factory_path` load warning.** The loader warns on a node that names
  `<name>-factory` relative to the run's cwd (bare, after `./` or `../`, or after
  the run's cwd spelled `{{ run.cwd }}`, `$PWD`, `${PWD}` or `$(pwd)`, bare or in
  double quotes, and a `/`) in its `cwd`, a `with` string, a command's `run` or
  `cwd`, or a step input. It is a warning, never an error, and `strictBudgets` does not
  promote it: existing factories keep loading while their owners move.

## Consequences

- A graph whose node writes into a checked tree now fails at its next node of any
  kind, including a graph with no `command` node after the write. Before, it
  failed only at its next `command` node.
- Each dispatch walks the trees once (sizes first, then SHA-256, as in 0058).
  Factory checkouts are small; a factory with large assets in its checkout pays
  for them on every node.
- `minifac run` and `minifac serve` pass no `factoryDir`. A factory there that
  binds the token fails at that node rather than reading a guessed path.
- The warning matches path text. A step that finds the clone another way (a
  `find . -name factory.yaml`) is not reported, and neither is a name followed by
  whitespace or a shell separator rather than `/` (`cd cudrc-factory && sh
  gates/check.sh`, `--factory-dir cudrc-factory --strict`). What guards the gate then is that
  the clone is not trusted: a gate that reads the pinned checkout is checked, and
  one that reads the clone is reading code the run could change.
- The bytecode isolation holds for Python the agent starts as usual. Python
  started with `-I` or `-E` ignores both variables, and an agent can unset them
  in its own shell; a gate agent that does either reads whatever `__pycache__`
  holds. This is the limit 0058 lists for commands, now for `claude` nodes too.
- A `claude` gate reads the pinned checkout because its prompt says to. The
  runner cannot stop an agent that reads the clone instead; it guarantees that
  the pinned checkout is what the run started with.

## Alternatives considered

- **Check only nodes marked as gates.** Rejected: there is no such mark, and
  adding one makes an unmarked gate unchecked by default.
- **Add the cwd clone to the code trees.** Rejected: the clone is the branch the
  run is changing when the factory repository is a target, so checking it would
  refuse ordinary runs; and it is not the pinned ref, so matching it proves
  nothing about the factory's code.
- **Pass the empty string when `factoryDir` is absent.** Rejected for the reason
  above: `/gates/x` is a real absolute path.
- **Fail the load on a cwd-relative factory path.** Rejected for now: it would
  break factories before their owners can move them. The warning can become an
  error once they have.

## Related

- [[Runner]]
- [[Factory]]
- [[Step]]
- [[Executor]]
- [[0051-Command-Executor]]
- [[0058-Code-Tree-Digests-Before-Command-Nodes]]
