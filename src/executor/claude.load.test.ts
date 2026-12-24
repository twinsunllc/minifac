import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactoryLoadError, loadFactory } from "../factory/loader.js";

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "minifac-claude-load-"));
  await mkdir(path.join(repo, "examples", "steps"), { recursive: true });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function writeAt(rel: string, contents: string): Promise<string> {
  const full = path.join(repo, rel);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, contents, "utf8");
  return full;
}

function inlineFactory(withYaml: string): string {
  return `name: f
nodes:
  work:
    executor: claude
    terminal: true
    with:
${withYaml
  .split("\n")
  .map((l) => `      ${l}`)
  .join("\n")}
edges: []
`;
}

const STEP = `name: work-step
version: "1.0.0"
executor: claude
with:
  prompt: hi
  github_credential: none
`;

describe("load of executor: claude with github_credential (SCARIFW-3614)", () => {
  it.each(["none", "write"])("an inline node keeps github_credential: %s", async (value) => {
    const fac = await writeAt("fac.yaml", inlineFactory(`prompt: hi\ngithub_credential: ${value}`));
    const { factory } = await loadFactory(fac, repo);
    expect(factory.nodes.work?.with).toEqual({ prompt: "hi", github_credential: value });
  });

  it("a step's github_credential reaches the node that uses it", async () => {
    await writeAt("examples/steps/work-step.yaml", STEP);
    const fac = await writeAt(
      "fac.yaml",
      "name: f\nnodes:\n  work:\n    uses: minifac:work-step\n    terminal: true\nedges: []\n",
    );
    const { factory } = await loadFactory(fac, repo);
    expect(factory.nodes.work?.with).toEqual({ prompt: "hi", github_credential: "none" });
  });

  it("beside `uses:` the key is still a load error: only `secrets` is allowed there", async () => {
    await writeAt("examples/steps/work-step.yaml", STEP);
    const fac = await writeAt(
      "fac.yaml",
      "name: f\nnodes:\n  work:\n    uses: minifac:work-step\n    terminal: true\n    with:\n      github_credential: none\nedges: []\n",
    );
    const err = await loadFactory(fac, repo).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FactoryLoadError);
    expect((err as FactoryLoadError).message).toContain("github_credential");
  });
});
