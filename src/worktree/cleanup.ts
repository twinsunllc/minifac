/**
 * Opt-in removal of a run's worktree when the run succeeds.
 *
 * See `docs/decisions/0056-Worktree-Cleanup-On-Success.md`. The cleanup
 * policy is `never` (the default: every worktree is kept, as before) or
 * `on_success`. Resolution, highest first:
 *
 *   1. `--keep-worktree` or `MINIFAC_KEEP_WORKTREE` — keep, whatever else says;
 *   2. `--cleanup-worktree` (on_success) or `MINIFAC_WORKTREE_CLEANUP`;
 *   3. `worktrees: { cleanup: ... }` in the project's `factory.yaml` or
 *      `.minifac/config.yaml`;
 *   4. `never`.
 *
 * Under `on_success`, only a run whose terminal status is `succeeded` loses
 * its worktree. A `failed` run (which includes a node that escalated, a budget
 * exhaustion and a user quit) and a `parked` run keep theirs, because
 * `minifac run --resume` continues a run in its recorded worktree. The branch
 * is never deleted.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import type { RunStore } from "../storage/run-store.js";
import { WorktreeConfigError } from "./config.js";
import { runGit } from "./git.js";

/** The env var that keeps every run's worktree, like `--keep-worktree`. */
export const KEEP_WORKTREE_ENV = "MINIFAC_KEEP_WORKTREE";
/** The env var that sets the cleanup policy for a run, over the project's. */
export const WORKTREE_CLEANUP_ENV = "MINIFAC_WORKTREE_CLEANUP";

export const WORKTREE_CLEANUP_POLICIES = ["never", "on_success"] as const;
export type WorktreeCleanupPolicy = (typeof WORKTREE_CLEANUP_POLICIES)[number];

/** The resolved policy and what set it. `source` is `undefined` for the default. */
export interface ResolvedCleanupPolicy {
  policy: WorktreeCleanupPolicy | "keep";
  source?: string;
}

export type WorktreeCleanupOutcome =
  | { action: "removed"; worktreePath: string; branchName: string | null }
  | { action: "kept"; worktreePath: string; reason: string };

function isPolicy(v: unknown): v is WorktreeCleanupPolicy {
  return (WORKTREE_CLEANUP_POLICIES as readonly unknown[]).includes(v);
}

/** True when `MINIFAC_KEEP_WORKTREE` is set to anything but empty, `0`, `false` or `no`. */
export function keepWorktreeFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[KEEP_WORKTREE_ENV];
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return !(v === "" || v === "0" || v === "false" || v === "no");
}

async function readMapping(file: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new WorktreeConfigError(`Could not read ${file}: ${(err as Error).message}`, file);
  }
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) {
    throw new WorktreeConfigError(`YAML parse error: ${doc.errors[0]?.message}`, file);
  }
  const data = doc.toJS() as unknown;
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  return data as Record<string, unknown>;
}

function parseWorktreesBlock(value: unknown, file: string): WorktreeCleanupPolicy | undefined {
  const allowed = WORKTREE_CLEANUP_POLICIES.join(", ");
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WorktreeConfigError(
      "`worktrees:` must be a mapping, such as `worktrees: { cleanup: on_success }`",
      file,
    );
  }
  const { cleanup, ...rest } = value as Record<string, unknown>;
  const extra = Object.keys(rest);
  if (extra.length > 0) {
    throw new WorktreeConfigError(
      `\`worktrees:\` has unknown key(s): ${extra.join(", ")}; the only key is \`cleanup\``,
      file,
    );
  }
  if (cleanup === undefined) return undefined;
  if (!isPolicy(cleanup)) {
    throw new WorktreeConfigError(
      `\`worktrees.cleanup: ${String(cleanup)}\` is not one of: ${allowed}`,
      file,
    );
  }
  return cleanup;
}

/**
 * The project's `worktrees.cleanup`, read from `<root>/factory.yaml` or
 * `<root>/.minifac/config.yaml` (the two places a `library:` may be declared).
 * Setting it in both is an error, as it is for `library:`.
 */
export async function readProjectCleanupPolicy(
  projectRoot: string,
): Promise<{ policy: WorktreeCleanupPolicy; file: string } | undefined> {
  const found: Array<{ policy: WorktreeCleanupPolicy; file: string }> = [];
  for (const file of [
    path.join(projectRoot, ".minifac", "config.yaml"),
    path.join(projectRoot, "factory.yaml"),
  ]) {
    const data = await readMapping(file);
    if (data === undefined || data.worktrees === undefined) continue;
    const policy = parseWorktreesBlock(data.worktrees, file);
    if (policy !== undefined) found.push({ policy, file });
  }
  if (found.length > 1) {
    throw new WorktreeConfigError(
      `\`worktrees.cleanup\` is set in both ${found[0]?.file} and ${found[1]?.file}; set it in one place`,
      found[1]?.file ?? projectRoot,
    );
  }
  return found[0];
}

export interface ResolveCleanupPolicyInput {
  /** `--keep-worktree`. */
  keep?: boolean;
  /** `--cleanup-worktree`. */
  cleanup?: boolean;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The project root holding `factory.yaml` / `.minifac/config.yaml`. */
  projectRoot: string;
}

/**
 * Resolve the policy for one run. Throws `WorktreeConfigError` for an invalid
 * `MINIFAC_WORKTREE_CLEANUP` or project setting, so a typo is a usage error
 * before the run starts rather than a silent `never`.
 */
export async function resolveCleanupPolicy(
  input: ResolveCleanupPolicyInput,
): Promise<ResolvedCleanupPolicy> {
  const env = input.env ?? process.env;
  // Read the project setting first so an invalid one is reported even when a
  // flag would override it.
  const project = await readProjectCleanupPolicy(input.projectRoot);
  if (input.keep === true) return { policy: "keep", source: "--keep-worktree" };
  if (keepWorktreeFromEnv(env)) return { policy: "keep", source: `${KEEP_WORKTREE_ENV} is set` };
  if (input.cleanup === true) return { policy: "on_success", source: "--cleanup-worktree" };
  const raw = env[WORKTREE_CLEANUP_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    const v = raw.trim();
    if (!isPolicy(v)) {
      throw new WorktreeConfigError(
        `${WORKTREE_CLEANUP_ENV}=${raw} is not one of: ${WORKTREE_CLEANUP_POLICIES.join(", ")}`,
        WORKTREE_CLEANUP_ENV,
      );
    }
    return { policy: v, source: WORKTREE_CLEANUP_ENV };
  }
  if (project) return { policy: project.policy, source: project.file };
  return { policy: "never" };
}

export interface CleanupRunWorktreeInput {
  /** A checkout of the repository the worktree belongs to (the caller's cwd). */
  callerRepoCwd: string;
  /** The run's worktree. */
  worktreePath: string;
  /** `WorktreeConfig.worktreesDir`. A path outside it is never removed. */
  worktreesDir: string;
  branchName?: string | null;
  /** The run's terminal status. Only `succeeded` removes. */
  status: "succeeded" | "failed" | "parked";
  /** The run's terminal reason, quoted in the kept message. */
  reason?: string;
  policy: ResolvedCleanupPolicy;
}

function isInside(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Apply the policy to a finished run's worktree. Returns `undefined` when the
 * policy is the unconfigured default `never`: nothing is done, printed or
 * recorded, exactly as before this existed.
 */
export async function cleanupRunWorktree(
  input: CleanupRunWorktreeInput,
): Promise<WorktreeCleanupOutcome | undefined> {
  const { worktreePath, policy } = input;
  if (policy.policy === "never" && policy.source === undefined) return undefined;
  const kept = (reason: string): WorktreeCleanupOutcome => ({
    action: "kept",
    worktreePath,
    reason,
  });

  if (policy.policy === "keep") return kept(policy.source ?? "--keep-worktree");
  if (policy.policy === "never") return kept(`cleanup is \`never\` (${policy.source})`);
  if (input.status !== "succeeded") {
    const why = input.reason ? `${input.status} (${input.reason})` : input.status;
    return kept(`the run ${why}; kept for inspection and \`minifac run --resume\``);
  }
  if (!isInside(input.worktreesDir, worktreePath)) {
    return kept(`not under the worktrees directory ${input.worktreesDir}`);
  }

  // No `--force`: git refuses a worktree with modified or untracked files,
  // and that refusal is the point — uncommitted work is never discarded.
  const res = await runGit(input.callerRepoCwd, ["worktree", "remove", worktreePath]);
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim().replace(/^fatal:\s*/, "") || `exit ${res.exitCode}`;
    return kept(`\`git worktree remove\` refused: ${detail}`);
  }
  await runGit(input.callerRepoCwd, ["worktree", "prune"]);
  return { action: "removed", worktreePath, branchName: input.branchName ?? null };
}

/** One line naming what happened, for stderr and the run's event log. */
export function formatWorktreeOutcome(outcome: WorktreeCleanupOutcome): string {
  if (outcome.action === "removed") {
    const branch = outcome.branchName ? `; branch ${outcome.branchName} kept` : "";
    return `worktree removed: ${outcome.worktreePath}${branch}`;
  }
  return `worktree kept: ${outcome.worktreePath}: ${outcome.reason}`;
}

/**
 * Append the outcome to the run's event log as a `runner-action` event with
 * no node, so `minifac runs show <id>` prints it. Best effort: a store error
 * must not turn a finished run into a failure.
 */
export async function recordWorktreeOutcome(
  store: RunStore | undefined,
  runId: string,
  outcome: WorktreeCleanupOutcome,
): Promise<void> {
  if (!store) return;
  try {
    const row = await store.getRun(runId);
    const emittedAt = row ? Math.max(0, Date.now() - row.startedAt) : 0;
    await store.appendEvent(runId, {
      nodeId: null,
      iteration: 0,
      kind: "runner-action",
      payload: { kind: "runner-action", line: formatWorktreeOutcome(outcome) },
      emittedAt,
    });
  } catch {
    // best effort
  }
}
