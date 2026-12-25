---
status: accepted
date: 2026-12-24
supersedes: []
superseded-by: null
tags: [decision]
---

# 0058: Check the code a command node runs by digest, not by making it read-only

> Amended by [[0059-Code-Trees-Before-Every-Node-And-Factory-Dir]] (SCARIFW-3628):
> the comparison below runs before every dispatch, whatever the node's executor,
> not only before `command` nodes. Everything else here stands.

## Context

A `command` node ([[0051-Command-Executor]]) runs with whatever credentials its
environment carries, and what it runs is often a script from the factory's own
checkout, reached directly or through a `.claude/skills/<name>` symlink in the
workspace. An agent node earlier in the same run executes as the same user, so
it can rewrite the script or replace the symlink, and the command node would run
the replacement with its credentials (SCARIFW-3612). [[0057-Output-Digests-Over-Read-Only-Outputs]]
closed the same gap for outputs, which are data; this one is code.

Step and workflow files are not part of the problem: `loadFactory` reads them,
and inlines `uses:` steps, before any node runs. A `run:` string is therefore
fixed at load, but a file it names is read when the command starts.

## Decision

The [[Runner]] records the directories a `command` node may execute from before
the run's first dispatch, and compares them with the disk before every `command`
dispatch. A difference fails the node about to start, before it is dispatched,
with `code_tree_changed: <label> <path>: recorded <what>, found <what>`.

- **Which directories.** Those the caller names in `RunOptions.codeTrees`, and
  the pinned library's materialized tree, which the runner knows by itself
  (`LoadedFactory.libraryRoot`). The project root is not added on the caller's
  behalf. From the CLI the project is the repository the run is changing, so
  checking it would refuse ordinary runs. A caller whose factory lives in a
  checkout of its own, as Scarif's worker's does, names it.
- **What is compared.** For every entry, its kind; for a file also its size,
  whether any executable bit is set, and the SHA-256 of its bytes; for a symlink
  its target string. An entry added or removed is a difference. The root is
  resolved with every symlink on its path, so a root that was replaced by a link
  is one too. Links inside a tree are not followed: a caller that exposes files
  through links names the directory they lead to as a tree of its own.
- **Order.** Kinds, sizes, modes and link targets are compared across the whole
  tree before any file is read, so a file grown to 1 TB is refused without being
  hashed.
- **Skipped.** Directories named `.git` and `__pycache__`. Git refreshes its
  index on a read, and any Python an agent runs may write bytecode beside a
  module; neither is a reason to end a run. Skipping `__pycache__` alone would
  leave a way in, because Python runs a `.pyc` whose recorded mtime and size
  match the source. The `command` executor therefore gives each command
  `PYTHONPYCACHEPREFIX`, an empty directory of its own, and
  `PYTHONDONTWRITEBYTECODE=1`, set after everything a caller supplies. Since
  [[0059-Code-Trees-Before-Every-Node-And-Factory-Dir]] the `claude` executor
  does the same for each node it spawns.
- **Resume.** The trees are recorded when the process starts the run or resumes
  it. The digests are not kept in runs.db.
- **No switch.** A caller that passes no `codeTrees` gets no check beyond the
  library's. There is no option or variable that turns off a check that was
  asked for.

## Consequences

- A tampered script ends the run loudly at the next command node, whether or not
  that node would have run it. It is detected, not prevented, and the original is
  not restored.
- A factory whose nodes write into a checked tree breaks at its next command
  node. Such a file belongs in the workspace or in the node's outputs.
- Each check reads every file in the trees, on the runner's own thread.
- Not covered:
  - a file changed after the check, while the command node runs, by a process
    that outlived its node or by an earlier command of the same node;
  - code outside the trees, such as the workspace's repositories, an installed
    tool or a file a tree's symlink leads to;
  - `.git`, including hooks and configuration a `git` command run there would
    use, and a file inside `__pycache__` that a command names by path;
  - Python started with `-I` or `-E`, which ignores both variables, by a
    command or, since ADR 0059, by an agent in a `claude` node, which can also
    unset them in its own shell;
  - a tree already changed when the run starts or resumes. It is recorded as
    found. The library's tree is cached under `$MINIFAC_HOME` between runs, so
    a change an earlier run made to it is in that position.

## Alternatives considered

- **Make the trees read-only, or keep them where a node cannot write.**
  Rejected for the reason in ADR 0057: every node runs as one user, which owns
  the files and can `chmod` them back or rename their parent. A second owner
  needs root, which minifac does not have.
- **Run each script from a private copy.** Rejected: the copy belongs to the same
  user, so it needs the same check, and a `run:` string would have to be
  rewritten to point at it.
- **Check only the files a `run:` string names.** Rejected: a script reads
  modules, configuration and other scripts beside it, and a shell string cannot
  be reliably parsed for paths.
- **`git status` in the checkout.** Rejected: its answer comes from `.git`, which
  the same user can write, and it says nothing about ignored files.
- **Compare `__pycache__` too.** Rejected: an agent that imports one of the
  factory's modules would end the run.

## Related

- [[Runner]]
- [[Executor]]
- [[0051-Command-Executor]]
- [[0057-Output-Digests-Over-Read-Only-Outputs]]
- [[0059-Code-Trees-Before-Every-Node-And-Factory-Dir]]
