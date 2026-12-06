import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { Brief } from "../brief/loader.js";
import { CheckMergeExecutor } from "../executor/check-merge.js";
import { ClaudeExecutor } from "../executor/claude.js";
import { ExecutorRegistry } from "../executor/registry.js";
import { type FactoryLoadWarning, type LoadedFactory, loadFactory } from "../factory/loader.js";
import { runFactory } from "../runner/run.js";
import type { RunStore } from "../storage/run-store.js";
import {
  type ResolvedCleanupPolicy,
  cleanupRunWorktree,
  recordWorktreeOutcome,
  resolveCleanupPolicy,
} from "../worktree/cleanup.js";
import { loadWorktreeConfig } from "../worktree/config.js";
import { gitDefaultBranch, gitRevParseHead, gitWorktreeAdd } from "../worktree/git.js";
import { appendFailedRun } from "../worktree/journal.js";
import { type LockHandle, LockHeldError, claimLock } from "../worktree/lock.js";
import {
  computeRepoHash,
  lockPathForKey,
  runBranchName,
  runSlugFromId,
  runWorktreeDirName,
  runWorktreePathForDir,
  worktreeKeyForBrief,
} from "../worktree/paths.js";
import { pruneWorktrees } from "../worktree/prune.js";
import { resolveFactoryByName } from "./resolve.js";

export interface RunBriefAutomatedArgs {
  brief: Brief;
  cwd: string;
  store?: RunStore;
  buildRegistry?: () => ExecutorRegistry;
  abortSignal?: AbortSignal;
  /** Optional per-event sink. The autorun TUI threads this through so the
   *  embedded run view reflects live executor output. */
  onEvent?: (entry: import("../executor/types.js").EmittedEvent) => void;
  /** When true, the runner SHALL NOT invoke `markBriefDone` on terminal
   *  success. Autorun passes this when its auto-merge step is enabled, so
   *  the wrapper owns the mark-done call (gated on a successful merge). */
  skipMarkDone?: boolean;
  /** @internal Test seam. Default = real `claimLock`. Used by ordering
   *  tests to observe when the lockfile `release` is invoked relative to
   *  the run store's `finalizeRun` resolution. */
  claimLockFn?: (lockPath: string) => Promise<LockHandle>;
  /** `--strict-budgets`: an uncovered cycle fails the load (ADR 0053). */
  strictBudgets?: boolean;
  /** `autorun --keep-worktree`: keep the run's worktree whatever the
   * cleanup setting (ADR 0056). `MINIFAC_KEEP_WORKTREE` is honored either way. */
  keepWorktree?: boolean;
  /** `autorun --cleanup-worktree`: remove the worktree of a run that
   * succeeds (ADR 0056). */
  cleanupWorktree?: boolean;
  /** Receives each load warning when the factory loads (autorun logs them). */
  onLoadWarning?: (warning: FactoryLoadWarning) => void;
}

export interface RunBriefAutomatedResult {
  status: "succeeded" | "failed";
  runId: string;
  reason?: string;
  worktreePath?: string;
}

function defaultRegistry(): ExecutorRegistry {
  const reg = new ExecutorRegistry();
  reg.register(new ClaudeExecutor());
  reg.register(new CheckMergeExecutor());
  return reg;
}

/**
 * Run one brief end-to-end the same way `minifac run` does: resolve the
 * brief's factory, claim the per-change lockfile, create the worktree,
 * invoke the runner, finalize. Returns a structured result rather than
 * printing to stderr — caller (autorun) is responsible for emitting log
 * events.
 *
 * Errors during setup (factory resolution, lock contention, worktree
 * creation) surface as `{ status: "failed", reason: <category> }`. Errors
 * from the runner itself surface with that runner's `reason`.
 */
export async function runBriefAutomated(
  args: RunBriefAutomatedArgs,
): Promise<RunBriefAutomatedResult> {
  const { brief, cwd, store, abortSignal } = args;
  const runId = randomUUID();
  const briefMode_inPlace = (brief.frontmatter as { mode?: string }).mode === "in-place";

  let factoryPath: string;
  try {
    factoryPath = await resolveFactoryByName(brief.frontmatter.factory, cwd);
  } catch (err) {
    return { status: "failed", runId, reason: `factory resolution: ${(err as Error).message}` };
  }

  let loaded: LoadedFactory;
  try {
    loaded = await loadFactory(factoryPath, cwd, { strictBudgets: args.strictBudgets === true });
  } catch (err) {
    return { status: "failed", runId, reason: `factory load: ${(err as Error).message}` };
  }
  for (const w of loaded.warnings ?? []) args.onLoadWarning?.(w);
  const factoryName = loaded.factory.name;

  const config = await loadWorktreeConfig(cwd);
  const repoHash = await computeRepoHash(cwd);
  const slug = runSlugFromId(runId);
  const change = brief.frontmatter.change;
  const branchName = runBranchName(change, slug);
  const worktreeDirName = runWorktreeDirName(change, slug);
  const key = worktreeKeyForBrief(repoHash, change, factoryName);

  if (!briefMode_inPlace) {
    try {
      await pruneWorktrees({ config, callerRepoCwd: cwd, options: { lazy: true } });
    } catch {
      // best effort
    }
  }

  let cleanupPolicy: ResolvedCleanupPolicy | undefined;
  if (!briefMode_inPlace) {
    try {
      cleanupPolicy = await resolveCleanupPolicy({
        projectRoot: cwd,
        keep: args.keepWorktree === true,
        cleanup: args.cleanupWorktree === true,
      });
    } catch (err) {
      return { status: "failed", runId, reason: `worktree cleanup: ${(err as Error).message}` };
    }
  }

  const lockPath = lockPathForKey(config, key);
  let lock: LockHandle | undefined;
  try {
    lock = await (args.claimLockFn ?? claimLock)(lockPath);
  } catch (err) {
    if (err instanceof LockHeldError) {
      return {
        status: "failed",
        runId,
        reason: `lockfile held for key \`${key}\` (PID ${err.holdingPid})`,
      };
    }
    return { status: "failed", runId, reason: `lock claim: ${(err as Error).message}` };
  }

  let runCwd: string;
  let runBaseBranch = "";
  if (briefMode_inPlace) {
    runCwd = cwd;
  } else {
    const wtPath = runWorktreePathForDir(config, worktreeDirName);
    let baseRev: string;
    if (brief.frontmatter.base_branch && brief.frontmatter.base_branch.length > 0) {
      baseRev = brief.frontmatter.base_branch;
      runBaseBranch = brief.frontmatter.base_branch;
    } else {
      try {
        baseRev = await gitRevParseHead(cwd);
      } catch (err) {
        await lock.release().catch(() => undefined);
        return { status: "failed", runId, reason: `git rev-parse: ${(err as Error).message}` };
      }
      const defaultBranch = await gitDefaultBranch(cwd).catch(() => undefined);
      if (defaultBranch && defaultBranch.length > 0) {
        runBaseBranch = defaultBranch;
      }
    }
    try {
      await mkdir(config.worktreesDir, { recursive: true });
      await gitWorktreeAdd(cwd, wtPath, branchName, baseRev);
    } catch (err) {
      await lock.release().catch(() => undefined);
      return { status: "failed", runId, reason: `worktree create: ${(err as Error).message}` };
    }
    runCwd = wtPath;
  }

  const registry = (args.buildRegistry ?? defaultRegistry)();
  try {
    // Suppress the runner's mark-done post-step only when the caller has
    // asked for it AND there's a branch to merge. For in-place briefs
    // there is no merge step downstream that needs to gate mark-done, so
    // we let the runner do the move as it always has.
    const effectiveSkipMarkDone = args.skipMarkDone === true && !briefMode_inPlace;
    const result = await runFactory(loaded, {
      registry,
      brief,
      runCwd,
      runBaseBranch,
      ...(store ? { store } : {}),
      runId,
      ...(briefMode_inPlace ? {} : { branchName }),
      ...(abortSignal ? { abortSignal } : {}),
      ...(effectiveSkipMarkDone ? { skipMarkDone: true } : {}),
      onEvent: args.onEvent ?? (() => undefined),
    });
    // Apply the opt-in worktree cleanup policy (ADR 0056), before
    // the lock is released. The outcome goes to the run's event log.
    if (cleanupPolicy) {
      const outcome = await cleanupRunWorktree({
        callerRepoCwd: cwd,
        worktreePath: runCwd,
        worktreesDir: config.worktreesDir,
        branchName,
        status: result.status,
        reason: result.reason,
        policy: cleanupPolicy,
      });
      if (outcome) await recordWorktreeOutcome(store, runId, outcome);
    }
    if (result.status === "failed") {
      try {
        await appendFailedRun({
          worktreeDir: runCwd,
          status: "failed",
          endedAt: new Date().toISOString(),
          reason: result.reason,
        });
      } catch {
        // journal errors are non-fatal
      }
    }
    return {
      status: result.status === "succeeded" ? "succeeded" : "failed",
      runId,
      ...(result.reason ? { reason: result.reason } : {}),
      worktreePath: runCwd,
    };
  } finally {
    // Ordering invariant: `runFactory` awaits `store.finalizeRun` before
    // returning (per `runner/run.ts`'s comment at the finalize call). By
    // releasing the lock here in `finally`, we guarantee that the
    // terminal `runs.db` row write resolves BEFORE the lockfile is
    // unlinked. The autorun orphan probe relies on this ordering — see
    // `worktree-management` "Runner finalizes runs.db status before
    // releasing the per-change lockfile".
    try {
      await lock.release();
    } catch {
      // best effort
    }
  }
}
