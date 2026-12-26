// SCARIFW-3620: `launchPrefix` against real processes. A command that leaves a
// `setsid`/`env -i` job and a double-forked one behind is spawned under
// `unshare --user --pid --fork --kill-child`; when its shell ends, the kernel
// kills every process left in the command's pid namespace. The contrast runs
// the same command with no prefix: the escapee left the process group, so the
// group kill misses it and it is still alive.
//
// SCARIFW-3648: the prefix names unshare by absolute path and runs tini as the
// namespace's init, so the command's shell is pid 2 and tini reaps what it
// orphans. The reaping case's contrast drops tini: the shell is init, and once
// it has exec'd a program that never waits, the orphan stays a zombie.
//
// Linux only. Where unshare is refused (Docker's default seccomp profile, a
// kernel without unprivileged user namespaces) or tini is missing, the suite is
// skipped, unless MINIFAC_REQUIRE_NODE_BOUNDARY=1, which CI sets so a refusal is
// a failure.

import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Factory } from "../factory/schema.js";
import { CommandExecutor, type CommandRecord } from "./command.js";
import type { NodeEvent, RunContext } from "./types.js";

const FACTORY: Factory = { name: "t", brief: "none", nodes: {}, edges: [] };

const uid = process.getuid?.() ?? -1;
const gid = process.getgid?.() ?? -1;
const TINI = "/usr/bin/tini";
const UNSHARE = [
  "/usr/bin/unshare",
  "--user",
  `--map-user=${uid}`,
  `--map-group=${gid}`,
  "--pid",
  "--fork",
  "--kill-child",
  "--",
];
const PREFIX = [...UNSHARE, TINI, "-s", "--"];

function boundaryRefusal(): string | null {
  if (process.platform !== "linux") return `platform ${process.platform}`;
  if (!existsSync(TINI)) return `${TINI} not found`;
  const probe = spawnSync(PREFIX[0] as string, [...PREFIX.slice(1), "true"], { encoding: "utf8" });
  if (probe.error) return probe.error.message;
  if (probe.status !== 0) return (probe.stderr || `exit ${probe.status}`).trim();
  return null;
}

const refusal = boundaryRefusal();
const required = process.env.MINIFAC_REQUIRE_NODE_BOUNDARY === "1";

let dir: string;
let outputsDir: string;
const leftovers: number[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "minifac-boundary-"));
  outputsDir = path.join(dir, "out");
  await mkdir(outputsDir, { recursive: true });
});

afterEach(async () => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await rm(dir, { recursive: true, force: true });
});

async function runNode(
  executor: CommandExecutor,
  withValue: Record<string, unknown>,
): Promise<{ status: string | undefined; record: CommandRecord | undefined }> {
  const ctx: RunContext = {
    factory: FACTORY,
    priorResults: [],
    nodeId: "n",
    iteration: 1,
    cwd: dir,
    outputsDir,
  };
  const events: NodeEvent[] = [];
  for await (const e of executor.run({ id: "n", executor: "command", with: withValue }, ctx)) {
    events.push(e);
  }
  const last = [...events].reverse().find((e) => e.kind === "status" && e.status !== "started");
  const result = JSON.parse(await readFile(path.join(outputsDir, "result.json"), "utf8")) as {
    commands: CommandRecord[];
  };
  return { status: last?.kind === "status" ? last.status : undefined, record: result.commands[0] };
}

/** Host pids whose argv holds `tag`, read from /proc (no `ps` needed). */
async function pidsWith(tag: string): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const argv = await readFile(`/proc/${entry}/cmdline`, "latin1").catch(() => "");
    if (argv.split("\0").includes(tag)) found.push(Number(entry));
  }
  return found;
}

async function settle(tag: string, ms: number): Promise<number[]> {
  const until = Date.now() + ms;
  for (;;) {
    const pids = await pidsWith(tag);
    if (pids.length === 0 || Date.now() >= until) return pids;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Field `index` (1-based, as in proc(5)) of /proc/<pid>/stat, or null when it is gone. */
async function statField(pid: number, index: number): Promise<string | null> {
  const stat = await readFile(`/proc/${pid}/stat`, "latin1").catch(() => null);
  if (stat === null) return null;
  // The command name is in parentheses and may hold spaces; the fields after it are not.
  const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return after[index - 3] ?? null;
}

/** Host pids of zombies (state Z) whose parent is one of `parents`. */
async function zombiesUnder(parents: number[]): Promise<number[]> {
  const found: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if ((await statField(pid, 3)) !== "Z") continue;
    if (parents.includes(Number(await statField(pid, 4)))) found.push(pid);
  }
  return found;
}

/**
 * Runs `sh -c 'sleep 0.3 &'`, which orphans its `sleep` at once, then execs `sleep <tag>`,
 * which never waits on a child. While that runs, returns the zombies left under the
 * namespace's init: the `sleep <tag>` process itself, when the shell was init, or its parent
 * (tini) when tini was.
 */
async function zombiesLeftBy(executor: CommandExecutor): Promise<number[]> {
  const holder = `2.${randomInt(100000, 999999)}`;
  const running = runNode(executor, {
    commands: [{ id: "orphan", run: `sh -c 'sleep 0.3 &'\nexec sleep ${holder}` }],
  });
  let holderPid: number | undefined;
  for (let i = 0; i < 100 && holderPid === undefined; i++) {
    holderPid = (await pidsWith(holder))[0];
    if (holderPid === undefined) await new Promise((r) => setTimeout(r, 20));
  }
  expect(holderPid).toBeDefined();
  // The orphan exits 0.3 s in; look well after that, while `sleep <tag>` still runs.
  await new Promise((r) => setTimeout(r, 1000));
  const init = Number(await statField(holderPid as number, 4));
  const zombies = await zombiesUnder([holderPid as number, init]);
  const out = await running;
  expect(out.status).toBe("succeeded");
  return zombies;
}

/** A `sleep` duration no other process on the host has in its argv. */
function tag(): string {
  return `3000.${randomInt(100000, 999999)}`;
}

/** Leaves a `setsid` + `env -i` job and a double-forked one, then exits 0. */
function escapingRun(escapee: string, doubleForked: string): string {
  return [
    `setsid sh -c 'exec env -i sleep ${escapee}' </dev/null >/dev/null 2>&1 &`,
    `(sh -c 'sleep ${doubleForked} </dev/null >/dev/null 2>&1 &' &)`,
    // Both are running before the shell exits, so the contrast is not a race.
    `i=0; while [ "$i" -lt 100 ]; do pgrep -f '^sleep ${escapee}$' >/dev/null && pgrep -f '^sleep ${doubleForked}$' >/dev/null && break; sleep 0.05; i=$((i+1)); done`,
    "echo left",
  ].join("\n");
}

describe.skipIf(refusal !== null && !required)(
  "CommandExecutor launchPrefix: a pid namespace per command",
  () => {
    it("can make the boundary here (CI sets MINIFAC_REQUIRE_NODE_BOUNDARY=1)", () => {
      expect(refusal).toBeNull();
    });

    it("kills a setsid + env -i escapee and a double-forked job when the command's shell ends", async () => {
      const escapee = tag();
      const doubleForked = tag();
      const out = await runNode(new CommandExecutor({ killGraceMs: 200, launchPrefix: PREFIX }), {
        commands: [{ id: "leave", run: escapingRun(escapee, doubleForked) }],
      });
      expect(out.status).toBe("succeeded");
      expect(out.record?.exit_code).toBe(0);
      const survivors = await settle(escapee, 2000);
      leftovers.push(...survivors);
      expect(survivors).toEqual([]);
      const forkSurvivors = await settle(doubleForked, 2000);
      leftovers.push(...forkSurvivors);
      expect(forkSurvivors).toEqual([]);
    });

    it("contrast: with no prefix the setsid escapee outlives the command (the group kill misses it)", async () => {
      const escapee = tag();
      const doubleForked = tag();
      const out = await runNode(new CommandExecutor({ killGraceMs: 200 }), {
        commands: [{ id: "leave", run: escapingRun(escapee, doubleForked) }],
      });
      expect(out.status).toBe("succeeded");
      // Give the group kill the same 2 s the boundary case had; the escapee is still there.
      await new Promise((r) => setTimeout(r, 2000));
      const survivors = await pidsWith(escapee);
      leftovers.push(...survivors, ...(await pidsWith(doubleForked)));
      expect(survivors.length).toBe(1);
    });

    it("reaps an orphan that exits while the command still runs: no zombie under tini", async () => {
      expect(await zombiesLeftBy(new CommandExecutor({ launchPrefix: PREFIX }))).toEqual([]);
    });

    it("contrast: without tini the shell is init, and the orphan stays a zombie", async () => {
      expect(await zombiesLeftBy(new CommandExecutor({ launchPrefix: UNSHARE }))).toHaveLength(1);
    });

    it("reports a shell killed by a signal as tini's exit 128+N, a failure", async () => {
      const out = await runNode(new CommandExecutor({ launchPrefix: PREFIX }), {
        commands: [{ id: "killed", run: "kill -KILL $$" }],
      });
      expect(out.record?.exit_code).toBe(137);
      expect(out.status).toBe("failed");
    });

    it("passes the command's exit code through the prefix", async () => {
      const out = await runNode(new CommandExecutor({ killGraceMs: 200, launchPrefix: PREFIX }), {
        commands: [{ id: "red", run: "exit 3" }],
      });
      expect(out.record?.exit_code).toBe(3);
      expect(out.status).toBe("failed");
    });

    it("still ends a command at its timeout, through the prefix's process group", async () => {
      const sleeper = tag();
      const started = Date.now();
      const out = await runNode(new CommandExecutor({ killGraceMs: 200, launchPrefix: PREFIX }), {
        commands: [{ id: "slow", run: `sleep ${sleeper}`, timeout_seconds: 1 }],
      });
      expect(out.record?.timed_out).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
      const survivors = await settle(sleeper, 2000);
      leftovers.push(...survivors);
      expect(survivors).toEqual([]);
    });

    it("ends the whole run at its timeout with the default grace: the shell runs no later line", async () => {
      // The shell is the namespace's init, which the kernel shields from a SIGTERM it has
      // no handler for. A SIGTERM to the group would kill only the sleep, and the shell
      // would go on to `touch`.
      const sleeper = tag();
      const after = path.join(dir, "after");
      const out = await runNode(new CommandExecutor({ launchPrefix: PREFIX }), {
        commands: [{ id: "slow", run: `sleep ${sleeper}; touch '${after}'`, timeout_seconds: 1 }],
      });
      expect(out.record?.timed_out).toBe(true);
      expect(out.status).not.toBe("succeeded");
      const survivors = await settle(sleeper, 2000);
      leftovers.push(...survivors);
      expect(survivors).toEqual([]);
      await new Promise((r) => setTimeout(r, 1000));
      await expect(readFile(after)).rejects.toThrow(/ENOENT/);
    });
  },
);
