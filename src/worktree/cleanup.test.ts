import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SqliteRunStore } from "../storage/sqlite.js";
import {
  type ResolvedCleanupPolicy,
  cleanupRunWorktree,
  formatWorktreeOutcome,
  keepWorktreeFromEnv,
  recordWorktreeOutcome,
  resolveCleanupPolicy,
} from "./cleanup.js";

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

const ON_SUCCESS: ResolvedCleanupPolicy = { policy: "on_success", source: "--cleanup-worktree" };

describe("cleanupRunWorktree", () => {
  let repo: string;
  let worktreesDir: string;
  let wt: string;
  const branch = "run/chg-abc123";

  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmpdir(), "minifac-cleanup-"));
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.com"]);
    git(repo, ["config", "user.name", "T"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    await writeFile(path.join(repo, "README.md"), "hi\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);
    worktreesDir = await mkdtemp(path.join(tmpdir(), "minifac-cleanup-wts-"));
    wt = path.join(worktreesDir, "run-chg-abc123");
    git(repo, ["worktree", "add", "-q", "-b", branch, wt, "HEAD"]);
  });

  const base = () => ({
    callerRepoCwd: repo,
    worktreePath: wt,
    worktreesDir,
    branchName: branch,
  });

  it("does nothing at all under the unconfigured default", async () => {
    const outcome = await cleanupRunWorktree({
      ...base(),
      status: "succeeded",
      policy: { policy: "never" },
    });
    expect(outcome).toBeUndefined();
    expect(await exists(wt)).toBe(true);
  });

  it("keeps under an explicit never, naming what set it", async () => {
    const outcome = await cleanupRunWorktree({
      ...base(),
      status: "succeeded",
      policy: { policy: "never", source: "MINIFAC_WORKTREE_CLEANUP" },
    });
    expect(outcome).toMatchObject({
      action: "kept",
      reason: "cleanup is `never` (MINIFAC_WORKTREE_CLEANUP)",
    });
    expect(await exists(wt)).toBe(true);
  });

  it("on_success removes a succeeded run's clean worktree and keeps the branch", async () => {
    const outcome = await cleanupRunWorktree({
      ...base(),
      status: "succeeded",
      policy: ON_SUCCESS,
    });
    expect(outcome).toEqual({ action: "removed", worktreePath: wt, branchName: branch });
    expect(await exists(wt)).toBe(false);
    expect(git(repo, ["worktree", "list"])).not.toContain(wt);
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);
  });

  it.each([
    ["failed", "node_failed"],
    ["failed", "user_quit"],
    ["failed", "budget_exhausted"],
    ["parked", "parked"],
  ] as const)("on_success keeps the worktree of a %s run (%s)", async (status, reason) => {
    const outcome = await cleanupRunWorktree({ ...base(), status, reason, policy: ON_SUCCESS });
    expect(outcome?.action).toBe("kept");
    expect(formatWorktreeOutcome(outcome as never)).toContain(`the run ${status} (${reason})`);
    expect(await exists(wt)).toBe(true);
  });

  it("keep wins", async () => {
    const outcome = await cleanupRunWorktree({
      ...base(),
      status: "succeeded",
      policy: { policy: "keep", source: "--keep-worktree" },
    });
    expect(outcome).toMatchObject({ action: "kept", reason: "--keep-worktree" });
    expect(await exists(wt)).toBe(true);
  });

  it("never removes a path outside the worktrees directory", async () => {
    const outcome = await cleanupRunWorktree({
      ...base(),
      worktreesDir: path.join(worktreesDir, "elsewhere"),
      status: "succeeded",
      policy: ON_SUCCESS,
    });
    expect(outcome?.action).toBe("kept");
    expect(await exists(wt)).toBe(true);
  });

  it("keeps a dirty worktree with git's refusal as the reason", async () => {
    await writeFile(path.join(wt, "README.md"), "changed\n");
    const outcome = await cleanupRunWorktree({
      ...base(),
      status: "succeeded",
      policy: ON_SUCCESS,
    });
    expect(outcome?.action).toBe("kept");
    expect(formatWorktreeOutcome(outcome as never)).toMatch(
      /`git worktree remove` refused: .*modified or untracked files/,
    );
    expect(await exists(path.join(wt, "README.md"))).toBe(true);
  });

  it("records the outcome as a node-less runner-action event", async () => {
    const store = SqliteRunStore.open(path.join(worktreesDir, "runs.db"));
    try {
      await store.createRun({
        id: "r1",
        factoryPath: "f.yaml",
        factoryName: "f",
        startedAt: Date.now() - 1000,
      });
      const outcome = await cleanupRunWorktree({
        ...base(),
        status: "succeeded",
        policy: ON_SUCCESS,
      });
      await recordWorktreeOutcome(store, "r1", outcome as never);
      const events = await store.getRunEvents("r1");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        nodeId: null,
        kind: "runner-action",
        payload: { line: `worktree removed: ${wt}; branch ${branch} kept` },
      });
    } finally {
      await store.close();
    }
  });
});

describe("resolveCleanupPolicy", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "minifac-cleanup-policy-"));
  });
  const factoryYaml = (body: string) => writeFile(path.join(root, "factory.yaml"), body);

  it("defaults to never with no source", async () => {
    expect(await resolveCleanupPolicy({ projectRoot: root, env: {} })).toEqual({
      policy: "never",
    });
  });

  it("reads worktrees.cleanup from factory.yaml", async () => {
    await factoryYaml("library: { repo: a/b, ref: v1.0.0 }\nworktrees:\n  cleanup: on_success\n");
    expect(await resolveCleanupPolicy({ projectRoot: root, env: {} })).toEqual({
      policy: "on_success",
      source: path.join(root, "factory.yaml"),
    });
  });

  it("reads worktrees.cleanup from .minifac/config.yaml", async () => {
    await mkdir(path.join(root, ".minifac"));
    await writeFile(
      path.join(root, ".minifac", "config.yaml"),
      "worktrees: { cleanup: on_success }\n",
    );
    expect((await resolveCleanupPolicy({ projectRoot: root, env: {} })).policy).toBe("on_success");
  });

  it("refuses the setting in both files", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    await mkdir(path.join(root, ".minifac"));
    await writeFile(path.join(root, ".minifac", "config.yaml"), "worktrees: { cleanup: never }\n");
    await expect(resolveCleanupPolicy({ projectRoot: root, env: {} })).rejects.toThrow(
      /set in both/,
    );
  });

  it.each([
    [
      "worktrees: { cleanup: always }\n",
      /`worktrees.cleanup: always` is not one of: never, on_success/,
    ],
    ["worktrees: { cleanup: on_success, keep: true }\n", /unknown key\(s\): keep/],
    ["worktrees: on_success\n", /`worktrees:` must be a mapping/],
  ])("refuses an invalid factory.yaml setting: %s", async (body, message) => {
    await factoryYaml(body);
    await expect(resolveCleanupPolicy({ projectRoot: root, env: {} })).rejects.toThrow(message);
  });

  it("the run env beats factory.yaml", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    expect(
      await resolveCleanupPolicy({
        projectRoot: root,
        env: { MINIFAC_WORKTREE_CLEANUP: "never" },
      }),
    ).toEqual({ policy: "never", source: "MINIFAC_WORKTREE_CLEANUP" });
  });

  it("refuses an invalid MINIFAC_WORKTREE_CLEANUP", async () => {
    await expect(
      resolveCleanupPolicy({ projectRoot: root, env: { MINIFAC_WORKTREE_CLEANUP: "yes" } }),
    ).rejects.toThrow(/MINIFAC_WORKTREE_CLEANUP=yes is not one of/);
  });

  it("the run flag beats the run env", async () => {
    expect(
      (
        await resolveCleanupPolicy({
          projectRoot: root,
          cleanup: true,
          env: { MINIFAC_WORKTREE_CLEANUP: "never" },
        })
      ).policy,
    ).toBe("on_success");
  });

  it("keep beats everything", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    expect(
      await resolveCleanupPolicy({
        projectRoot: root,
        cleanup: true,
        keep: true,
        env: { MINIFAC_WORKTREE_CLEANUP: "on_success" },
      }),
    ).toEqual({ policy: "keep", source: "--keep-worktree" });
    expect(
      await resolveCleanupPolicy({
        projectRoot: root,
        cleanup: true,
        env: { MINIFAC_KEEP_WORKTREE: "1" },
      }),
    ).toEqual({ policy: "keep", source: "MINIFAC_KEEP_WORKTREE is set" });
  });
});

describe("keepWorktreeFromEnv", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["0", false],
    ["false", false],
    ["No", false],
    ["1", true],
    ["true", true],
    ["yes", true],
  ])("MINIFAC_KEEP_WORKTREE=%s → %s", (value, expected) => {
    const env = value === undefined ? {} : { MINIFAC_KEEP_WORKTREE: value };
    expect(keepWorktreeFromEnv(env)).toBe(expected);
  });
});
