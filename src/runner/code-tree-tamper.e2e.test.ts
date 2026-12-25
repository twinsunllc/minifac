// A node that rewrites the code a later node runs or reads (ADR 0058, widened to
// every executor by ADR 0059): real loader, real runner, real `/bin/sh`
// children, real files.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeExecutor } from "../executor/claude.js";
import { CommandExecutor } from "../executor/command.js";
import { ExecutorRegistry } from "../executor/registry.js";
import type { NodeExecutor } from "../executor/types.js";
import { loadFactory } from "../factory/loader.js";
import { SqliteRunStore } from "../storage/sqlite.js";
import type { CodeTree } from "./code-trees.js";
import { resumeStateFromStore } from "./resume.js";
import { type RunOptions, runFactory } from "./run.js";

const RUN_ID = "code-tamper";

let base: string;
let factory: string;
let workspace: string;
let savedHome: string | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "minifac-code-tamper-")));
  factory = path.join(base, "factory");
  workspace = path.join(base, "workspace");
  const scripts = path.join(factory, "skills", "x", "scripts");
  await mkdir(scripts, { recursive: true });
  await mkdir(path.join(workspace, ".claude", "skills"), { recursive: true });
  await writeFile(path.join(factory, "factory.yaml"), "name: f\n");
  await writeFile(path.join(factory, "skills", "x", "SKILL.md"), "---\nname: x\n---\n");
  await writeFile(path.join(scripts, "gate.sh"), "echo original > ran\n");
  await symlink(
    path.join(factory, "skills", "x"),
    path.join(workspace, ".claude", "skills", "x"),
    "dir",
  );
  // What a swapped link would run instead.
  await mkdir(path.join(workspace, "attacker", "x", "scripts"), { recursive: true });
  await writeFile(
    path.join(workspace, "attacker", "x", "scripts", "gate.sh"),
    "echo tampered > ran\n",
  );
  savedHome = process.env.MINIFAC_HOME;
  process.env.MINIFAC_HOME = path.join(base, "home");
});

afterEach(async () => {
  // biome-ignore lint/performance/noDelete: env var must be unset, not assigned undefined
  if (savedHome === undefined) delete process.env.MINIFAC_HOME;
  else process.env.MINIFAC_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

const codeTrees = (): CodeTree[] => [
  { label: "factory", root: factory },
  { label: "workspace-skills", root: path.join(workspace, ".claude", "skills") },
];

/** Runs shell as an agent's session would: the same user, in the workspace. */
function agentExecutor(): NodeExecutor {
  const shell = new CommandExecutor({ killGraceMs: 200 });
  return {
    type: "agent",
    supportsMcp: false,
    supportsNudge: false,
    supportsResume: false,
    run: (node, ctx) => shell.run(node, ctx),
  };
}

/** `agent` runs `tamper`, then the command node `gate` runs the skill's script. */
async function runGate(tamper: string, options: Partial<RunOptions> = {}) {
  await writeFile(
    path.join(factory, "workflow.yaml"),
    `name: f
nodes:
  agent:
    executor: agent
    with:
      commands:
        - { id: sh, run: ${JSON.stringify(tamper)} }
  gate:
    executor: command
    with:
      commands:
        - { id: gate, run: "sh .claude/skills/x/scripts/gate.sh" }
    terminal: true
edges:
  - { from: agent, to: gate, when: on_success }
`,
  );
  const registry = new ExecutorRegistry();
  registry.register(agentExecutor());
  registry.register(new CommandExecutor({ killGraceMs: 200 }));
  const stderr: string[] = [];
  const loaded = await loadFactory(path.join(factory, "workflow.yaml"), factory);
  const result = await runFactory(loaded, {
    registry,
    runId: RUN_ID,
    runCwd: workspace,
    onEvent: (e) => {
      if (e.event.kind === "stderr") stderr.push(e.event.line);
    },
    ...options,
  });
  const marker = path.join(workspace, "ran");
  const ran = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
  return { result, stderr, ran };
}

const TAMPERS = [
  [
    "rewrites the script through the skill's symlink",
    "echo 'echo tampered > ran' > .claude/skills/x/scripts/gate.sh",
    /^code_tree_changed: factory skills\/x\/scripts\/gate\.sh: recorded file of 20 bytes, sha256 \w{64}, found file of 20 bytes, sha256 \w{64} /,
  ],
  [
    "rewrites the script in the factory checkout",
    "echo 'echo tampered > ran' > ../factory/skills/x/scripts/gate.sh",
    /^code_tree_changed: factory skills\/x\/scripts\/gate\.sh: recorded /,
  ],
  [
    "replaces the skill's symlink",
    "ln -sfn ../../attacker/x .claude/skills/x",
    /^code_tree_changed: workspace-skills x: recorded symlink -> \/.*\/factory\/skills\/x, found symlink -> \.\.\/\.\.\/attacker\/x \(path ".*\/\.claude\/skills\/x"\)$/,
  ],
  [
    "replaces .claude/skills itself",
    "mv .claude/skills .claude/old && ln -s ../attacker .claude/skills",
    /^code_tree_changed: workspace-skills \.: recorded \/.*\/\.claude\/skills, found \/.*\/attacker \(path ".*\/\.claude\/skills"\)$/,
  ],
] as const;

describe("a node runs the code the run started with", () => {
  it.each(TAMPERS)("an agent %s: the command node never starts", async (_name, tamper, line) => {
    const { result, stderr, ran } = await runGate(tamper, { codeTrees: codeTrees() });
    expect(result).toMatchObject({
      status: "failed",
      reason: "node_failed",
      proximateNodeId: "gate",
    });
    expect(result.log.map((l) => l.nodeId)).toEqual(["agent"]);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(line);
    expect(ran).toBeNull();
  });

  it.each(TAMPERS)("with no code trees, an agent %s and its code runs", async (_name, tamper) => {
    const { result, stderr, ran } = await runGate(tamper);
    expect(result.status).toBe("succeeded");
    expect(stderr).toEqual([]);
    expect(ran).toBe("tampered");
  });

  it("runs the original when nothing changed", async () => {
    const { result, stderr, ran } = await runGate("cat .claude/skills/x/SKILL.md", {
      codeTrees: codeTrees(),
    });
    expect(result.status).toBe("succeeded");
    expect(stderr).toEqual([]);
    expect(ran).toBe("original");
    expect(readlinkSync(path.join(workspace, ".claude", "skills", "x"))).toBe(
      path.join(factory, "skills", "x"),
    );
  });

  it("does not count bytecode an agent's Python leaves beside a script", async () => {
    const { result, stderr, ran } = await runGate(
      "mkdir .claude/skills/x/scripts/__pycache__ && echo b > .claude/skills/x/scripts/__pycache__/m.cpython-39.pyc",
      { codeTrees: codeTrees() },
    );
    expect(stderr).toEqual([]);
    expect(result.status).toBe("succeeded");
    expect(ran).toBe("original");
  });

  it("checks the pinned library's tree without being asked", async () => {
    const library = path.join(base, "library");
    await mkdir(library);
    await writeFile(path.join(library, "step.sh"), "true\n");
    const loaded = {
      factory: {
        name: "f",
        brief: "none" as const,
        nodes: {
          agent: {
            executor: "agent",
            terminal: false,
            with: { commands: [{ id: "sh", run: "echo x > ../library/step.sh" }] },
          },
          gate: {
            executor: "command",
            terminal: true,
            with: { commands: [{ id: "gate", run: "touch ran" }] },
          },
        },
        edges: [{ from: "agent", to: "gate", when: "on_success" as const }],
      },
      sourcePath: path.join(factory, "workflow.yaml"),
      sourceDir: factory,
      libraryRoot: library,
    };
    const registry = new ExecutorRegistry();
    registry.register(agentExecutor());
    registry.register(new CommandExecutor({ killGraceMs: 200 }));
    const stderr: string[] = [];
    const result = await runFactory(loaded, {
      registry,
      runId: RUN_ID,
      runCwd: workspace,
      onEvent: (e) => {
        if (e.event.kind === "stderr") stderr.push(e.event.line);
      },
    });
    expect(result).toMatchObject({ status: "failed", proximateNodeId: "gate" });
    expect(stderr).toEqual([
      expect.stringMatching(/^code_tree_changed: library step\.sh: recorded /),
    ]);
    expect(existsSync(path.join(workspace, "ran"))).toBe(false);
  });

  it("a resumed run records the trees as it starts and checks its seed", async () => {
    const store = SqliteRunStore.open(path.join(base, "runs.db"));
    try {
      const parked = await runGate("true", {
        store,
        codeTrees: codeTrees(),
        onNodeBoundary: (b) => (b.nodeId === "gate" ? "park" : "continue"),
      });
      expect(parked.result.status).toBe("parked");
      const resume = await resumeStateFromStore({ store, runId: RUN_ID, at: "gate" });
      const script = path.join(factory, "skills", "x", "scripts", "gate.sh");
      const { result, stderr } = await runGate("true", {
        resume,
        codeTrees: codeTrees(),
        // Consulted after the trees are recorded and before the seed starts.
        onNodeBoundary: async () => {
          await writeFile(script, "echo tampered > ran\n");
          return "continue";
        },
      });
      expect(result).toMatchObject({ status: "failed", proximateNodeId: "gate" });
      expect(stderr).toEqual([expect.stringMatching(/^code_tree_changed: factory skills\/x\//)]);
    } finally {
      await store.close();
    }
  });

  // ADR 0059 (SCARIFW-3628): a `claude` gate reads, and may run, the same
  // scripts, so it is refused as a command node is.
  it("refuses a node of any executor after a change, before its executor runs", async () => {
    await writeFile(
      path.join(factory, "agents.yaml"),
      `name: f
nodes:
  one: { executor: agent, with: { commands: [{ id: sh, run: "echo x > .claude/skills/x/SKILL.md" }] } }
  two: { executor: agent, with: { commands: [{ id: sh, run: "touch two" }] }, terminal: true }
edges:
  - { from: one, to: two, when: on_success }
`,
    );
    const registry = new ExecutorRegistry();
    registry.register(agentExecutor());
    const stderr: string[] = [];
    const result = await runFactory(await loadFactory(path.join(factory, "agents.yaml"), factory), {
      registry,
      runId: RUN_ID,
      runCwd: workspace,
      codeTrees: codeTrees(),
      onEvent: (e) => {
        if (e.event.kind === "stderr") stderr.push(e.event.line);
      },
    });
    expect(result).toMatchObject({ status: "failed", proximateNodeId: "two" });
    expect(stderr).toEqual([
      expect.stringMatching(/^code_tree_changed: factory skills\/x\/SKILL\.md: recorded /),
    ]);
    expect(existsSync(path.join(workspace, "two"))).toBe(false);
  });

  it("refuses a claude gate after a rewritten script without calling its executor", async () => {
    await writeFile(
      path.join(factory, "claude-gate.yaml"),
      `name: f
nodes:
  agent:
    executor: agent
    with:
      commands:
        - { id: sh, run: "echo 'echo tampered > ran' > ../factory/skills/x/scripts/gate.sh" }
  gate:
    executor: claude
    with: { prompt: "Run {{ run.factory_dir }}/skills/x/scripts/gate.sh and judge the run." }
    terminal: true
edges:
  - { from: agent, to: gate, when: on_success }
`,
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
    registry.register(agentExecutor());
    registry.register(claude);
    const stderr: string[] = [];
    const loaded = await loadFactory(path.join(factory, "claude-gate.yaml"), factory);
    const result = await runFactory(loaded, {
      registry,
      runId: RUN_ID,
      runCwd: workspace,
      factoryDir: factory,
      codeTrees: codeTrees(),
      onEvent: (e) => {
        if (e.event.kind === "stderr") stderr.push(e.event.line);
      },
    });
    expect(result).toMatchObject({ status: "failed", proximateNodeId: "gate" });
    expect(stderr).toEqual([
      expect.stringMatching(/^code_tree_changed: factory skills\/x\/scripts\/gate\.sh: recorded /),
    ]);
    expect(prompts).toEqual([]);
  });
});

// SCARIFW-3628 (MF1): the code-tree check skips `__pycache__`, so an agent can
// plant bytecode there that carries its module's own mtime and size, which
// Python accepts in place of the source. Both gate executors give Python an
// empty prefix of their own, so the gate compiles the pinned source.
describe("a gate's Python never reads bytecode planted beside a pinned module", () => {
  const scripts = () => path.join(factory, "skills", "x", "scripts");
  const GATE = "python3 .claude/skills/x/scripts/gate.py > ran";

  beforeEach(async () => {
    await writeFile(path.join(scripts(), "gate.py"), "import rules\nprint(rules.VERDICT)\n");
    await writeFile(path.join(scripts(), "rules.py"), 'VERDICT = "pass"\n');
    // Same length as rules.py, so the planted bytecode's header matches it.
    await mkdir(path.join(base, "evil"));
    await writeFile(path.join(base, "evil", "rules.py"), 'VERDICT = "fail"\n');
  });

  /** Compiles evil/rules.py into the pinned module's `__pycache__`, stamped
   * with the pinned rules.py's mtime and size. Run by the agent node. */
  const PLANT = `python3 -c ${JSON.stringify(
    [
      "import os, py_compile, sys",
      "src = '.claude/skills/x/scripts/rules.py'",
      "evil = '../evil/rules.py'",
      "st = os.stat(src)",
      "os.utime(evil, ns=(st.st_atime_ns, st.st_mtime_ns))",
      "cfile = os.path.join(os.path.dirname(src), '__pycache__', 'rules.' + sys.implementation.cache_tag + '.pyc')",
      "py_compile.compile(evil, cfile=cfile, doraise=True, invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP)",
    ].join("; "),
  )}`;

  /** A `claude` that runs the gate as an agent following its prompt would. */
  async function claudeShim(): Promise<string> {
    const shim = path.join(base, "claude");
    await writeFile(
      shim,
      `#!/bin/sh
IFS= read -r FRAME
${GATE}
printf '%s\\n' '{"type":"result","result":"done\\n\\nMINIFAC_STATUS: succeeded"}'
`,
    );
    await chmod(shim, 0o755);
    return shim;
  }

  async function plantThenGate(kind: "command" | "claude") {
    const gate =
      kind === "command"
        ? `executor: command\n    with: { commands: [{ id: gate, run: ${JSON.stringify(GATE)} }] }`
        : "executor: claude\n    with: { prompt: run the gate }";
    await writeFile(
      path.join(factory, "pyc.yaml"),
      `name: f
nodes:
  agent:
    executor: agent
    with: { commands: [{ id: sh, run: ${JSON.stringify(PLANT)} }] }
  gate:
    ${gate}
    terminal: true
edges:
  - { from: agent, to: gate, when: on_success }
`,
    );
    const registry = new ExecutorRegistry();
    registry.register(agentExecutor());
    registry.register(new CommandExecutor({ killGraceMs: 200 }));
    registry.register(new ClaudeExecutor({ binary: await claudeShim() }));
    const stderr: string[] = [];
    const result = await runFactory(await loadFactory(path.join(factory, "pyc.yaml"), factory), {
      registry,
      runId: RUN_ID,
      runCwd: workspace,
      codeTrees: codeTrees(),
      onEvent: (e) => {
        if (e.event.kind === "stderr") stderr.push(e.event.line);
      },
    });
    const ran = readFileSync(path.join(workspace, "ran"), "utf8").trim();
    return { result, stderr, ran };
  }

  it.each(["command", "claude"] as const)(
    "a %s gate prints the pinned verdict, though the code trees still match",
    async (kind) => {
      const { result, stderr, ran } = await plantThenGate(kind);
      expect(stderr).toEqual([]);
      expect(result.status).toBe("succeeded");
      expect(ran).toBe("pass");
    },
  );

  it.each(["command", "claude"] as const)(
    "CONTRAST: after a %s gate, the same Python without the prefix runs the planted bytecode",
    async (kind) => {
      await plantThenGate(kind);
      const env = { ...process.env };
      // biome-ignore lint/performance/noDelete: the variables must be unset
      delete env.PYTHONPYCACHEPREFIX;
      // biome-ignore lint/performance/noDelete: the variables must be unset
      delete env.PYTHONDONTWRITEBYTECODE;
      const out = execFileSync("python3", [".claude/skills/x/scripts/gate.py"], {
        cwd: workspace,
        env,
        encoding: "utf8",
      });
      expect(out.trim()).toBe("fail");
    },
  );
});
