import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cwdFactoryPathsIn } from "./cwd-factory-paths.js";
import { formatFactoryLoadWarning, loadFactory } from "./loader.js";

// SCARIFW-3628: the `cwd_factory_path` load warning.

describe("cwdFactoryPathsIn", () => {
  it.each([
    ["python cudrc-factory/bin/gate.py", ["cudrc-factory"]],
    ["sh ./setandco-factory/gates/x.sh", ["./setandco-factory"]],
    ["sh ../setandco-factory/gates/x.sh", ["../setandco-factory"]],
    ["{{ run.cwd }}/wingbuddies-factory/gates/x.sh", ["{{ run.cwd }}/wingbuddies-factory"]],
    ["cd {{run.cwd}}/eagle-eye-factory/ && ./x", ["{{run.cwd}}/eagle-eye-factory"]],
    ["jacently-factory", ["jacently-factory"]],
    ['FACTORY="cudrc-factory/bin"', ["cudrc-factory"]],
    ["Read `cudrc-factory/steps/checks-gate.yaml`.", ["cudrc-factory"]],
    ["a.sh; cudrc-factory/x && cudrc-factory/y", ["cudrc-factory"]],
    // SCARIFW-3628 (L2): the run's cwd spelled by the shell.
    ["python $PWD/cudrc-factory/bin/gate.py", ["$PWD/cudrc-factory"]],
    ["sh $(pwd)/cudrc-factory/gates/x.sh", ["$(pwd)/cudrc-factory"]],
    ["sh ${PWD}/cudrc-factory/gates/x.sh", ["${PWD}/cudrc-factory"]],
    ['sh "$PWD"/cudrc-factory/gates/x.sh', ['"$PWD"/cudrc-factory']],
    ['sh "{{ run.cwd }}"/wingbuddies-factory/gates/x.sh', ['"{{ run.cwd }}"/wingbuddies-factory']],
  ])("finds %j", (text, expected) => {
    expect(cwdFactoryPathsIn(text)).toEqual(expected);
  });

  it.each([
    "sh {{ run.factory_dir }}/gates/x.sh",
    'sh "$MINIFAC_FACTORY_DIR/gates/x.sh"',
    "/workspace/.factories/abc-wf/bin/x",
    "/home/u/cudrc-factory/bin/gate.py",
    "sh $HOME/cudrc-factory/bin/gate.py",
    ".claude/skills/x/scripts/y.sh",
    ".claude/skills/cudrc-factory/scripts/y.sh",
    "the factory/ directory",
    "the cudrc-factory repository",
    "cudrc-factory-tools/x",
    "my.cudrc-factory.yaml",
  ])("does not flag %j", (text) => {
    expect(cwdFactoryPathsIn(text)).toEqual([]);
  });
});

describe("loadFactory's cwd_factory_path warning", () => {
  it("warns per node and field, including a uses: step's input default, and still loads", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minifac-cwd-factory-"));
    await mkdir(path.join(dir, ".minifac", "steps"), { recursive: true });
    await writeFile(
      path.join(dir, ".minifac", "steps", "gate.yaml"),
      `name: gate
version: "1.0.0"
inputs:
  factory_dir: { type: string, required: false, default: jacently-factory }
executor: command
with:
  commands:
    - { id: gate, run: "sh {{ inputs.factory_dir }}/gates/check.sh" }
`,
    );
    const file = path.join(dir, "f.yaml");
    await writeFile(
      file,
      `name: f
nodes:
  plan:
    executor: claude
    with: { prompt: "Read cudrc-factory/steps/checks-gate.yaml first." }
  clean:
    executor: command
    cwd: "{{ run.factory_dir }}"
    with:
      commands:
        - { id: ok, run: "sh {{ run.factory_dir }}/gates/check.sh .claude/skills/x/y.sh" }
  gate:
    uses: gate
    terminal: true
edges:
  - { from: plan, to: clean }
  - { from: clean, to: gate }
`,
    );
    const loaded = await loadFactory(file, dir);
    const warnings = (loaded.warnings ?? []).filter((w) => w.code === "cwd_factory_path");
    expect(warnings.map((w) => ({ ...w, message: undefined }))).toEqual([
      {
        code: "cwd_factory_path",
        sourcePath: file,
        node: "plan",
        field: "with.prompt",
        match: "cudrc-factory",
        message: undefined,
      },
      {
        code: "cwd_factory_path",
        sourcePath: file,
        node: "gate",
        field: "inputs.factory_dir",
        match: "jacently-factory",
        message: undefined,
      },
    ]);
    expect(formatFactoryLoadWarning(warnings[0] as never)).toBe(
      `warning: ${file}: Node "plan" with.prompt names \`cudrc-factory\` relative to the run's cwd: that is the factory repository's clone, which the run can write, not the pinned factory checkout. Read the factory through \`{{ run.factory_dir }}\` or \`.claude/skills\`.`,
    );
  });

  it("finds a path in a command's run and cwd and in the node's cwd", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minifac-cwd-factory-"));
    const file = path.join(dir, "f.yaml");
    await writeFile(
      file,
      `name: f
nodes:
  gate:
    executor: command
    cwd: ./setandco-factory
    terminal: true
    with:
      commands:
        - { id: a, run: "python cudrc-factory/bin/gate.py", cwd: "{{ run.cwd }}/wingbuddies-factory/" }
`,
    );
    const loaded = await loadFactory(file, dir, { strictBudgets: true });
    expect(
      (loaded.warnings ?? []).map((w) =>
        w.code === "cwd_factory_path" ? [w.field, w.match] : null,
      ),
    ).toEqual([
      ["cwd", "./setandco-factory"],
      ["with.commands[0].run", "cudrc-factory"],
      ["with.commands[0].cwd", "{{ run.cwd }}/wingbuddies-factory"],
    ]);
  });
});
