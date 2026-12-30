import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Factory } from "../factory/schema.js";
import {
  CommandExecutor,
  type CommandRecord,
  killAllCommandGroups,
  validateCommandWith,
} from "./command.js";
import type { NodeEvent, RunContext } from "./types.js";

const FACTORY: Factory = { name: "t", brief: "none", nodes: {}, edges: [] };

let dir: string;
let outputsDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "minifac-command-"));
  outputsDir = path.join(dir, "out");
  await mkdir(outputsDir, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Outcome {
  events: NodeEvent[];
  status: "succeeded" | "failed" | undefined;
  meta: Record<string, unknown>;
  result: { commands: CommandRecord[]; [k: string]: unknown };
}

async function runNode(
  withValue: Record<string, unknown>,
  opts: { executor?: CommandExecutor; ctx?: Partial<RunContext> } = {},
): Promise<Outcome> {
  const executor = opts.executor ?? new CommandExecutor({ killGraceMs: 200 });
  const ctx: RunContext = {
    factory: FACTORY,
    priorResults: [],
    nodeId: "n",
    iteration: 1,
    cwd: dir,
    outputsDir,
    ...opts.ctx,
  };
  const events: NodeEvent[] = [];
  for await (const e of executor.run({ id: "n", executor: "command", with: withValue }, ctx)) {
    events.push(e);
  }
  const last = [...events].reverse().find((e) => e.kind === "status" && e.status !== "started");
  const status = last?.kind === "status" ? (last.status as "succeeded" | "failed") : undefined;
  const meta = (last?.kind === "status" ? last.meta : {}) as Record<string, unknown>;
  let result = { commands: [] as CommandRecord[] };
  try {
    result = JSON.parse(await readFile(path.join(outputsDir, "result.json"), "utf8"));
  } catch {
    // no result.json (invalid_with)
  }
  return { events, status, meta, result };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitFor(pred: () => boolean, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

describe("CommandExecutor", () => {
  it("declares no MCP, nudge or resume support", () => {
    const ex = new CommandExecutor();
    expect(ex.type).toBe("command");
    expect([ex.supportsMcp, ex.supportsNudge, ex.supportsResume]).toEqual([false, false, false]);
  });

  it("refuses a launchPrefix whose first element is not an absolute path (SCARIFW-3648)", () => {
    expect(() => new CommandExecutor({ launchPrefix: ["unshare", "--"] })).toThrow(
      'CommandExecutor: launchPrefix[0] must be an absolute path, got "unshare"',
    );
    expect(() => new CommandExecutor({ launchPrefix: ["./bin/unshare", "--"] })).toThrow(
      /absolute path/,
    );
    expect(() => new CommandExecutor({ launchPrefix: ["/usr/bin/unshare", "--"] })).not.toThrow();
    expect(() => new CommandExecutor({ launchPrefix: [] })).not.toThrow();
    expect(() => new CommandExecutor({})).not.toThrow();
  });

  it("all green: succeeds with one result entry per command", async () => {
    const out = await runNode({
      commands: [
        { id: "a", run: "echo hello; echo oops >&2" },
        { id: "b", run: "exit 0" },
      ],
    });
    expect(out.status).toBe("succeeded");
    expect(out.result.commands.map((c) => c.id)).toEqual(["a", "b"]);
    const a = out.result.commands[0];
    expect(a).toMatchObject({
      id: "a",
      exit_code: 0,
      host_missing: false,
      timed_out: false,
      met: true,
      stdout_tail: "hello\n",
      stderr_tail: "oops\n",
    });
    expect(typeof a?.duration_ms).toBe("number");
    expect(out.events).toContainEqual({ kind: "stdout", line: "hello" });
    expect(out.events).toContainEqual({ kind: "stderr", line: "oops" });
  });

  it("stops at the first red command by default", async () => {
    const out = await runNode({
      commands: [
        { id: "one", run: "true" },
        { id: "two", run: "exit 1" },
        { id: "three", run: "echo ran > three.txt" },
      ],
    });
    expect(out.status).toBe("failed");
    expect(out.result.commands.map((c) => c.id)).toEqual(["one", "two"]);
    expect(out.meta.sentinel).toBe("two: exit 1, expected [0]");
    await expect(readFile(path.join(dir, "three.txt"), "utf8")).rejects.toThrow();
  });

  it("continue_on_red runs every command and still fails", async () => {
    const out = await runNode({
      continue_on_red: true,
      commands: [
        { id: "one", run: "true" },
        { id: "two", run: "exit 1" },
        { id: "three", run: "exit 0" },
      ],
    });
    expect(out.status).toBe("failed");
    expect(out.result.commands.map((c) => [c.id, c.met])).toEqual([
      ["one", true],
      ["two", false],
      ["three", true],
    ]);
  });

  it("an expect.exit list makes any listed code green", async () => {
    const out = await runNode({
      commands: [
        { id: "one", run: "true" },
        { id: "two", run: "exit 1", expect: { exit: [0, 1] } },
        { id: "three", run: "exit 3", expect: { exit: 3 } },
      ],
    });
    expect(out.status).toBe("succeeded");
    expect(out.result.commands.map((c) => c.exit_code)).toEqual([0, 1, 3]);
  });

  it("bounds stdout and stderr tails to tailBytes", async () => {
    const out = await runNode({
      commands: [
        {
          id: "big",
          run: "i=0; while [ $i -lt 2000 ]; do echo line-$i; echo err-$i >&2; i=$((i+1)); done",
        },
      ],
    });
    const rec = out.result.commands[0];
    expect(Buffer.byteLength(rec?.stdout_tail ?? "")).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(rec?.stderr_tail ?? "")).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(rec?.stdout_tail ?? "")).toBeGreaterThan(8000);
    expect(rec?.stdout_tail.endsWith("line-1999\n")).toBe(true);
    expect(rec?.stderr_tail.endsWith("err-1999\n")).toBe(true);

    const small = await runNode(
      { commands: [{ id: "s", run: "printf '0123456789'" }] },
      { executor: new CommandExecutor({ tailBytes: 4 }) },
    );
    expect(small.result.commands[0]?.stdout_tail).toBe("6789");
  });

  it("never opens a tail mid-character", async () => {
    // "é" is two bytes; a 3-byte tail of "aéé" must drop the orphaned byte.
    const out = await runNode(
      { commands: [{ id: "u", run: "printf 'a\\303\\251\\303\\251'" }] },
      { executor: new CommandExecutor({ tailBytes: 3 }) },
    );
    expect(out.result.commands[0]?.stdout_tail).toBe("é");
  });

  describe("tool / host_missing", () => {
    it("is red, never spawned, and fails the node", async () => {
      const out = await runNode({
        commands: [
          {
            id: "lint",
            tool: "definitely-not-a-binary-xyz",
            run: "echo spawned > spawned.txt",
          },
        ],
      });
      expect(out.status).toBe("failed");
      expect(out.result.commands[0]).toMatchObject({
        id: "lint",
        host_missing: true,
        exit_code: null,
        met: false,
      });
      expect(out.meta.sentinel).toBe("lint: host_missing definitely-not-a-binary-xyz");
      await expect(readFile(path.join(dir, "spawned.txt"), "utf8")).rejects.toThrow();
    });

    it("is present and red under continue_on_red, not skipped", async () => {
      const out = await runNode({
        continue_on_red: true,
        commands: [
          { id: "a", tool: "definitely-not-a-binary-xyz", run: "true" },
          { id: "b", run: "true" },
        ],
      });
      expect(out.status).toBe("failed");
      expect(out.result.commands.map((c) => [c.id, c.host_missing, c.met])).toEqual([
        ["a", true, false],
        ["b", false, true],
      ]);
    });

    it("resolves a tool on PATH and a relative executable path", async () => {
      await mkdir(path.join(dir, "bin"));
      await writeFile(path.join(dir, "bin", "mytool"), "#!/bin/sh\necho mytool\n");
      await chmod(path.join(dir, "bin", "mytool"), 0o755);
      await writeFile(path.join(dir, "bin", "noexec"), "#!/bin/sh\n");
      const out = await runNode({
        continue_on_red: true,
        commands: [
          { id: "onpath", tool: "sh", run: "true" },
          { id: "rel", tool: "./bin/mytool", run: "./bin/mytool" },
          { id: "notexec", tool: "./bin/noexec", run: "true" },
        ],
      });
      expect(out.result.commands.map((c) => [c.id, c.host_missing, c.met])).toEqual([
        ["onpath", false, true],
        ["rel", false, true],
        ["notexec", true, false],
      ]);
    });
  });

  describe("process-group kill", () => {
    it("kills a timed-out command and its grandchild", async () => {
      const pidFile = path.join(dir, "pid");
      const started = Date.now();
      const out = await runNode({
        commands: [
          { id: "slow", run: `sleep 60 & echo $! > ${pidFile}; wait`, timeout_seconds: 1 },
        ],
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(out.status).toBe("failed");
      expect(out.result.commands[0]?.timed_out).toBe(true);
      expect(out.meta.sentinel).toBe("slow: timed out after 1s");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(await waitFor(() => !alive(pid))).toBe(true);
    });

    it("sends SIGTERM first, so a command that handles it ends before the grace", async () => {
      const started = Date.now();
      const out = await runNode(
        {
          commands: [
            {
              id: "polite",
              run: "trap 'echo got-term; exit 0' TERM; sleep 60 & wait",
              timeout_seconds: 1,
            },
          ],
        },
        { executor: new CommandExecutor({ killGraceMs: 20_000 }) },
      );
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(out.result.commands[0]?.timed_out).toBe(true);
      expect(out.result.commands[0]?.stdout_tail).toBe("got-term\n");
      // Timed out is red even when the command then exits 0.
      expect(out.status).toBe("failed");
    });

    it("SIGKILLs a group that ignores SIGTERM after the grace", async () => {
      const pidFile = path.join(dir, "pid");
      const out = await runNode({
        commands: [
          {
            id: "stubborn",
            run: `trap '' TERM; sleep 60 & echo $! > ${pidFile}; wait; wait`,
            timeout_seconds: 1,
          },
        ],
      });
      expect(out.result.commands[0]?.timed_out).toBe(true);
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(await waitFor(() => !alive(pid))).toBe(true);
    });

    it("kills a grandchild a command backgrounded before exiting 0", async () => {
      const pidFile = path.join(dir, "pid");
      const out = await runNode({
        commands: [{ id: "bg", run: `sleep 60 & echo $! > ${pidFile}; exit 0` }],
      });
      expect(out.status).toBe("succeeded");
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(await waitFor(() => !alive(pid))).toBe(true);
    });

    it("kills the running command when the consumer stops iterating", async () => {
      const pidFile = path.join(dir, "pid");
      const ex = new CommandExecutor({ killGraceMs: 200 });
      const ctx: RunContext = {
        factory: FACTORY,
        priorResults: [],
        nodeId: "n",
        iteration: 1,
        cwd: dir,
        outputsDir,
      };
      const node = {
        id: "n",
        executor: "command",
        with: { commands: [{ id: "c", run: `sleep 60 & echo $! > ${pidFile}; echo up; wait` }] },
      };
      for await (const e of ex.run(node, ctx)) {
        if (e.kind === "stdout" && e.line === "up") break;
      }
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(await waitFor(() => !alive(pid))).toBe(true);
    });
  });

  describe("abort signal", () => {
    // Abort once the command has printed `up`, from outside the event loop
    // the executor is draining, as a run's cancel would.
    async function runAborting(
      run: string,
      executor = new CommandExecutor({ killGraceMs: 200 }),
      extra: Record<string, unknown>[] = [],
    ) {
      const ac = new AbortController();
      const started = Date.now();
      const ex = executor;
      const ctx: RunContext = {
        factory: FACTORY,
        priorResults: [],
        nodeId: "n",
        iteration: 1,
        cwd: dir,
        outputsDir,
        abortSignal: ac.signal,
      };
      const events: NodeEvent[] = [];
      const node = {
        id: "n",
        executor: "command",
        with: { continue_on_red: true, commands: [{ id: "c", run }, ...extra] },
      };
      for await (const e of ex.run(node, ctx)) {
        events.push(e);
        if (e.kind === "stdout" && e.line === "up") setTimeout(() => ac.abort(), 0);
      }
      const last = events.at(-1);
      const result = JSON.parse(await readFile(path.join(outputsDir, "result.json"), "utf8"));
      return { elapsed: Date.now() - started, last, result };
    }

    it("kills a silent running command and its grandchild, and ends the node promptly", async () => {
      const pidFile = path.join(dir, "pid");
      const out = await runAborting(
        `sleep 30 & echo $! > ${pidFile}; echo up; wait`,
        new CommandExecutor({ killGraceMs: 20_000 }),
      );
      // SIGTERM ends the shell at once; neither the 600 s timeout nor the
      // 20 s grace is waited out.
      expect(out.elapsed).toBeLessThan(3000);
      expect(out.last).toMatchObject({
        kind: "status",
        status: "failed",
        meta: { reason: "command_failed", sentinel: "c: aborted" },
      });
      expect(out.result.commands[0]).toMatchObject({ id: "c", met: false, signal: "SIGTERM" });
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(alive(pid)).toBe(false);
    });

    it("SIGKILLs an aborted group that ignores SIGTERM after the grace", async () => {
      const pidFile = path.join(dir, "pid");
      const out = await runAborting(`trap '' TERM; sleep 30 & echo $! > ${pidFile}; echo up; wait`);
      expect(out.elapsed).toBeLessThan(3000);
      expect(out.result.commands[0]).toMatchObject({ met: false, signal: "SIGKILL" });
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(alive(pid)).toBe(false);
    });

    it("an aborted command is red even when it handles SIGTERM and exits 0", async () => {
      const out = await runAborting("trap 'exit 0' TERM; echo up; sleep 30 & wait");
      expect(out.result.commands[0]).toMatchObject({ exit_code: 0, met: false });
      expect(out.last).toMatchObject({ status: "failed", meta: { sentinel: "c: aborted" } });
      // Its exit code was not its judgment (ADR 0052).
      expect(out.last).toMatchObject({ outcome: "error" });
    });

    it("starts no further command after an abort, even under continue_on_red", async () => {
      const marker = path.join(dir, "second-ran");
      const out = await runAborting("echo up; sleep 30", undefined, [
        { id: "second", run: `touch ${marker}` },
      ]);
      expect(out.result.commands.map((c: CommandRecord) => c.id)).toEqual(["c"]);
      expect(await readFile(marker).catch(() => null)).toBeNull();
    });

    it("spawns nothing when the signal is already aborted", async () => {
      const marker = path.join(dir, "ran");
      const ac = new AbortController();
      ac.abort();
      const out = await runNode(
        { commands: [{ id: "c", run: `touch ${marker}` }] },
        { ctx: { abortSignal: ac.signal } },
      );
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("aborted");
      expect(out.result.commands).toEqual([]);
      expect(await readFile(marker).catch(() => null)).toBeNull();
    });
  });

  describe("killAllCommandGroups", () => {
    it("SIGKILLs every live command group, grandchildren included", async () => {
      const pidFile = path.join(dir, "pid");
      const ex = new CommandExecutor({ killGraceMs: 200 });
      const ctx: RunContext = {
        factory: FACTORY,
        priorResults: [],
        nodeId: "n",
        iteration: 1,
        cwd: dir,
        outputsDir,
      };
      const node = {
        id: "n",
        executor: "command",
        with: { commands: [{ id: "c", run: `sleep 30 & echo $! > ${pidFile}; echo up; wait` }] },
      };
      const started = Date.now();
      const events: NodeEvent[] = [];
      for await (const e of ex.run(node, ctx)) {
        events.push(e);
        if (e.kind === "stdout" && e.line === "up") killAllCommandGroups();
      }
      expect(Date.now() - started).toBeLessThan(3000);
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      expect(await waitFor(() => !alive(pid))).toBe(true);
      expect(events.at(-1)).toMatchObject({
        status: "failed",
        meta: { sentinel: "c: killed by SIGKILL" },
      });
    });
  });

  describe("result_from / result_file", () => {
    it("merges a result_from command's JSON keys beside commands", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [
          {
            id: "gate",
            run: `echo '{"clears_when":"x","resume_on_revise":true}'`,
          },
        ],
      });
      expect(out.status).toBe("succeeded");
      expect(out.result.clears_when).toBe("x");
      expect(out.result.resume_on_revise).toBe(true);
      expect(out.result.commands).toHaveLength(1);
    });

    it("fails, naming the command, when result_from stdout is not JSON", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [{ id: "gate", run: "echo not json" }],
      });
      expect(out.status).toBe("failed");
      expect(String(out.meta.sentinel)).toMatch(/^result_parse: gate: /);
    });

    it("fails when result_from emits a non-object", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [{ id: "gate", run: "echo '[1,2]'" }],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("result_parse: gate: expected a JSON object, got array");
    });

    it("replaces an emitted `commands` key with the per-command list", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [{ id: "gate", run: `echo '{"commands":"mine","k":1}'` }],
      });
      expect(out.result.k).toBe(1);
      expect(Array.isArray(out.result.commands)).toBe(true);
      expect(out.events.some((e) => e.kind === "stderr" && e.line.includes("`commands`"))).toBe(
        true,
      );
    });

    it("merges a result_file under outputs_dir", async () => {
      const out = await runNode({
        result_file: "r.json",
        commands: [{ id: "w", run: `echo '{"verdict":"ok"}' > "$MINIFAC_OUTPUTS_DIR/r.json"` }],
      });
      expect(out.status).toBe("succeeded");
      expect(out.result.verdict).toBe("ok");
    });

    it("refuses a result_file that escapes outputs_dir", async () => {
      await writeFile(path.join(dir, "escape.json"), '{"x":1}');
      const out = await runNode({
        result_file: "../escape.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe(
        "result_parse: ../escape.json: resolves outside run.outputs_dir",
      );
      expect(out.result.x).toBeUndefined();
    });

    it("refuses a result_file symlinked out of outputs_dir", async () => {
      const { symlink } = await import("node:fs/promises");
      await writeFile(path.join(dir, "escape.json"), '{"x":1}');
      await symlink(path.join(dir, "escape.json"), path.join(outputsDir, "link.json"));
      const out = await runNode({
        result_file: "link.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("result_parse: link.json: resolves outside run.outputs_dir");
    });

    it("refuses a result_file that is a FIFO at once, without blocking on it", async () => {
      const made = spawnSync("/usr/bin/mkfifo", [path.join(outputsDir, "fifo.json")]);
      expect(made.status).toBe(0);
      const started = Date.now();
      const out = await runNode({
        result_file: "fifo.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("result_parse: fifo.json: not a regular file");
    });

    it("refuses a result_file that is a hard link to a file outside outputs_dir", async () => {
      const { link } = await import("node:fs/promises");
      const outside = path.join(dir, "outside.json");
      await writeFile(outside, '{"x":1}');
      await link(outside, path.join(outputsDir, "linked.json"));
      const out = await runNode({
        result_file: "linked.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("result_parse: linked.json: has 2 links");
      expect(out.result.x).toBeUndefined();
    });

    it("refuses a result_file larger than the result bound", async () => {
      const { truncate } = await import("node:fs/promises");
      const big = path.join(outputsDir, "big.json");
      await writeFile(big, "{}");
      await truncate(big, 4 * 1024 * 1024 + 1);
      const out = await runNode({
        result_file: "big.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(out.status).toBe("failed");
      expect(String(out.meta.sentinel)).toMatch(/^result_parse: big\.json: larger than \d+ bytes$/);
    });

    it("never writes result.json through a link planted at a temp name", async () => {
      const { lstat, readdir, symlink } = await import("node:fs/promises");
      const target = path.join(dir, "elsewhere.txt");
      await writeFile(target, "untouched\n");
      // The name the temp file had before it was made unpredictable.
      await symlink(target, path.join(outputsDir, `.result.json.${process.pid}.tmp`));
      const out = await runNode({ commands: [{ id: "w", run: "true" }] });
      expect(out.status).toBe("succeeded");
      expect(await readFile(target, "utf8")).toBe("untouched\n");
      expect((await lstat(path.join(outputsDir, "result.json"))).isFile()).toBe(true);
      const temps = (await readdir(outputsDir)).filter(
        (name) => name.startsWith(".result.json.") && name !== `.result.json.${process.pid}.tmp`,
      );
      expect(temps).toEqual([]);
    });

    it("fails when a result_file is missing after green commands", async () => {
      const out = await runNode({
        result_file: "absent.json",
        commands: [{ id: "w", run: "true" }],
      });
      expect(out.status).toBe("failed");
      expect(String(out.meta.sentinel)).toMatch(/^result_parse: absent\.json: ENOENT/);
    });
  });

  describe("reason", () => {
    it("the last REASON line a command printed is the failure reason", async () => {
      const out = await runNode({
        commands: [
          { id: "a", run: "echo 'REASON: first'; true" },
          { id: "b", run: "echo 'REASON: escalate: plan lists 40 files'; exit 1" },
        ],
      });
      expect(out.status).toBe("failed");
      expect(out.meta).toMatchObject({
        reason: "command_failed",
        sentinel: "escalate: plan lists 40 files",
      });
    });

    it("of two REASON lines in one command, the last is the failure reason", async () => {
      const out = await runNode({
        commands: [{ id: "a", run: "echo 'REASON: a'; echo 'REASON: b'; exit 1" }],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("b");
    });

    it("a result_parse failure outranks a REASON line", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [{ id: "gate", run: "echo 'not json'; echo 'REASON: escalate: x'; exit 1" }],
      });
      expect(out.status).toBe("failed");
      expect(String(out.meta.sentinel)).toMatch(/^result_parse: gate: /);
    });

    it("a REASON line does not fail a node whose commands all met expect", async () => {
      const out = await runNode({ commands: [{ id: "a", run: "echo 'REASON: nope'" }] });
      expect(out.status).toBe("succeeded");
    });

    it("plan_gate shape: exits non-zero with REASON and emitted keys", async () => {
      const out = await runNode({
        result_from: "gate",
        commands: [
          {
            id: "gate",
            run: `echo '{"clears_when":"a human approves","resume_on_revise":true}'; echo 'REASON: escalate: too big'; exit 1`,
          },
        ],
      });
      // The REASON line shares stdout with the JSON; result_from drops it
      // before parsing.
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("escalate: too big");
      expect(out.result.clears_when).toBe("a human approves");
      expect(out.result.resume_on_revise).toBe(true);
    });

    it("result_file: a gate writing its JSON to a file and REASON on stdout", async () => {
      const out = await runNode({
        result_file: "gate.json",
        commands: [
          {
            id: "gate",
            run: `echo '{"clears_when":"a human approves","resume_on_revise":true}' > "$MINIFAC_OUTPUTS_DIR/gate.json"; echo 'REASON: escalate: plan lists 40 files'; exit 1`,
          },
        ],
      });
      expect(out.status).toBe("failed");
      expect(out.meta.sentinel).toBe("escalate: plan lists 40 files");
      expect(out.result.clears_when).toBe("a human approves");
      expect(out.result.resume_on_revise).toBe(true);
    });

    it("an invalid with: fails before anything runs", async () => {
      const out = await runNode({ commands: [] });
      expect(out.status).toBe("failed");
      expect(out.meta.reason).toBe("invalid_with");
    });
  });
});

describe("validateCommandWith", () => {
  it.each([
    [{ commands: [] }, /^commands: commands must list at least one command$/],
    [
      {
        commands: [
          { id: "a", run: "x" },
          { id: "a", run: "y" },
        ],
      },
      /^commands\[1\]\.id: duplicate command id `a`$/,
    ],
    [{ commands: [{ id: "a", run: "x" }], result_from: "nope" }, /^result_from: .*`nope`/],
    [
      { commands: [{ id: "a", run: "x" }], result_from: "a", result_file: "r.json" },
      /^result_from: .*mutually exclusive/,
    ],
    [{ commands: [{ id: "a", run: "x", bogus: 1 }] }, /^commands\[0\]\.bogus: unknown key/],
    [{ commands: [{ id: "a" }] }, /^commands\[0\]\.run: /],
    [{ commands: [{ id: "a", run: "x" }], extra: true }, /^extra: unknown key/],
    [{ commands: [{ id: "a", run: "x", timeout_seconds: 0 }] }, /^commands\[0\]\.timeout_seconds/],
    [{ commands: [{ id: "a", run: "x", expect: { exit: [] } }] }, /^commands\[0\]\.expect\.exit/],
    [{ commands: [{ id: "a", run: "x" }], github_credential: "read_only" }, /^github_credential: /],
    [{ commands: [{ id: "a", run: "x" }], github_credential: null }, /^github_credential: /],
    [
      { commands: [{ id: "a", run: "x", github_credential: "none" }] },
      /^commands\[0\]\.github_credential: unknown key/,
    ],
  ])("rejects %j", (withValue, re) => {
    expect(validateCommandWith(withValue)).toMatch(re);
  });

  it("accepts a full shape", () => {
    expect(
      validateCommandWith({
        continue_on_red: true,
        result_from: "b",
        secrets: ["TOKEN"],
        github_credential: "none",
        commands: [
          {
            id: "a",
            run: "x",
            cwd: "sub",
            timeout_seconds: 5,
            expect: { exit: [0, 1] },
            tool: "x",
          },
          { id: "b", run: "y" },
        ],
      }),
    ).toBeNull();
  });

  it.each(["none", "write"])("accepts github_credential: %s", (github_credential) => {
    expect(
      validateCommandWith({ commands: [{ id: "a", run: "x" }], github_credential }),
    ).toBeNull();
  });
});

describe("CommandExecutor and Python bytecode (ADR 0058)", () => {
  it("gives each command an empty bytecode cache of its own that commandEnv cannot replace", async () => {
    const run =
      'echo "$PYTHONDONTWRITEBYTECODE $PYTHONPYCACHEPREFIX"; ls -A "$PYTHONPYCACHEPREFIX" | wc -l; touch "$PYTHONPYCACHEPREFIX/left"';
    const override = { PYTHONDONTWRITEBYTECODE: "", PYTHONPYCACHEPREFIX: "/planted" };
    const { status, result } = await runNode(
      {
        commands: [
          { id: "a", run },
          { id: "b", run },
        ],
      },
      { ctx: { commandEnv: { a: override, b: override } } },
    );
    expect(status).toBe("succeeded");
    const prefixes = result.commands.map((c) => {
      const m = c.stdout_tail.match(/^1 (\S+)\n\s*0\n$/);
      expect(m, c.stdout_tail).not.toBeNull();
      return m?.[1] ?? "";
    });
    expect(prefixes[0]).not.toBe(prefixes[1]);
    for (const prefix of prefixes) {
      expect(prefix).toMatch(/minifac-pycache-/);
      expect(existsSync(prefix)).toBe(false);
    }
  });

  it("removes the cache when the consumer stops iterating", async () => {
    let prefix = "";
    const node = {
      id: "n",
      executor: "command",
      with: { commands: [{ id: "a", run: 'echo "$PYTHONPYCACHEPREFIX"; sleep 30' }] },
    };
    const ctx = { factory: FACTORY, priorResults: [], nodeId: "n", iteration: 1 };
    for await (const e of new CommandExecutor().run(node, { ...ctx, cwd: dir, outputsDir })) {
      if (e.kind !== "stdout") continue;
      prefix = e.line;
      expect(existsSync(prefix)).toBe(true);
      break;
    }
    expect(prefix).toMatch(/minifac-pycache-/);
    expect(existsSync(prefix)).toBe(false);
  });

  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)(
    "does not run bytecode planted beside a module",
    async () => {
      // A .pyc of other source, stamped with mod.py's own mtime and size, which
      // is all Python compares.
      const plant = `
import os, py_compile, importlib.util
open("mod.py", "w").write("print('planted!')\\n")
os.utime("mod.py", (1000, 1000))
py_compile.compile("mod.py", cfile=importlib.util.cache_from_source("mod.py"))
open("mod.py", "w").write("print('original')\\n")
os.utime("mod.py", (1000, 1000))
`;
      // Without the caller's own settings, which could themselves hide the .pyc.
      const env = { PATH: process.env.PATH };
      expect(spawnSync("python3", ["-c", plant], { cwd: dir, env }).status).toBe(0);
      const direct = spawnSync("python3", ["-c", "import mod"], { cwd: dir, env });
      expect(direct.stdout.toString().trim()).toBe("planted!");

      const { result } = await runNode({
        commands: [{ id: "a", run: "python3 -c 'import mod'" }],
      });
      expect(result.commands[0]?.stdout_tail.trim()).toBe("original");
    },
  );
});

describe("CommandExecutor with github_credential", () => {
  it("runs as it does without the key: nothing is withheld here", async () => {
    const commands = [{ id: "a", run: 'printf "[%s]" "$MINIFAC_TEST_GH"' }];
    vi.stubEnv("MINIFAC_TEST_GH", "kept");
    try {
      const plain = await runNode({ commands });
      const none = await runNode({ commands, github_credential: "none" });
      for (const out of [plain, none]) {
        expect(out.status).toBe("succeeded");
        expect(out.result.commands[0]?.stdout_tail).toContain("[kept]");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("CommandExecutor outcome: error vs failure (ADR 0052)", () => {
  /** The terminal status event's `outcome`, `undefined` when it set none. */
  function outcomeOf(out: Outcome): unknown {
    const last = [...out.events]
      .reverse()
      .find((e) => e.kind === "status" && e.status !== "started");
    return last?.kind === "status" ? last.outcome : "no terminal status";
  }

  it("a timed-out command is an error", async () => {
    const out = await runNode({ commands: [{ id: "slow", run: "sleep 5", timeout_seconds: 1 }] });
    expect(out.status).toBe("failed");
    expect(out.result.commands[0]?.timed_out).toBe(true);
    expect(outcomeOf(out)).toBe("error");
  });

  it("a timed-out command is an error even when it handles SIGTERM and exits 0", async () => {
    const out = await runNode({
      commands: [{ id: "slow", run: "trap 'exit 0' TERM; sleep 30 & wait", timeout_seconds: 1 }],
    });
    expect(out.status).toBe("failed");
    expect(out.result.commands[0]).toMatchObject({ timed_out: true, exit_code: 0 });
    expect(outcomeOf(out)).toBe("error");
  });

  it("a host_missing tool is an error", async () => {
    const out = await runNode({
      commands: [{ id: "lint", tool: "definitely-not-a-binary-xyz", run: "true" }],
    });
    expect(out.status).toBe("failed");
    expect(outcomeOf(out)).toBe("error");
  });

  it("a command killed by a signal is an error", async () => {
    const out = await runNode({ commands: [{ id: "k", run: "kill -9 $$" }] });
    expect(out.status).toBe("failed");
    expect(out.result.commands[0]?.exit_code).toBeNull();
    expect(outcomeOf(out)).toBe("error");
  });

  it("an exit outside expect.exit is a judged failure", async () => {
    const out = await runNode({
      commands: [
        { id: "gate", run: "echo 'REASON: revise: too big'; exit 1", expect: { exit: 0 } },
      ],
    });
    expect(out.status).toBe("failed");
    expect(out.meta.sentinel).toBe("revise: too big");
    expect(outcomeOf(out)).toBeUndefined();
  });

  it("a result_from parse failure is an error, even when every command met expect", async () => {
    const out = await runNode({
      commands: [{ id: "emit", run: "echo not-json" }],
      result_from: "emit",
    });
    expect(out.status).toBe("failed");
    expect(String(out.meta.sentinel)).toMatch(/^result_parse:/);
    expect(outcomeOf(out)).toBe("error");
  });

  it("under continue_on_red, one failure and one timeout make an error", async () => {
    const out = await runNode({
      continue_on_red: true,
      commands: [
        { id: "red", run: "exit 1" },
        { id: "slow", run: "sleep 5", timeout_seconds: 1 },
      ],
    });
    expect(out.status).toBe("failed");
    expect(out.result.commands.map((c) => c.met)).toEqual([false, false]);
    expect(outcomeOf(out)).toBe("error");
  });

  it("an invalid with: is an error", async () => {
    const out = await runNode({ commands: [] });
    expect(out.meta.reason).toBe("invalid_with");
    expect(outcomeOf(out)).toBe("error");
  });

  it("all green carries no outcome (the runner reads it as success)", async () => {
    const out = await runNode({ commands: [{ id: "ok", run: "true" }] });
    expect(out.status).toBe("succeeded");
    expect(outcomeOf(out)).toBeUndefined();
  });
});

describe("CommandExecutor killGroup and beforeResult hooks", () => {
  it("signals a command's group through killGroup at the timeout and at the shell's exit", async () => {
    const calls: Array<[number, NodeJS.Signals]> = [];
    const executor = new CommandExecutor({
      killGraceMs: 200,
      killGroup: (pgid, signal) => {
        calls.push([pgid, signal]);
        process.kill(-pgid, signal);
      },
    });
    const out = await runNode(
      { commands: [{ id: "slow", run: "sleep 30", timeout_seconds: 1 }] },
      { executor },
    );
    expect(out.status).toBe("failed");
    expect(out.result.commands[0]?.timed_out).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.map(([, signal]) => signal)).toContain("SIGTERM");
    expect(new Set(calls.map(([pgid]) => pgid)).size).toBe(1);
    expect(calls[0]?.[0]).toBeGreaterThan(0);
  });

  it("ignores a killGroup that throws", async () => {
    const executor = new CommandExecutor({
      killGraceMs: 200,
      killGroup: () => {
        throw new Error("EPERM");
      },
    });
    const out = await runNode({ commands: [{ id: "a", run: "true" }] }, { executor });
    expect(out.status).toBe("succeeded");
  });

  it("awaits beforeResult after the last command and before the result_file is read", async () => {
    const order: string[] = [];
    const executor = new CommandExecutor({
      killGraceMs: 200,
      beforeResult: async (ctx) => {
        order.push(`before:${ctx.nodeId}`);
        // What the hook leaves in the dir is what the executor reads.
        await writeFile(path.join(ctx.outputsDir, "r.json"), '{"sealed":true}');
      },
    });
    const out = await runNode(
      {
        result_file: "r.json",
        commands: [
          { id: "w", run: `printf '{"sealed":false}' > "$MINIFAC_OUTPUTS_DIR/r.json"; echo ran` },
        ],
      },
      { executor },
    );
    expect(order).toEqual(["before:n"]);
    expect(out.status).toBe("succeeded");
    expect(out.result.sealed).toBe(true);
    const ran = out.events.findIndex((e) => e.kind === "stdout" && e.line === "ran");
    expect(ran).toBeGreaterThan(-1);
  });

  it("fails the node with before_result when the hook throws, and writes no result.json", async () => {
    const executor = new CommandExecutor({
      killGraceMs: 200,
      beforeResult: () => {
        throw new Error("could not take the directory back");
      },
    });
    const out = await runNode({ commands: [{ id: "a", run: "true" }] }, { executor });
    expect(out.status).toBe("failed");
    expect(out.meta.sentinel).toBe("before_result: could not take the directory back");
    expect(existsSync(path.join(outputsDir, "result.json"))).toBe(false);
    const last = [...out.events].reverse().find((e) => e.kind === "status");
    expect(last?.kind === "status" ? last.outcome : undefined).toBe("error");
  });
});
