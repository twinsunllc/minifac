## 1. Policy and cleanup

- [x] 1.1 `src/worktree/cleanup.ts`: `resolveCleanupPolicy` (flags, env,
      project file, default), `readProjectCleanupPolicy` with load errors
      naming the file, `cleanupRunWorktree`, `formatWorktreeOutcome`,
      `recordWorktreeOutcome`
- [x] 1.2 `src/worktree/cleanup.test.ts`: default does nothing; on_success
      removes and keeps the branch; failed/quit/budget/parked keep; keep wins;
      outside `worktrees_dir` kept; dirty kept with git's reason; precedence;
      invalid file and env values refused

## 2. CLI

- [x] 2.1 `minifac run`: `--cleanup-worktree`, `--keep-worktree`; policy
      resolved before the worktree is cut; both refused with `--in-place`
- [x] 2.2 `minifac run --resume`: same policy; the gone-worktree refusal
      names `git worktree add <path> <branch>`
- [x] 2.3 `minifac autorun`: both flags, threaded to `runBriefAutomated`
- [x] 2.4 `minifac runs show`: renders `runner-action` events
- [x] 2.5 `src/cli.worktree-cleanup.test.ts`, `src/cli/run-brief.test.ts`

## 3. Docs and release

- [x] 3.1 ADR 0056, `docs/CLI.md`, `docs/concepts/Worktree.md`
- [x] 3.2 `CHANGELOG.md` `[0.5.0]`, `package.json` 0.5.0
