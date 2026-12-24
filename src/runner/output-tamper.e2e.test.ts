// A finished node's outputs against a later node that writes to them
// (ADR 0057): real loader, real runner, real `/bin/sh` children, real files.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandExecutor } from "../executor/command.js";
import { ExecutorRegistry } from "../executor/registry.js";
import { loadFactory } from "../factory/loader.js";
import { SqliteRunStore } from "../storage/sqlite.js";
import { resumeStateFromStore } from "./resume.js";
import { type RunOptions, runFactory } from "./run.js";

const RUN_ID = "tamper";
const FROM_A = '{"from":"a"}';
const FROM_B = '{"from":"b"}';
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let repo: string;
let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "minifac-tamper-e2e-"));
  home = await mkdtemp(path.join(tmpdir(), "minifac-tamper-home-"));
  await mkdir(path.join(repo, "examples", "steps"), { recursive: true });
  await writeFile(
    path.join(repo, "examples", "steps", "sh.yaml"),
    `name: sh
version: "1.0.0"
executor: command
inputs:
  arg: { type: string, required: false }
  script: { type: string, required: true }
with:
  commands:
    - id: sh
      cwd: "{{ run.outputs_dir }}"
      run: "ARG={{ inputs.arg }}; export ARG; sh -c {{ inputs.script }}"
`,
  );
  savedHome = process.env.MINIFAC_HOME;
  process.env.MINIFAC_HOME = home;
});

afterEach(async () => {
  // biome-ignore lint/performance/noDelete: env var must be unset, not assigned undefined
  if (savedHome === undefined) delete process.env.MINIFAC_HOME;
  else process.env.MINIFAC_HOME = savedHome;
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const at = (...parts: string[]) => path.join(home, "outputs", RUN_ID, ...parts);

/** a writes a value (`data`), a file (`patch`) and a directory output (`logs`), b runs `tamper`
 * from its own outputs directory, c copies what `token` renders to its `got` file. */
async function runAbc(tamper: string, token: string, options: Partial<RunOptions> = {}) {
  const fac = path.join(repo, "fac.yaml");
  await writeFile(
    fac,
    `name: f
nodes:
  a:
    uses: minifac:sh
    inputs:
      script: ${JSON.stringify(`printf '%s' '${FROM_A}' > data.json; echo diff > a.patch; mkdir -p logs/sub; echo 1 > logs/one; echo 2 > logs/sub/two`)}
    outputs:
      data: { type: value, required: true }
      patch: { type: file, filename: a.patch, required: true }
      logs: { type: directory, required: true }
  b:
    uses: minifac:sh
    inputs:
      script: ${JSON.stringify(tamper)}
  c:
    uses: minifac:sh
    inputs:
      arg: ${JSON.stringify(token)}
      script: "printf '%s' \\"$ARG\\" > got"
    terminal: true
edges:
  - { from: a, to: b, when: on_success }
  - { from: b, to: c, when: on_success }
`,
  );
  const registry = new ExecutorRegistry();
  registry.register(new CommandExecutor({ killGraceMs: 200 }));
  const stderr: string[] = [];
  const result = await runFactory(await loadFactory(fac, repo), {
    registry,
    runId: RUN_ID,
    runCwd: repo,
    onEvent: (e) => {
      if (e.event.kind === "stderr") stderr.push(e.event.line);
    },
    ...options,
  });
  return { result, stderr };
}

const READ = "{{ priorResults.a.outputs.data:read }}";
const PATH = "{{ priorResults.a.outputs.data }}";
const LOGS = "{{ priorResults.a.outputs.logs }}";
/** c names no output, as an agent told to open a path from the prior-results preamble does. */
const NO_TOKEN = "";

describe("a finished node's outputs are tamper-evident", () => {
  it("control: untouched outputs reach the later node", async () => {
    for (const [token, want] of [
      [READ, FROM_A],
      [PATH, () => at("a", "1", "data.json")],
      [LOGS, () => at("a", "1", "logs")],
      [NO_TOKEN, ""],
    ] as const) {
      const { result, stderr } = await runAbc("true", token);
      expect(stderr).toEqual([]);
      expect(result.status).toBe("succeeded");
      expect(readFileSync(at("c", "1", "got"), "utf8")).toBe(
        typeof want === "string" ? want : want(),
      );
    }
  });

  it("b overwrites a's data.json: c's :read fails the run naming a, the output and both digests", async () => {
    const { result, stderr } = await runAbc(`printf '%s' '${FROM_B}' > ../../a/1/data.json`, READ);
    // b really did replace it, so without the check c would have read this.
    expect(readFileSync(at("a", "1", "data.json"), "utf8")).toBe(FROM_B);
    expect(result).toMatchObject({
      status: "failed",
      reason: "node_failed",
      proximateNodeId: "c",
    });
    expect(result.log.map((l) => l.nodeId)).toEqual(["a", "b"]);
    expect(stderr).toEqual([
      `template substitution error: output changed after its node finished (node "a", output "data", path "${at("a", "1", "data.json")}", expected sha256 ${sha(FROM_A)}, found ${sha(FROM_B)})`,
    ]);
    expect(existsSync(at("c", "1", "got"))).toBe(false);
  });

  it.each([
    ["value rewritten, by path", PATH, `printf '%s' '${FROM_B}' > ../../a/1/data.json`],
    ["value deleted, by path", PATH, "rm ../../a/1/data.json"],
    ["value deleted, by :read", READ, "rm ../../a/1/data.json"],
    ["read-only value replaced", READ, "rm -f ../../a/1/data.json; echo 1 > ../../a/1/data.json"],
    ["directory file added", LOGS, "echo 3 > ../../a/1/logs/three"],
    ["directory file changed", LOGS, "echo 3 > ../../a/1/logs/sub/two"],
    ["directory file removed", LOGS, "rm ../../a/1/logs/one"],
    ["directory removed", LOGS, "rm -r ../../a/1/logs"],
    ["value rewritten, no token", NO_TOKEN, `printf '%s' '${FROM_B}' > ../../a/1/data.json`],
    ["value deleted, no token", NO_TOKEN, "rm ../../a/1/data.json"],
    ["file rewritten, no token", NO_TOKEN, "echo other > ../../a/1/a.patch"],
    ["file deleted, no token", NO_TOKEN, "rm ../../a/1/a.patch"],
    ["directory file changed, no token", NO_TOKEN, "echo 3 > ../../a/1/logs/sub/two"],
    ["directory removed, no token", NO_TOKEN, "rm -r ../../a/1/logs"],
  ])("%s: the next node fails and never starts", async (_name, token, tamper) => {
    const { result, stderr } = await runAbc(tamper, token);
    expect(result).toMatchObject({
      status: "failed",
      reason: "node_failed",
      proximateNodeId: "c",
    });
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/output changed after its node finished \(node "a", output "/);
    expect(existsSync(at("c", "1", "got"))).toBe(false);
  });

  it.each([
    ["tampered with while parked: the resumed consumer fails", READ, FROM_B, "failed"],
    ["tampered with while parked, no token: the resumed node fails", NO_TOKEN, FROM_B, "failed"],
    ["control: untouched while parked", READ, FROM_A, "succeeded"],
  ])("resumed from SQLite, %s", async (_name, token, content, status) => {
    const store = SqliteRunStore.open(path.join(home, "runs.db"));
    try {
      const parked = await runAbc("true", token, {
        store,
        onNodeBoundary: (b) => (b.nodeId === "c" ? "park" : "continue"),
      });
      expect(parked.result.status).toBe("parked");
      writeFileSync(at("a", "1", "data.json"), content);

      const resume = await resumeStateFromStore({ store, runId: RUN_ID, at: "c" });
      const { result, stderr } = await runAbc("true", token, { resume });
      expect(result.status).toBe(status);
      expect(existsSync(at("c", "1", "got"))).toBe(status === "succeeded");
      expect(stderr.join("\n")).toMatch(
        status === "failed" ? /output changed after its node finished \(node "a"/ : /^$/,
      );
    } finally {
      await store.close();
    }
  });
});
