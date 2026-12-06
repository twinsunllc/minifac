// ADR 0056: opt-in removal of a run's worktree when the run succeeds. The
// default keeps every worktree; the branch is kept either way.

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { ExecutorRegistry } from "./executor/registry.js";
import type { NodeEvent, NodeExecutor, ResolvedNode } from "./executor/types.js";
import { SqliteRunStore } from "./storage/sqlite.js";

class BufferStream extends Writable {
  chunks: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: Writable callback shape uses any internally
  _write(chunk: any, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    cb();
  }
  text(): string {
    return this.chunks.join("");
  }
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return res.stdout;
}

const FACTORY = `name: sdd
brief: required
nodes:
  a:
    executor: test
    terminal: true
edges: []
`;

type Script = (ctx: { cwd: string }) => Promise<NodeEvent[]> | NodeEvent[];

function registry(script: Script): () => ExecutorRegistry {
  return () => {
    const reg = new ExecutorRegistry();
    const exec: NodeExecutor = {
      type: "test",
      supportsMcp: false,
      async *run(_node: ResolvedNode, ctx: { cwd: string }): AsyncIterable<NodeEvent> {
        for (const e of await script(ctx)) yield e;
      },
    };
    reg.register(exec);
    return reg;
  };
}

const succeed: Script = () => [{ kind: "status", status: "succeeded" }];

describe("run worktree cleanup (ADR 0056)", () => {
  const ENV_KEYS = ["MINIFAC_HOME", "MINIFAC_KEEP_WORKTREE", "MINIFAC_WORKTREE_CLEANUP"] as const;
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let repo: string;

  beforeEach(async () => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    home = await mkdtemp(path.join(tmpdir(), "minifac-home-"));
    process.env.MINIFAC_HOME = home;

    repo = await mkdtemp(path.join(tmpdir(), "minifac-cleanup-repo-"));
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    git(repo, ["config", "core.hooksPath", "/dev/null"]);
    await mkdir(path.join(repo, "examples"), { recursive: true });
    await mkdir(path.join(repo, "inputs"), { recursive: true });
    await writeFile(path.join(repo, "examples", "sdd.yaml"), FACTORY);
    await writeFile(
      path.join(repo, "inputs", "chg.md"),
      "---\nchange: chg\nfactory: sdd\nbase_branch: main\n---\n",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function run(
    args: string[],
    script: Script,
  ): Promise<{ code: number; out: string; err: string }> {
    const out = new BufferStream();
    const err = new BufferStream();
    const code = await runCli(args, {
      stdout: out,
      stderr: err,
      runCwd: repo,
      buildRegistry: registry(script),
    });
    return { code, out: out.text(), err: err.text() };
  }

  async function worktreeDirs(): Promise<string[]> {
    try {
      return (await readdir(path.join(home, "worktrees"))).filter((e) => e.startsWith("run-"));
    } catch {
      return [];
    }
  }

  function runBranches(): string[] {
    return git(repo, ["branch", "--list", "run/chg-*"])
      .split("\n")
      .map((l) => l.replace(/^[*+\s]+/, "").trim())
      .filter((l) => l.length > 0);
  }

  async function onlyRun(): Promise<{ id: string; worktreePath: string | null }> {
    const store = SqliteRunStore.open(path.join(home, "runs.db"));
    try {
      const rows = await store.listRuns({ limit: 10 });
      expect(rows.length).toBe(1);
      const row = rows[0] as { id: string; worktreePath: string | null };
      return { id: row.id, worktreePath: row.worktreePath };
    } finally {
      await store.close();
    }
  }

  async function showErr(id: string): Promise<string> {
    const err = new BufferStream();
    const code = await runCli(["runs", "show", id], {
      stdout: new BufferStream(),
      stderr: err,
      runCwd: repo,
    });
    expect(code).toBe(0);
    return err.text();
  }

  const factoryYaml = (body: string) => writeFile(path.join(repo, "factory.yaml"), body);

  it("by default keeps a succeeded run's worktree and says nothing about it", async () => {
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).not.toMatch(/worktree (removed|kept)/);
    expect((await worktreeDirs()).length).toBe(1);
    const { id } = await onlyRun();
    expect(await showErr(id)).not.toMatch(/\[runner\]/);
  });

  it("--cleanup-worktree removes a succeeded run's worktree and keeps its branch and run record", async () => {
    const r = await run(["run", "chg", "--cleanup-worktree"], async ({ cwd }) => {
      // The run commits work on its branch, as a real implement node would.
      await writeFile(path.join(cwd, "work.txt"), "done\n");
      git(cwd, ["add", "work.txt"]);
      git(cwd, ["commit", "-q", "-m", "work"]);
      return [{ kind: "status", status: "succeeded" }];
    });
    expect(r.code).toBe(0);
    expect(r.err).toMatch(
      /\[run\] worktree removed: .*run-chg-[0-9a-f]{6}; branch run\/chg-[0-9a-f]{6} kept/,
    );
    expect(await worktreeDirs()).toEqual([]);
    expect(git(repo, ["worktree", "list"])).not.toContain("run-chg-");
    const branches = runBranches();
    expect(branches.length).toBe(1);
    expect(git(repo, ["show", `${branches[0]}:work.txt`])).toBe("done\n");
    const row = await onlyRun();
    expect(row.worktreePath).toMatch(/run-chg-[0-9a-f]{6}$/);
  });

  it("factory.yaml `worktrees: { cleanup: on_success }` removes a succeeded run's worktree", async () => {
    await factoryYaml("worktrees:\n  cleanup: on_success\n");
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/\[run\] worktree removed: /);
    expect(await worktreeDirs()).toEqual([]);
    expect(runBranches().length).toBe(1);
  });

  it("factory.yaml `cleanup: never` keeps it and says so", async () => {
    await factoryYaml("worktrees: { cleanup: never }\n");
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/\[run\] worktree kept: .*cleanup is `never` \(.*factory\.yaml\)/);
    expect((await worktreeDirs()).length).toBe(1);
  });

  it("an invalid factory.yaml setting refuses the run before a worktree is cut", async () => {
    await factoryYaml("worktrees: { cleanup: always }\n");
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/`worktrees.cleanup: always` is not one of: never, on_success/);
    expect(await worktreeDirs()).toEqual([]);
  });

  it("MINIFAC_WORKTREE_CLEANUP=on_success removes a succeeded run's worktree", async () => {
    process.env.MINIFAC_WORKTREE_CLEANUP = "on_success";
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(0);
    expect(await worktreeDirs()).toEqual([]);
  });

  it("MINIFAC_WORKTREE_CLEANUP=never beats factory.yaml", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    process.env.MINIFAC_WORKTREE_CLEANUP = "never";
    const r = await run(["run", "chg"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/cleanup is `never` \(MINIFAC_WORKTREE_CLEANUP\)/);
    expect((await worktreeDirs()).length).toBe(1);
  });

  it("with cleanup on, keeps the worktree and branch of a failed run", async () => {
    const r = await run(["run", "chg", "--cleanup-worktree"], () => [
      { kind: "status", status: "failed" },
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/\[run\] worktree kept: .*: the run failed \(node_failed\)/);
    expect((await worktreeDirs()).length).toBe(1);
    expect(runBranches().length).toBe(1);
    const { id } = await onlyRun();
    expect(await showErr(id)).toMatch(/\[runner\] worktree kept: .*the run failed \(node_failed\)/);
  });

  it("with cleanup on, keeps the worktree of a run whose node escalated", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    const r = await run(["run", "chg"], () => [
      {
        kind: "status",
        status: "failed",
        meta: { reason: "sentinel_failed", sentinel: "escalate: needs a human" },
      },
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/\[run\] worktree kept: .*the run failed/);
    expect((await worktreeDirs()).length).toBe(1);
  });

  it("--keep-worktree beats --cleanup-worktree and factory.yaml", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    const r = await run(["run", "chg", "--cleanup-worktree", "--keep-worktree"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/\[run\] worktree kept: .*: --keep-worktree/);
    expect((await worktreeDirs()).length).toBe(1);
  });

  it("MINIFAC_KEEP_WORKTREE=1 beats --cleanup-worktree", async () => {
    process.env.MINIFAC_KEEP_WORKTREE = "1";
    const r = await run(["run", "chg", "--cleanup-worktree"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/\[run\] worktree kept: .*: MINIFAC_KEEP_WORKTREE is set/);
    expect((await worktreeDirs()).length).toBe(1);
  });

  it("keeps a succeeded run's worktree that has uncommitted changes, saying why", async () => {
    const r = await run(["run", "chg", "--cleanup-worktree"], async ({ cwd }) => {
      await writeFile(path.join(cwd, "scratch.txt"), "not committed\n");
      return [{ kind: "status", status: "succeeded" }];
    });
    expect(r.code).toBe(0);
    expect(r.err).toMatch(
      /\[run\] worktree kept: .*`git worktree remove` refused: .*modified or untracked files/,
    );
    const dirs = await worktreeDirs();
    expect(dirs.length).toBe(1);
    // The uncommitted file survives: nothing was force-removed.
    expect(
      (await readdir(path.join(home, "worktrees", dirs[0] as string))).includes("scratch.txt"),
    ).toBe(true);
  });

  it.each(["--keep-worktree", "--cleanup-worktree"])(
    "refuses %s on an in-place run",
    async (flag) => {
      const r = await run(["run", "chg", "--in-place", flag], succeed);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`${flag} is not meaningful with an in-place run`);
    },
  );

  it("an in-place run's cwd is never removed, even with factory.yaml cleanup on", async () => {
    await factoryYaml("worktrees: { cleanup: on_success }\n");
    const r = await run(["run", "chg", "--in-place"], succeed);
    expect(r.code).toBe(0);
    expect(r.err).not.toMatch(/worktree (removed|kept)/);
    expect((await readdir(repo)).includes("examples")).toBe(true);
  });

  it("`runs show` works for a run whose worktree was removed and prints the removal", async () => {
    const r = await run(["run", "chg", "--cleanup-worktree"], succeed);
    expect(r.code).toBe(0);
    const { id } = await onlyRun();
    const err = await showErr(id.slice(0, 8));
    expect(err).toMatch(/\[runner\] worktree removed: .*run-chg-[0-9a-f]{6}; branch run\/chg-/);
    expect(err).toMatch(/\[run\] succeeded/);

    // --outputs reads only MINIFAC_HOME/outputs, never the removed tree.
    const outputsOut = new BufferStream();
    const outputsCode = await runCli(["runs", "show", id, "--outputs"], {
      stdout: outputsOut,
      stderr: new BufferStream(),
      runCwd: repo,
    });
    expect(outputsCode).toBe(0);
    expect(outputsOut.text()).toContain(`Outputs for run ${id}`);
  });

  it("a resume of a removed worktree names the command that restores it", async () => {
    await run(["run", "chg", "--cleanup-worktree"], succeed);
    const { id, worktreePath } = await onlyRun();
    const r = await run(["run", "--resume", id, "--at", "a"], succeed);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`git worktree add ${worktreePath} run/chg-`);
  });
});
