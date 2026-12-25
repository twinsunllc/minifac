// SCARIFW-3628: `RunOptions.factoryDir` through the real loader, the real
// runner and real `/bin/sh` commands, plus a `claude`-typed executor that
// records the prompt it is handed.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandExecutor } from "../executor/command.js";
import { ExecutorRegistry } from "../executor/registry.js";
import type { EmittedEvent, NodeExecutor } from "../executor/types.js";
import { loadFactory } from "../factory/loader.js";
import { SqliteRunStore } from "../storage/sqlite.js";
import { runFactory } from "./run.js";

let base: string;
let repo: string;
let factoryDir: string;
let home: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "minifac-factory-dir-")));
  repo = path.join(base, "repo");
  factoryDir = path.join(base, "pinned-factory");
  await mkdir(path.join(factoryDir, "gates"), { recursive: true });
  await mkdir(repo);
  await writeFile(path.join(factoryDir, "gates", "check.sh"), "echo pinned > verdict\n");
  home = path.join(base, "home");
  vi.stubEnv("MINIFAC_HOME", home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

/** Run a one-node factory whose single command is `command`. */
async function runCommand(command: string, dir: string | undefined) {
  const fac = path.join(repo, "fac.yaml");
  await writeFile(
    fac,
    `name: factory-dir
nodes:
  gate:
    executor: command
    terminal: true
    with:
      commands:
        - id: gate
          run: ${JSON.stringify(command)}
`,
    "utf8",
  );
  const registry = new ExecutorRegistry();
  registry.register(new CommandExecutor({ killGraceMs: 200 }));
  const events: EmittedEvent[] = [];
  const result = await runFactory(await loadFactory(fac, repo), {
    registry,
    runId: "factory-dir",
    runCwd: repo,
    ...(dir !== undefined ? { factoryDir: dir } : {}),
    onEvent: (e) => events.push(e),
  });
  return { status: result.status, events: JSON.stringify(events) };
}

async function readOut(name: string): Promise<string> {
  return await readFile(path.join(repo, name), "utf8");
}

describe("run.factory_dir and MINIFAC_FACTORY_DIR", () => {
  it("runs the pinned script the token names, and sets the variable over an inherited value", async () => {
    vi.stubEnv("MINIFAC_FACTORY_DIR", "/elsewhere");
    const result = await runCommand(
      'sh {{ run.factory_dir }}/gates/check.sh && printf "%s|%s" {{ run.factory_dir }} "$MINIFAC_FACTORY_DIR" > out',
      factoryDir,
    );
    expect(result.status).toBe("succeeded");
    expect(await readOut("verdict")).toBe("pinned\n");
    expect(await readOut("out")).toBe(`${factoryDir}|${factoryDir}`);
  });

  it("hands a path with spaces and quotes to the shell as data", async () => {
    const odd = path.join(base, `it's a "factory"`);
    await mkdir(path.join(odd, "gates"), { recursive: true });
    await writeFile(path.join(odd, "gates", "check.sh"), "echo odd > verdict\n");
    const result = await runCommand("sh {{ run.factory_dir }}/gates/check.sh", odd);
    expect(result.status).toBe("succeeded");
    expect(await readOut("verdict")).toBe("odd\n");
  });

  describe.each([
    ["absent", undefined],
    ["empty", ""],
  ])("a factory dir that is %s", (_label, dir) => {
    it("leaves the variable empty", async () => {
      vi.stubEnv("MINIFAC_FACTORY_DIR", "/elsewhere");
      const result = await runCommand('printf "[%s]" "$MINIFAC_FACTORY_DIR" > out', dir);
      expect(result.status).toBe("succeeded");
      expect(await readOut("out")).toBe("[]");
    });

    it("fails the node that binds the token, before its command runs", async () => {
      const result = await runCommand(
        "printf ran > out; sh {{ run.factory_dir }}/gates/check.sh",
        dir,
      );
      expect(result.status).toBe("failed");
      expect(result.events).toContain("run.factory_dir: this run has no factory directory");
      await expect(readOut("out")).rejects.toThrow(/ENOENT/);
    });
  });

  // A node-level `cwd` is substituted too. Without the value its token names,
  // the node fails and the run finalizes; runFactory does not reject and leave
  // the node row started and the run row open.
  describe.each([
    [
      "run.factory_dir",
      "{{ run.factory_dir }}",
      "run.factory_dir: this run has no factory directory",
    ],
    ["run.base_sha", "{{ run.base_sha }}", "run.base_sha: this run has no recorded base commit"],
  ])("a node cwd that binds %s on a run without it", (_label, cwd, message) => {
    it("fails the node and finalizes the run", async () => {
      const fac = path.join(repo, "cwd.yaml");
      await writeFile(
        fac,
        `name: factory-dir-cwd
nodes:
  gate:
    executor: command
    terminal: true
    cwd: ${JSON.stringify(cwd)}
    with:
      commands:
        - { id: gate, run: "printf ran > ${repo}/out" }
`,
        "utf8",
      );
      const registry = new ExecutorRegistry();
      registry.register(new CommandExecutor({ killGraceMs: 200 }));
      const store = SqliteRunStore.open(path.join(base, "runs.db"));
      try {
        const events: EmittedEvent[] = [];
        const result = await runFactory(await loadFactory(fac, repo), {
          registry,
          runId: "factory-dir-cwd",
          runCwd: repo,
          store,
          onEvent: (e) => events.push(e),
        });
        expect(result).toMatchObject({
          status: "failed",
          reason: "node_failed",
          proximateNodeId: "gate",
        });
        expect(JSON.stringify(events)).toContain(`template substitution error: ${message}`);
        await expect(readOut("out")).rejects.toThrow(/ENOENT/);
        expect(await store.getNodeExecutions("factory-dir-cwd")).toEqual([
          expect.objectContaining({ nodeId: "gate", status: "failed", outcome: "error" }),
        ]);
        expect(await store.getRun("factory-dir-cwd")).toMatchObject({
          status: "failed",
          reason: "node_failed",
          proximateNodeId: "gate",
          endedAt: expect.any(Number),
        });
      } finally {
        await store.close();
      }
    });
  });

  it("refuses a relative factory dir before any node runs", async () => {
    await expect(runCommand("printf ran > out", "pinned-factory")).rejects.toThrow(
      /factoryDir must be an absolute path/,
    );
    await expect(readOut("out")).rejects.toThrow(/ENOENT/);
  });

  it("renders the token in a claude node's prompt and in step inputs", async () => {
    await mkdir(path.join(repo, ".minifac", "steps"), { recursive: true });
    await writeFile(
      path.join(repo, ".minifac", "steps", "check-step.yaml"),
      `name: check-step
version: "1.0.0"
inputs:
  factory_dir: { type: string, required: false, default: "{{ run.factory_dir }}" }
executor: claude
with:
  prompt: "Run {{ inputs.factory_dir }}/gates/check.sh and judge the run."
`,
      "utf8",
    );
    const fac = path.join(repo, "claude.yaml");
    await writeFile(
      fac,
      `name: factory-dir-claude
nodes:
  inline:
    executor: claude
    with: { prompt: "Read {{ run.factory_dir }}/gates/check.sh." }
  stepped:
    uses: check-step
    terminal: true
edges:
  - { from: inline, to: stepped, when: on_success }
`,
      "utf8",
    );
    const prompts: string[] = [];
    const claude: NodeExecutor = {
      type: "claude",
      supportsMcp: false,
      supportsNudge: false,
      supportsResume: false,
      async *run(node) {
        prompts.push(String(node.with?.prompt));
        yield { kind: "status", status: "succeeded" };
      },
    };
    const registry = new ExecutorRegistry();
    registry.register(claude);
    const result = await runFactory(await loadFactory(fac, repo), {
      registry,
      runId: "factory-dir-claude",
      runCwd: repo,
      factoryDir,
    });
    expect(result.status).toBe("succeeded");
    expect(prompts).toEqual([
      `Read ${factoryDir}/gates/check.sh.`,
      `Run ${factoryDir}/gates/check.sh and judge the run.`,
    ]);
  });
});
