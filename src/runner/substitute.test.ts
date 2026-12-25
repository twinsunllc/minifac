import { execFileSync } from "node:child_process";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Brief } from "../brief/loader.js";
import type { NodeResult } from "../executor/types.js";
import type { NodeOutputEntry } from "../factory/schema.js";
import { scanOutput } from "./outputs.js";
import {
  PRIOR_RESULTS_READ_CAP,
  TemplateSubstitutionError,
  substitute,
  substituteBriefTokens,
  substituteForShell,
  substituteInputs,
  verifyPriorOutputs,
} from "./substitute.js";

const BASE_SHA = "a".repeat(40);

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    frontmatter: {
      change: "my-change",
      factory: "sdd",
      ...overrides.frontmatter,
    },
    body: "the body",
    sourcePath: "/repo/inputs/my-change.md",
    ...overrides,
  };
}

describe("substituteBriefTokens", () => {
  it("substitutes a single change token", () => {
    expect(substituteBriefTokens("Work on {{ brief.change }}.", brief())).toBe(
      "Work on my-change.",
    );
  });

  it("substitutes the body preserving newlines and markdown", () => {
    const b = brief({ body: "## Heading\n\n- bullet\n- another" });
    expect(substituteBriefTokens("## Intent\n\n{{ brief.body }}", b)).toBe(
      "## Intent\n\n## Heading\n\n- bullet\n- another",
    );
  });

  it("substitutes the empty string for an absent optional field", () => {
    expect(substituteBriefTokens("Base: {{ brief.base_branch }}.", brief())).toBe("Base: .");
  });

  it("substitutes a present optional field's value", () => {
    const b = brief({ frontmatter: { change: "c", factory: "sdd", base_branch: "main" } });
    expect(substituteBriefTokens("Base: {{ brief.base_branch }}.", b)).toBe("Base: main.");
  });

  it("substitutes brief.start_branch when the brief carries it", () => {
    const b = brief({
      frontmatter: { change: "c", factory: "sdd", base_branch: "main", start_branch: "office/x" },
    });
    expect(
      substituteBriefTokens("Start: {{ brief.start_branch }}; base: {{ brief.base_branch }}.", b),
    ).toBe("Start: office/x; base: main.");
  });

  it("substitutes the empty string for an absent brief.start_branch, never the token", () => {
    const b = brief({ frontmatter: { change: "c", factory: "sdd", base_branch: "main" } });
    expect(substituteBriefTokens("Start: [{{ brief.start_branch }}].", b)).toBe("Start: [].");
  });

  it("leaves unknown identifiers verbatim", () => {
    expect(substituteBriefTokens("Future: {{ brief.depends_on }}.", brief())).toBe(
      "Future: {{ brief.depends_on }}.",
    );
  });

  it("returns a tokenless prompt unchanged", () => {
    const prompt = "Say hello in one sentence.";
    expect(substituteBriefTokens(prompt, brief())).toBe(prompt);
  });

  it("tolerates whitespace inside braces", () => {
    expect(substituteBriefTokens("{{brief.change}}", brief())).toBe("my-change");
    expect(substituteBriefTokens("{{   brief.change   }}", brief())).toBe("my-change");
  });

  it("substitutes multiple tokens in one prompt", () => {
    expect(
      substituteBriefTokens(
        "{{ brief.change }} / {{ brief.factory }} / {{ brief.change }}",
        brief(),
      ),
    ).toBe("my-change / sdd / my-change");
  });
});

describe("substitute (Substitutions record)", () => {
  it("substitutes {{ run.cwd }} when run is in scope", () => {
    expect(substitute("cd {{ run.cwd }}", { run: { cwd: "/wt/foo" } })).toBe("cd /wt/foo");
  });

  it("leaves {{ run.cwd }} verbatim when no run in scope", () => {
    expect(substitute("cd {{ run.cwd }}", {})).toBe("cd {{ run.cwd }}");
  });

  it("leaves unknown run.* field verbatim", () => {
    expect(substitute("id={{ run.id }}", { run: { cwd: "/wt" } })).toBe("id={{ run.id }}");
  });

  it("preserves brief semantics under the new signature", () => {
    const b: Brief = {
      frontmatter: { change: "foo", factory: "sdd" },
      body: "",
      sourcePath: "/x.md",
    };
    expect(substitute("{{ brief.change }}", { brief: b })).toBe("foo");
    expect(substitute("{{ brief.change }}", {})).toBe("{{ brief.change }}");
  });

  it("substitutes both brief and run tokens in a single string", () => {
    const b: Brief = {
      frontmatter: { change: "foo", factory: "sdd" },
      body: "",
      sourcePath: "/x.md",
    };
    expect(substitute("{{ brief.change }}@{{ run.cwd }}", { brief: b, run: { cwd: "/wt" } })).toBe(
      "foo@/wt",
    );
  });

  it("tolerates whitespace around run.<field>", () => {
    expect(substitute("{{run.cwd}}", { run: { cwd: "/x" } })).toBe("/x");
    expect(substitute("{{   run.cwd   }}", { run: { cwd: "/x" } })).toBe("/x");
  });

  it("leaves unknown namespaces verbatim", () => {
    expect(substitute("{{ env.HOME }}", { run: { cwd: "/x" } })).toBe("{{ env.HOME }}");
  });

  // ADR 0042 — the human answer a resumed run carries.
  it("substitutes {{ run.feedback }} with the answer", () => {
    expect(substitute("answer: {{ run.feedback }}", { run: { feedback: "waive AC-13" } })).toBe(
      "answer: waive AC-13",
    );
  });

  it("substitutes {{ run.feedback }} to the empty string when the run has no answer", () => {
    // NOT a pass-through, unlike the other run.* fields: a step binding this
    // token is asking what the human said, and the literal token would read
    // to the model as an instruction.
    expect(substitute("answer=[{{ run.feedback }}]", { run: { cwd: "/x" } })).toBe("answer=[]");
    expect(substitute("answer=[{{ run.feedback }}]", { run: { feedback: "" } })).toBe("answer=[]");
  });

  it("passes {{ run.feedback }} through verbatim when no run scope exists at all", () => {
    expect(substitute("answer={{ run.feedback }}", {})).toBe("answer={{ run.feedback }}");
  });

  // ADR 0043 — resume seed, follow-up flag and prior asks.
  it("substitutes {{ run.resumed_at }}, {{ run.follow_up }} and {{ run.prior_asks }}", () => {
    const run = { resumed_at: "plan", follow_up: "true", prior_asks: '[{"node_id":"plan_gate"}]' };
    expect(
      substitute("at={{ run.resumed_at }} fu={{ run.follow_up }} asks={{ run.prior_asks }}", {
        run,
      }),
    ).toBe('at=plan fu=true asks=[{"node_id":"plan_gate"}]');
  });

  it("renders the none-values for the ADR 0043 tokens when a run scope lacks them", () => {
    expect(
      substitute("at=[{{ run.resumed_at }}] fu={{ run.follow_up }} asks={{ run.prior_asks }}", {
        run: { cwd: "/x" },
      }),
    ).toBe("at=[] fu=false asks=[]");
  });

  it("substitutes {{ run.base_branch }} in with.base equivalent string", () => {
    expect(substitute("base={{ run.base_branch }}", { run: { base_branch: "main" } })).toBe(
      "base=main",
    );
  });

  it("substitutes {{ run.base_branch }} inside with.prompt", () => {
    expect(
      substitute("Probing against {{ run.base_branch }}.", { run: { base_branch: "develop" } }),
    ).toBe("Probing against develop.");
  });

  it("substitutes empty string when runBaseBranch is empty string", () => {
    expect(substitute("base=[{{ run.base_branch }}]", { run: { base_branch: "" } })).toBe(
      "base=[]",
    );
  });

  it("passes through verbatim when runBaseBranch is not in scope", () => {
    expect(substitute("base={{ run.base_branch }}", {})).toBe("base={{ run.base_branch }}");
    // run.cwd in scope but base_branch absent → base_branch token stays verbatim.
    expect(substitute("base={{ run.base_branch }}", { run: { cwd: "/wt" } })).toBe(
      "base={{ run.base_branch }}",
    );
  });

  it("substitutes {{ run.base_sha }}", () => {
    expect(substitute("git diff {{ run.base_sha }}", { run: { base_sha: BASE_SHA } })).toBe(
      `git diff ${BASE_SHA}`,
    );
    const shell = substituteForShell("git diff {{ run.base_sha }}", {
      run: { base_sha: BASE_SHA },
    });
    expect(Object.values(shell.env)).toEqual([BASE_SHA]);
  });

  it.each([
    ["no other run field", {}],
    ["a base branch in scope", { base_branch: "main" }],
  ])("throws for {{ run.base_sha }} when it is absent, with %s", (_label, run) => {
    for (const render of [substitute, substituteForShell]) {
      expect(() => render("git diff {{ run.base_sha }}", { run })).toThrow(
        TemplateSubstitutionError,
      );
      expect(() => render("git diff {{ run.base_sha }}", { run })).toThrow(/run\.base_sha/);
    }
  });

  it("substitutes {{ run.factory_dir }}, into a shell only as an env reference", () => {
    const run = { factory_dir: "/w/.factories/s-wf" };
    expect(substitute("{{ run.factory_dir }}/gates/check.sh", { run })).toBe(
      "/w/.factories/s-wf/gates/check.sh",
    );
    const shell = substituteForShell("sh {{ run.factory_dir }}/gates/check.sh", { run });
    expect(shell.text).toBe('sh "${MINIFAC_TOKEN_0}"/gates/check.sh');
    expect(shell.env).toEqual({ MINIFAC_TOKEN_0: "/w/.factories/s-wf" });
  });

  it.each([
    ["no other run field", {}],
    ["a cwd in scope", { cwd: "/w/run" }],
  ])("throws for {{ run.factory_dir }} when it is absent, with %s", (_label, run) => {
    for (const render of [substitute, substituteForShell]) {
      expect(() => render("sh {{ run.factory_dir }}/gates/check.sh", { run })).toThrow(
        TemplateSubstitutionError,
      );
      expect(() => render("sh {{ run.factory_dir }}/gates/check.sh", { run })).toThrow(
        /run\.factory_dir: this run has no factory directory/,
      );
    }
  });

  it("leaves unknown run.* field verbatim even with both fields in scope", () => {
    expect(substitute("id={{ run.id }}", { run: { cwd: "/wt", base_branch: "main" } })).toBe(
      "id={{ run.id }}",
    );
  });
});

describe("substitute inputs namespace", () => {
  it("substitutes a string input value", () => {
    expect(substitute("Work on {{ inputs.change }}.", { inputs: { change: "foo" } })).toBe(
      "Work on foo.",
    );
  });

  it("stringifies a number input", () => {
    expect(substitute("Run {{ inputs.iterations }} times.", { inputs: { iterations: 3 } })).toBe(
      "Run 3 times.",
    );
  });

  it("stringifies a boolean input", () => {
    expect(substitute("Dry run: {{ inputs.dry_run }}.", { inputs: { dry_run: true } })).toBe(
      "Dry run: true.",
    );
  });

  it("JSON-stringifies an array input", () => {
    expect(
      substitute("Commands: {{ inputs.commands }}.", {
        inputs: { commands: ["npm test", "npm run build"] },
      }),
    ).toBe('Commands: ["npm test","npm run build"].');
  });

  it("JSON-stringifies an object input", () => {
    expect(substitute("Config: {{ inputs.cfg }}.", { inputs: { cfg: { mode: "fast" } } })).toBe(
      'Config: {"mode":"fast"}.',
    );
  });

  it("absent optional input → empty string", () => {
    expect(substitute("Model: {{ inputs.model }}.", { inputs: {} })).toBe("Model: .");
  });

  it("null input → empty string", () => {
    expect(substitute("Note: {{ inputs.note }}.", { inputs: { note: null } })).toBe("Note: .");
  });

  it("inline node (no inputs map) leaves inputs.* verbatim", () => {
    expect(substitute("Foo: {{ inputs.bar }}.", {})).toBe("Foo: {{ inputs.bar }}.");
  });

  it("inputs and brief cooperate when input value is a brief token", () => {
    const b: Brief = {
      frontmatter: { change: "foo", factory: "sdd" },
      body: "",
      sourcePath: "/x.md",
    };
    expect(
      substitute("Work on {{ inputs.change }}.", {
        brief: b,
        inputs: { change: "{{ brief.change }}" },
      }),
    ).toBe("Work on foo.");
  });

  it("tolerates whitespace around inputs.<field>", () => {
    expect(substitute("{{inputs.x}}", { inputs: { x: "v" } })).toBe("v");
    expect(substitute("{{   inputs.x   }}", { inputs: { x: "v" } })).toBe("v");
  });
});

function nodeResult(nodeId: string, outputs: NodeResult["outputs"], iteration = 1): NodeResult {
  return {
    nodeId,
    iteration,
    status: "succeeded",
    reason: null,
    startedAt: 0,
    endedAt: 1,
    outputs,
  };
}

describe("substitute run.outputs_dir", () => {
  it("substitutes outputs_dir when present in run", () => {
    expect(
      substitute("Write to {{ run.outputs_dir }}/findings.json.", {
        run: { outputsDir: "/abs/.minifac/outputs/abc/propose/1" },
      }),
    ).toBe("Write to /abs/.minifac/outputs/abc/propose/1/findings.json.");
  });

  it("leaves outputs_dir verbatim when not in scope", () => {
    expect(substitute("cd {{ run.outputs_dir }}", {})).toBe("cd {{ run.outputs_dir }}");
  });

  it("cwd and outputs_dir in the same string both substitute", () => {
    expect(
      substitute("cwd={{ run.cwd }} out={{ run.outputs_dir }}", {
        run: { cwd: "/wt", outputsDir: "/out" },
      }),
    ).toBe("cwd=/wt out=/out");
  });
});

describe("substitute priorResults.<id>.outputs.<key>", () => {
  it("substitutes the absolute path when output is present", () => {
    const map = new Map<string, NodeResult>([
      [
        "propose",
        nodeResult("propose", {
          findings: { type: "value", path: "/p/findings.json", size: 10, mtime: 1 },
        }),
      ],
    ]);
    expect(
      substitute("Read {{ priorResults.propose.outputs.findings }} for context.", {
        priorResults: map,
      }),
    ).toBe("Read /p/findings.json for context.");
  });

  it("substitutes empty string when no prior result exists", () => {
    expect(
      substitute("{{ priorResults.nonexistent.outputs.findings }}", { priorResults: new Map() }),
    ).toBe("");
  });

  it("substitutes empty string when key is not in output index", () => {
    const map = new Map<string, NodeResult>([["propose", nodeResult("propose", {})]]);
    expect(substitute("{{ priorResults.propose.outputs.findings }}", { priorResults: map })).toBe(
      "",
    );
  });

  it("substitutes empty string when outputs is null on the prior result", () => {
    const map = new Map<string, NodeResult>([["propose", nodeResult("propose", null)]]);
    expect(substitute("{{ priorResults.propose.outputs.findings }}", { priorResults: map })).toBe(
      "",
    );
  });

  it(":read suffix inlines small file contents", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "subs-read-"));
    const filePath = path.join(dir, "findings.json");
    const contents = '{"items":["a","b"]}';
    await writeFile(filePath, contents, "utf8");
    const map = new Map<string, NodeResult>([
      [
        "propose",
        nodeResult("propose", {
          findings: { type: "value", path: filePath, size: contents.length, mtime: 1 },
        }),
      ],
    ]);
    expect(
      substitute("Findings:\n{{ priorResults.propose.outputs.findings:read }}\nEnd.", {
        priorResults: map,
      }),
    ).toBe(`Findings:\n${contents}\nEnd.`);
  });

  it(":read suffix on oversize file throws", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "subs-read-big-"));
    const filePath = path.join(dir, "big.json");
    const big = "x".repeat(PRIOR_RESULTS_READ_CAP + 100);
    await writeFile(filePath, big, "utf8");
    const map = new Map<string, NodeResult>([
      [
        "propose",
        nodeResult("propose", {
          findings: { type: "value", path: filePath, size: big.length, mtime: 1 },
        }),
      ],
    ]);
    expect(() =>
      substitute("{{ priorResults.propose.outputs.findings:read }}", {
        priorResults: map,
      }),
    ).toThrowError(TemplateSubstitutionError);
  });

  it(":read on a directory output throws", () => {
    const map = new Map<string, NodeResult>([
      [
        "verify",
        nodeResult("verify", {
          logs: { type: "directory", path: "/some/dir", size: 100, mtime: 1 },
        }),
      ],
    ]);
    expect(() =>
      substitute("{{ priorResults.verify.outputs.logs:read }}", { priorResults: map }),
    ).toThrowError(/directory/);
  });

  it("node id may contain hyphens", () => {
    const map = new Map<string, NodeResult>([
      [
        "my-node",
        nodeResult("my-node", {
          x: { type: "value", path: "/x.json", size: 1, mtime: 1 },
        }),
      ],
    ]);
    expect(substitute("{{ priorResults.my-node.outputs.x }}", { priorResults: map })).toBe(
      "/x.json",
    );
  });

  it("tolerates whitespace around the token", () => {
    const map = new Map<string, NodeResult>([
      [
        "n",
        nodeResult("n", {
          k: { type: "value", path: "/k.json", size: 1, mtime: 1 },
        }),
      ],
    ]);
    expect(substitute("{{   priorResults.n.outputs.k   }}", { priorResults: map })).toBe("/k.json");
  });
});

describe("substituteInputs (load-time, step inlining)", () => {
  it("resolves inputs tokens, including one an input value carries in", () => {
    expect(
      substituteInputs("{{ inputs.a }} / {{ inputs.missing }}", { a: "x{{ inputs.b }}", b: 2 }),
    ).toBe("x2 / ");
  });

  it("leaves every non-inputs namespace verbatim, including priorResults", () => {
    const out = substituteInputs("{{ inputs.f }} {{ brief.change }} {{ run.cwd }} {{ nope.x }}", {
      f: "{{ priorResults.writer.outputs.findings:read }}",
    });
    expect(out).toBe(
      "{{ priorResults.writer.outputs.findings:read }} {{ brief.change }} {{ run.cwd }} {{ nope.x }}",
    );
  });
});

describe("substitute priorResults.<id>.status / .reason (ADR 0041)", () => {
  function failedResult(nodeId: string, reason: string | null): NodeResult {
    return { ...nodeResult(nodeId, null), status: "failed", reason };
  }

  it("substitutes status and reason of a failed source", () => {
    const map = new Map<string, NodeResult>([
      ["evaluate", failedResult("evaluate", "revise: two criteria unmet")],
    ]);
    expect(
      substitute(
        "evaluate ended {{ priorResults.evaluate.status }}: {{ priorResults.evaluate.reason }}",
        { priorResults: map },
      ),
    ).toBe("evaluate ended failed: revise: two criteria unmet");
  });

  it("substitutes succeeded and an empty reason when reason is null", () => {
    const map = new Map<string, NodeResult>([["plan", nodeResult("plan", null)]]);
    expect(
      substitute("{{ priorResults.plan.status }}/{{ priorResults.plan.reason }}", {
        priorResults: map,
      }),
    ).toBe("succeeded/");
  });

  it("substitutes empty string when the node has no prior result", () => {
    expect(
      substitute("[{{ priorResults.nonexistent.status }}|{{ priorResults.nonexistent.reason }}]", {
        priorResults: new Map(),
      }),
    ).toBe("[|]");
  });

  it("substitutes empty string when no priorResults map is in scope", () => {
    expect(substitute("{{ priorResults.a.status }}", {})).toBe("");
  });

  it("does not match other fields under a node id", () => {
    const map = new Map<string, NodeResult>([["a", nodeResult("a", null)]]);
    expect(substitute("{{ priorResults.a.iteration }}", { priorResults: map })).toBe(
      "{{ priorResults.a.iteration }}",
    );
  });

  it("survives the load-time inputs pass and resolves through an input value", () => {
    const inlined = substituteInputs("<<{{ inputs.verdict }}>>", {
      verdict: "{{ priorResults.evaluate.status }}",
    });
    expect(inlined).toBe("<<{{ priorResults.evaluate.status }}>>");
    const map = new Map<string, NodeResult>([["evaluate", failedResult("evaluate", "revise")]]);
    expect(
      substitute("<<{{ inputs.verdict }}>>", {
        inputs: { verdict: "{{ priorResults.evaluate.status }}" },
        priorResults: map,
      }),
    ).toBe("<<failed>>");
  });
});

// ADR 0044 — run.split / run.split_integration, the only tokens with a
// dotted sub-path.
describe("substitute run.split and run.split_integration", () => {
  const split = {
    parent_work_item_id: "wi-1",
    parent_jira_key: "SCARIFW-1500",
    parent_branch: "factory/parent",
    child_index: 2,
    child_count: 3,
    group: [{ number: 1, title: "API half" }],
  };
  const integration = {
    children: [{ child_index: 1, merge_sha: "abc" }],
    unmerged_sub_tasks: [{ number: 4 }],
  };

  it("resolves a child's fields, numbers as decimal strings", () => {
    const tpl =
      "b={{ run.split.parent_branch }} w={{ run.split.parent_work_item_id }} " +
      "j={{ run.split.parent_jira_key }} i={{ run.split.child_index }} n={{ run.split.child_count }}";
    expect(substitute(tpl, { run: { split } })).toBe(
      "b=factory/parent w=wi-1 j=SCARIFW-1500 i=2 n=3",
    );
  });

  it("renders {{ run.split }} and {{ run.split.group }} as JSON", () => {
    expect(substitute("{{ run.split }}", { run: { split } })).toBe(JSON.stringify(split));
    expect(substitute("{{ run.split.group }}", { run: { split } })).toBe(
      JSON.stringify(split.group),
    );
  });

  it("renders null / empty for a run that is not a split child", () => {
    const tpl =
      "s={{ run.split }} b=[{{ run.split.parent_branch }}] " +
      "si={{ run.split_integration }} c=[{{ run.split_integration.children }}]";
    expect(substitute(tpl, { run: { split: null } })).toBe("s=null b=[] si=null c=[]");
    expect(substitute(tpl, { run: { cwd: "/x" } })).toBe("s=null b=[] si=null c=[]");
  });

  it("renders the empty string for an unknown key, a null field, and a walk past a leaf", () => {
    const tpl =
      "u=[{{ run.split.nope }}] j=[{{ run.split.parent_jira_key }}] " +
      "d=[{{ run.split.parent_branch.length }}] g=[{{ run.split.group.length }}]";
    expect(substitute(tpl, { run: { split: { ...split, parent_jira_key: null } } })).toBe(
      "u=[] j=[] d=[] g=[]",
    );
  });

  it("passes run.split tokens through verbatim when no run scope exists at all", () => {
    expect(substitute("{{ run.split.parent_branch }}", {})).toBe("{{ run.split.parent_branch }}");
  });

  it("renders split_integration and its fields as JSON", () => {
    const tpl =
      "{{ run.split_integration }}|{{ run.split_integration.children }}|" +
      "{{ run.split_integration.unmerged_sub_tasks }}|{{ run.split }}";
    expect(substitute(tpl, { run: { split_integration: integration } })).toBe(
      `${JSON.stringify(integration)}|${JSON.stringify(integration.children)}|` +
        `${JSON.stringify(integration.unmerged_sub_tasks)}|null`,
    );
  });

  it("leaves every other dotted token verbatim", () => {
    const tpl = "{{ brief.change.x }} {{ inputs.a.b }} {{ run.cwd.x }} {{ run.splitx.y }}";
    expect(
      substitute(tpl, {
        brief: brief(),
        inputs: { a: { b: 1 } },
        run: { cwd: "/x", split },
      }),
    ).toBe(tpl);
  });

  it("substituteInputs leaves run.split tokens and dotted inputs tokens for dispatch time", () => {
    expect(
      substituteInputs("{{ run.split.parent_branch }} {{ inputs.a.b }} {{ inputs.a }}", { a: "v" }),
    ).toBe("{{ run.split.parent_branch }} {{ inputs.a.b }} v");
  });
});

describe("substituteForShell (ADR 0051)", () => {
  it("replaces each resolved token with a quoted env reference and carries the value", () => {
    expect(
      substituteForShell("printf '%s' {{ inputs.title }} > {{ run.outputs_dir }}/out", {
        inputs: { title: "a'b" },
        run: { outputsDir: "/out" },
      }),
    ).toEqual({
      text: `printf '%s' "\${MINIFAC_TOKEN_0}" > "\${MINIFAC_TOKEN_1}"/out`,
      env: { MINIFAC_TOKEN_0: "a'b", MINIFAC_TOKEN_1: "/out" },
    });
  });

  it("leaves a pass-through token verbatim and out of the env", () => {
    expect(substituteForShell("echo {{ brief.change }} {{ nope.x }}", {})).toEqual({
      text: "echo {{ brief.change }} {{ nope.x }}",
      env: {},
    });
  });

  it("resolves priorResults outputs, :read, status and reason through the env", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "minifac-shell-"));
    const file = path.join(dir, "v.json");
    await writeFile(file, '{"k":"$(id)"}');
    const map = new Map<string, NodeResult>([
      [
        "gate",
        {
          ...nodeResult("gate", { result: { type: "value", path: file, size: 12 } }),
          status: "failed",
          reason: "escalate: `rm -rf /`",
        },
      ],
    ]);
    const out = substituteForShell(
      "{{ priorResults.gate.outputs.result }} {{ priorResults.gate.outputs.result:read }} {{ priorResults.gate.status }} {{ priorResults.gate.reason }}",
      { priorResults: map },
    );
    expect(out.text).toBe(
      `"\${MINIFAC_TOKEN_0}" "\${MINIFAC_TOKEN_1}" "\${MINIFAC_TOKEN_2}" "\${MINIFAC_TOKEN_3}"`,
    );
    expect(out.env).toEqual({
      MINIFAC_TOKEN_0: file,
      MINIFAC_TOKEN_1: '{"k":"$(id)"}',
      MINIFAC_TOKEN_2: "failed",
      MINIFAC_TOKEN_3: "escalate: `rm -rf /`",
    });
  });

  it("resolves a token an input value itself carries into the env value", () => {
    expect(
      substituteForShell("cat {{ inputs.p }}", {
        inputs: { p: "{{ run.outputs_dir }}/x" },
        run: { outputsDir: "/out" },
      }),
    ).toEqual({ text: `cat "\${MINIFAC_TOKEN_0}"`, env: { MINIFAC_TOKEN_0: "/out/x" } });
  });

  it("throws TemplateSubstitutionError where substitute throws", () => {
    const map = new Map<string, NodeResult>([
      ["d", nodeResult("d", { logs: { type: "directory", path: "/tmp", size: 0 } })],
    ]);
    const input = "{{ priorResults.d.outputs.logs:read }}";
    expect(() => substitute(input, { priorResults: map })).toThrow(TemplateSubstitutionError);
    expect(() => substituteForShell(input, { priorResults: map })).toThrow(
      TemplateSubstitutionError,
    );
  });
});

describe("substitute node.* / edge.* (ADR 0050)", () => {
  const subs = {
    node: { iteration: 3 },
    edge: { traversals: 2, max_traversals: 2 },
  };

  it("renders node.iteration, edge.traversals and edge.max_traversals", () => {
    expect(
      substitute("{{ node.iteration }} {{edge.traversals}} {{  edge.max_traversals  }}", subs),
    ).toBe("3 2 2");
  });

  it("renders an empty budget when the edge has none, and 0/empty with no edge", () => {
    expect(
      substitute("[{{ edge.traversals }}][{{ edge.max_traversals }}]", {
        edge: { traversals: 1, max_traversals: null },
      }),
    ).toBe("[1][]");
    expect(substitute("[{{ edge.traversals }}][{{ edge.max_traversals }}]", { edge: {} })).toBe(
      "[0][]",
    );
  });

  it("leaves unknown fields and sub-paths verbatim, without throwing", () => {
    const input = "{{ node.foo }} {{ edge.bar }} {{ node.iteration.x }} {{ edge.traversals.y }}";
    expect(substitute(input, subs)).toBe(input);
  });

  it("leaves the tokens verbatim when the caller supplies no node/edge scope", () => {
    const input = "{{ node.iteration }} {{ edge.traversals }} {{ edge.max_traversals }}";
    expect(substitute(input, {})).toBe(input);
    expect(substitute(input, { node: {} })).toBe(input);
  });

  it("survives load-time substituteInputs and resolves through an inputs value at dispatch", () => {
    const loaded = substituteInputs("pass {{ inputs.p }} / {{ node.iteration }}", {
      p: "{{ node.iteration }}",
    });
    expect(loaded).toBe("pass {{ node.iteration }} / {{ node.iteration }}");
    expect(
      substitute("pass {{ inputs.p }}", { ...subs, inputs: { p: "#{{ node.iteration }}" } }),
    ).toBe("pass #3");
  });
});

describe("substitute priorResults outputs: tamper check (ADR 0057)", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "subs-tamper-"));
    file = path.join(dir, "result.json");
    await writeFile(file, '{"from":"a"}');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function entry(type: NodeOutputEntry["type"], target: string): NodeOutputEntry {
    const { size, digest } = scanOutput(type, target);
    return { type, path: target, size, mtime: 1, sha256: digest() };
  }
  function render(out: NodeOutputEntry, suffix = ""): string {
    return substitute(`{{ priorResults.a.outputs.result${suffix} }}`, {
      priorResults: new Map([["a", nodeResult("a", { result: out })]]),
    });
  }

  it("an unchanged output substitutes as before, by path and by :read", () => {
    const out = entry("value", file);
    expect(render(out)).toBe(file);
    expect(render(out, ":read")).toBe('{"from":"a"}');
  });

  it.each(["", ":read"])(
    "a rewritten output throws, naming both digests (token suffix %j)",
    async (suffix) => {
      const out = entry("value", file);
      await writeFile(file, '{"from":"b"}');
      expect(() => render(out, suffix)).toThrowError(
        new TemplateSubstitutionError(
          `output changed after its node finished (node "a", output "result", path "${file}", expected sha256 ${out.sha256}, found ${scanOutput("value", file).digest()})`,
        ),
      );
    },
  );

  it.each(["", ":read"])(
    "a deleted output throws the same way (token suffix %j)",
    async (suffix) => {
      const out = entry("value", file);
      await rm(file);
      expect(() => render(out, suffix)).toThrowError(
        /^output changed after its node finished \(node "a", output "result", .*found nothing readable: .*ENOENT/,
      );
    },
  );

  it.each(["", ":read"])(
    "an output replaced by a fifo throws and does not block (token suffix %j)",
    async (suffix) => {
      const out = entry("value", file);
      await rm(file);
      execFileSync("mkfifo", [file]);
      expect(() => render(out, suffix)).toThrowError(/output changed after .*not a regular file/);
    },
  );

  it(":read of an output grown past the cap names the change, not the size", async () => {
    const out = entry("value", file);
    await writeFile(file, "x".repeat(PRIOR_RESULTS_READ_CAP + 1));
    expect(() => render(out, ":read")).toThrowError(/output changed after its node finished/);
  });

  it(":read of an unchanged output over the cap still names the size", async () => {
    await writeFile(file, "x".repeat(PRIOR_RESULTS_READ_CAP + 1));
    expect(() => render(entry("value", file), ":read")).toThrowError(/output too large/);
  });

  // Sparse, so it costs no disk; a digest of it would take a second or more, and
  // the error would then name one.
  const HUGE = 1024 ** 3;

  it.each([
    ["value", ""],
    ["value", ":read"],
    ["file", ""],
  ] as const)(
    "a %s output replaced by a huge file is refused by size, unread (token suffix %j)",
    async (type, suffix) => {
      const out = entry(type, file);
      await truncate(file, HUGE);
      expect(() => render(out, suffix)).toThrowError(
        new TemplateSubstitutionError(
          `output changed after its node finished (node "a", output "result", path "${file}", expected sha256 ${out.sha256}, found ${HUGE} bytes where it finished with ${out.size})`,
        ),
      );
    },
  );

  it("a directory output with a file replaced by a huge one is refused by size, unread", async () => {
    const out = entry("directory", dir);
    await truncate(file, HUGE);
    expect(() => render(out)).toThrowError(
      new RegExp(`found ${HUGE} bytes where it finished with ${out.size}\\)$`),
    );
  });

  it("a directory output with a file added throws", async () => {
    const out = entry("directory", dir);
    expect(render(out)).toBe(dir);
    await writeFile(path.join(dir, "added"), "");
    expect(() => render(out)).toThrowError(/output changed after its node finished/);
  });

  it("an entry without a sha256 is not checked: a rewritten file reads, a deleted one keeps its path and read error", async () => {
    const { sha256: _, ...out } = entry("value", file);
    await writeFile(file, '{"from":"b"}');
    expect(render(out, ":read")).toBe('{"from":"b"}');
    await rm(file);
    expect(render(out)).toBe(file);
    expect(() => render(out, ":read")).toThrowError(/^failed to read output for :read/);
  });

  describe("verifyPriorOutputs", () => {
    it("passes unchanged outputs, a node without any, and an entry without a sha256", async () => {
      const legacy = { ...entry("value", file), path: path.join(dir, "gone"), sha256: undefined };
      expect(() =>
        verifyPriorOutputs([
          nodeResult("none", null),
          nodeResult("a", { legacy, result: entry("value", file) }),
        ]),
      ).not.toThrow();
    });

    it("checks every output of every iteration, not only the first or the latest", async () => {
      const kept = path.join(dir, "kept.json");
      await writeFile(kept, "1");
      const older = nodeResult("a", {
        kept: entry("value", kept),
        result: entry("value", file),
      });
      const newer = nodeResult("a", { kept: entry("value", kept) }, 2);
      await writeFile(file, '{"from":"b"}');
      expect(() => verifyPriorOutputs([newer, older, newer])).toThrowError(
        /^output changed after its node finished \(node "a", output "result", /,
      );
    });
  });
});
