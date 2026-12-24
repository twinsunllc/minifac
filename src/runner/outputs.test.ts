import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FactoryNode } from "../factory/schema.js";
import { digestOutput, validateDeclaredOutputs } from "./outputs.js";

describe("validateDeclaredOutputs — transport-aware detail strings", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minfc-val-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function nodeWithOutputs(outputs: NonNullable<FactoryNode["outputs"]>): FactoryNode {
    return { terminal: false, outputs };
  }

  it("absent required value output with MCP available mentions tool and fallback", async () => {
    const node = nodeWithOutputs({
      findings: { type: "value", required: true },
    });
    const res = await validateDeclaredOutputs(node, dir, { mcpAvailable: true });
    expect(res.missing).toEqual(["findings"]);
    expect(res.detail.findings).toMatch(/mcp__minifac__report_findings/);
    expect(res.detail.findings).toMatch(/findings\.json/);
  });

  it("absent required value output without MCP gives the plain detail", async () => {
    const node = nodeWithOutputs({
      findings: { type: "value", required: true },
    });
    const res = await validateDeclaredOutputs(node, dir, { mcpAvailable: false });
    expect(res.missing).toEqual(["findings"]);
    expect(res.detail.findings).not.toMatch(/mcp__minifac__/);
    expect(res.detail.findings).toMatch(/findings\.json/);
  });

  it("present value output is indexed regardless of transport hint", async () => {
    const node = nodeWithOutputs({
      findings: { type: "value", required: true },
    });
    await writeFile(path.join(dir, "findings.json"), JSON.stringify({ ok: 1 }));
    const res = await validateDeclaredOutputs(node, dir, { mcpAvailable: true });
    expect(res.missing).toEqual([]);
    expect(res.index.findings).toBeTruthy();
    expect(res.index.findings?.path).toBe(path.join(dir, "findings.json"));
  });

  it("orphan .tmp-* sibling files do not satisfy a value output", async () => {
    const node = nodeWithOutputs({
      findings: { type: "value", required: true },
    });
    await writeFile(path.join(dir, "findings.tmp-abc123.json"), "{}");
    const res = await validateDeclaredOutputs(node, dir, { mcpAvailable: true });
    expect(res.missing).toEqual(["findings"]);
    expect(res.index.findings).toBeUndefined();
  });

  it("mcpReported map suppresses the MCP-aware detail when key was reported", async () => {
    // This branch is exercised when MCP reported via callback but the file
    // is somehow gone (defensive — should never happen in practice). Just
    // confirm the detail string drops the un-called-tool annotation.
    const node = nodeWithOutputs({
      findings: { type: "value", required: true },
    });
    const reported = new Map<string, "mcp" | "fs">([["findings", "mcp"]]);
    const res = await validateDeclaredOutputs(node, dir, {
      mcpAvailable: true,
      mcpReported: reported,
    });
    expect(res.missing).toEqual(["findings"]);
    expect(res.detail.findings).not.toMatch(/mcp__minifac__/);
  });

  it("file and directory outputs are unaffected by mcpAvailable", async () => {
    const node = nodeWithOutputs({
      patch: { type: "file", filename: "patch.diff", required: true },
      logs: { type: "directory", required: true },
    });
    const res = await validateDeclaredOutputs(node, dir, { mcpAvailable: true });
    expect(res.missing.sort()).toEqual(["logs", "patch"]);
    for (const key of res.missing) {
      expect(res.detail[key]).not.toMatch(/mcp__minifac__/);
    }
  });
});

describe("validateDeclaredOutputs — value `schema:` (ADR 0054)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minfc-schema-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const schema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { enum: ["pass", "fail"] } },
  };
  const node = (required: boolean, withSchema = true): FactoryNode => ({
    terminal: false,
    outputs: {
      result: withSchema ? { type: "value", required, schema } : { type: "value", required },
    },
  });

  it("indexes a value that matches its schema", async () => {
    await writeFile(path.join(dir, "result.json"), JSON.stringify({ verdict: "pass" }));
    const res = await validateDeclaredOutputs(node(true), dir);
    expect(res.index.result).toBeTruthy();
    expect(res.missing).toEqual([]);
    expect(res.mismatched).toEqual([]);
    expect(res.violations).toEqual({});
  });

  it("a mismatching value is mismatched with pointer and keyword, not indexed, not missing", async () => {
    await writeFile(path.join(dir, "result.json"), JSON.stringify({ verdict: "maybe" }));
    const res = await validateDeclaredOutputs(node(true), dir);
    expect(res.index.result).toBeUndefined();
    expect(res.missing).toEqual([]);
    expect(res.mismatched).toEqual(["result"]);
    expect(res.violations.result).toEqual([
      expect.objectContaining({ pointer: "/verdict", keyword: "enum" }),
    ]);
  });

  it("an optional output is checked against its schema too", async () => {
    await writeFile(path.join(dir, "result.json"), JSON.stringify({}));
    const res = await validateDeclaredOutputs(node(false), dir);
    expect(res.mismatched).toEqual(["result"]);
    expect(res.violations.result).toEqual([
      expect.objectContaining({ pointer: "", keyword: "required" }),
    ]);
  });

  it("an absent value with a schema is missing, not mismatched", async () => {
    const res = await validateDeclaredOutputs(node(true), dir);
    expect(res.missing).toEqual(["result"]);
    expect(res.mismatched).toEqual([]);
  });

  it("without a schema any JSON value is indexed exactly as before", async () => {
    await writeFile(path.join(dir, "result.json"), JSON.stringify({ verdict: "maybe" }));
    const res = await validateDeclaredOutputs(node(true, false), dir);
    expect(res.index.result).toBeTruthy();
    expect(res.missing).toEqual([]);
    expect(res.mismatched).toEqual([]);
  });
});

describe("output digests (ADR 0057)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "minfc-digest-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

  it("records the sha256 of every present output, whatever its type", async () => {
    await writeFile(path.join(dir, "v.json"), '{"ok":1}');
    await writeFile(path.join(dir, "patch.diff"), "diff\n");
    await writeFile(path.join(dir, "g.txt"), "glob\n");
    await mkdir(path.join(dir, "logs", "sub"), { recursive: true });
    await writeFile(path.join(dir, "logs", "b.log"), "b");
    await writeFile(path.join(dir, "logs", "sub", "a.log"), "a");
    const res = await validateDeclaredOutputs(
      {
        terminal: false,
        outputs: {
          v: { type: "value", required: true },
          p: { type: "file", filename: "patch.diff", required: true },
          g: { type: "file", required: true },
          logs: { type: "directory", required: true },
        },
      },
      dir,
    );
    expect(res.missing).toEqual([]);
    expect(res.index.v?.sha256).toBe(sha('{"ok":1}'));
    expect(res.index.p?.sha256).toBe(sha("diff\n"));
    expect(res.index.g?.sha256).toBe(sha("glob\n"));
    expect(res.index.logs?.sha256).toBe(sha(`b.log\0${sha("b")}\nsub/a.log\0${sha("a")}\n`));
  });

  it("a directory's digest is over sorted lines: files, links and other entries", async () => {
    const logs = path.join(dir, "logs");
    await mkdir(path.join(logs, "b"), { recursive: true });
    await writeFile(path.join(logs, "b", "a.log"), "a");
    await writeFile(path.join(logs, "b.log"), "b");
    await symlink("b.log", path.join(logs, "link"));
    await symlink("gone", path.join(logs, "link-dangling"));
    execFileSync("mkfifo", [path.join(logs, "pipe")]);
    expect(digestOutput("directory", logs)).toBe(
      sha(
        [
          // `.` sorts before `/`: the order is that of whole paths, not a tree walk.
          `b.log\0${sha("b")}\n`,
          `b/a.log\0${sha("a")}\n`,
          `link\0link:${sha("b.log")}:${sha("b")}\n`,
          `link-dangling\0link:${sha("gone")}:-\n`,
          "pipe\0other\n",
        ].join(""),
      ),
    );
  });

  // Root reads a mode-000 file.
  it.skipIf(process.getuid?.() === 0)(
    "an output that cannot be read is unsatisfied, not indexed without a digest",
    async () => {
      await writeFile(path.join(dir, "g.txt"), "x");
      await chmod(path.join(dir, "g.txt"), 0);
      const res = await validateDeclaredOutputs(
        { terminal: false, outputs: { g: { type: "file", required: true } } },
        dir,
      );
      expect(res.missing).toEqual(["g"]);
      expect(res.index).toEqual({});
      expect(res.detail.g).toMatch(/failed to read/);
    },
  );

  it("digests a file larger than one read chunk by all of its bytes", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 7, "x");
    const file = path.join(dir, "big.bin");
    await writeFile(file, big);
    expect(digestOutput("file", file)).toBe(sha(big));
    big[big.length - 1] = 0;
    await writeFile(file, big);
    expect(digestOutput("file", file)).toBe(sha(big));
  });

  it("a directory's digest changes with any entry's content, name, presence or link target", async () => {
    const logs = path.join(dir, "logs");
    await mkdir(path.join(logs, "sub"), { recursive: true });
    await writeFile(path.join(logs, "a"), "a");
    await writeFile(path.join(logs, "sub", "b"), "b");
    await writeFile(path.join(dir, "outside"), "one");
    await writeFile(path.join(dir, "outside-2"), "one");
    await symlink(path.join(dir, "outside"), path.join(logs, "link"));
    await symlink(dir, path.join(logs, "dirlink"));
    const seen = [digestOutput("directory", logs)];
    expect(digestOutput("directory", logs)).toBe(seen[0]);

    const step = async (change: Promise<unknown>) => {
      await change;
      seen.push(digestOutput("directory", logs));
    };
    await step(writeFile(path.join(logs, "sub", "b"), "B"));
    await step(rename(path.join(logs, "a"), path.join(logs, "c")));
    await step(writeFile(path.join(logs, "new"), ""));
    await step(rm(path.join(logs, "c")));
    // Behind a link: the resolved file's content, then the link's own target.
    await step(writeFile(path.join(dir, "outside"), "two"));
    await step(rm(path.join(dir, "outside")));
    await rm(path.join(logs, "link"));
    await step(symlink(path.join(dir, "outside-2"), path.join(logs, "link")));
    await step(Promise.resolve(execFileSync("mkfifo", [path.join(logs, "pipe")])));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("a link to a directory is descended, and each directory listed once", async () => {
    const logs = path.join(dir, "logs");
    await mkdir(path.join(logs, "real"), { recursive: true });
    await writeFile(path.join(logs, "real", "b"), "bb");
    await mkdir(path.join(dir, "outside"));
    await writeFile(path.join(dir, "outside", "a"), "a");
    await symlink("../outside", path.join(logs, "ext"));
    await symlink("..", path.join(logs, "real", "cycle"));
    await symlink("real", path.join(logs, "same"));
    const { index } = await validateDeclaredOutputs(
      { terminal: false, outputs: { logs: { type: "directory", required: true } } },
      dir,
    );
    expect(index.logs).toMatchObject({
      size: 3,
      sha256: sha(
        [
          `ext\0link:${sha("../outside")}:-\n`,
          `ext/a\0${sha("a")}\n`,
          `real/b\0${sha("bb")}\n`,
          `real/cycle\0link:${sha("..")}:-\n`,
          `same\0link:${sha("real")}:-\n`,
        ].join(""),
      ),
    });

    const before = digestOutput("directory", logs);
    await writeFile(path.join(dir, "outside", "a"), "z");
    expect(digestOutput("directory", logs)).not.toBe(before);
  });

  it("a mode change alone is not a content change", async () => {
    const file = path.join(dir, "f");
    await writeFile(file, "x");
    const before = digestOutput("file", file);
    await chmod(file, 0o400);
    expect(digestOutput("file", file)).toBe(before);
  });

  it("throws for a missing output", () => {
    expect(() => digestOutput("file", path.join(dir, "gone"))).toThrow(/ENOENT/);
    expect(() => digestOutput("directory", path.join(dir, "gone"))).toThrow(/ENOENT/);
  });
});
