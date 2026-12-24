// SCARIFW-3607: `RunOptions.runBaseSha` through the real loader, the real
// runner and real `/bin/sh` commands. No executor doubles.

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandExecutor } from "../executor/command.js";
import { ExecutorRegistry } from "../executor/registry.js";
import type { EmittedEvent } from "../executor/types.js";
import { loadFactory } from "../factory/loader.js";
import { runFactory } from "./run.js";

const BASE_SHA = "a".repeat(40);

let repo: string;
let home: string;

beforeEach(async () => {
  repo = await mkdtemp(path.join(tmpdir(), "minifac-base-sha-"));
  home = await mkdtemp(path.join(tmpdir(), "minifac-base-sha-home-"));
  vi.stubEnv("MINIFAC_HOME", home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/** Run a one-node factory whose single command is `command`. */
async function runCommand(command: string, runBaseSha?: string) {
  const fac = path.join(repo, "fac.yaml");
  await writeFile(
    fac,
    `name: base-sha
nodes:
  read:
    executor: command
    terminal: true
    with:
      commands:
        - id: read
          run: ${JSON.stringify(command)}
`,
    "utf8",
  );
  const registry = new ExecutorRegistry();
  registry.register(new CommandExecutor({ killGraceMs: 200 }));
  const events: EmittedEvent[] = [];
  const result = await runFactory(await loadFactory(fac, repo), {
    registry,
    runId: "base-sha",
    runCwd: repo,
    runBaseBranch: "main",
    ...(runBaseSha !== undefined ? { runBaseSha } : {}),
    onEvent: (e) => events.push(e),
  });
  return { status: result.status, events: JSON.stringify(events) };
}

async function readOut(name = "out"): Promise<string> {
  return await readFile(path.join(repo, name), "utf8");
}

describe("run.base_sha and the runner-set command variables", () => {
  it("gives a token-free command both variables, over inherited values", async () => {
    vi.stubEnv("GIT_NO_REPLACE_OBJECTS", "0");
    vi.stubEnv("MINIFAC_BASE_SHA", "deadbeef");
    const result = await runCommand(
      'printf "%s %s" "$MINIFAC_BASE_SHA" "$GIT_NO_REPLACE_OBJECTS" > out',
      BASE_SHA,
    );
    expect(result.status).toBe("succeeded");
    expect(await readOut()).toBe(`${BASE_SHA} 1`);
  });

  it.each([BASE_SHA, "b".repeat(64)])("renders the token and the variable as %s", async (sha) => {
    const result = await runCommand(
      'printf "%s %s" {{ run.base_sha }} "$MINIFAC_BASE_SHA" > out',
      sha,
    );
    expect(result.status).toBe("succeeded");
    expect(await readOut()).toBe(`${sha} ${sha}`);
  });

  describe.each([
    ["absent", undefined],
    ["empty", ""],
    ["a branch name", "main"],
    ["abbreviated", "a".repeat(39)],
    ["uppercase", "A".repeat(40)],
    ["followed by a newline", `${"a".repeat(40)}\n`],
  ])("a base sha that is %s", (_label, sha) => {
    it("leaves the variable empty", async () => {
      vi.stubEnv("MINIFAC_BASE_SHA", "deadbeef");
      const result = await runCommand('printf "[%s]" "$MINIFAC_BASE_SHA" > out', sha);
      expect(result.status).toBe("succeeded");
      expect(await readOut()).toBe("[]");
    });

    it("fails the node that binds the token, before its command runs", async () => {
      const result = await runCommand("printf ran {{ run.base_sha }} > out", sha);
      expect(result.status).toBe("failed");
      expect(result.events).toContain("run.base_sha: this run has no recorded base commit");
      await expect(readOut()).rejects.toThrow(/ENOENT/);
    });
  });

  it("makes git in a command ignore refs/replace", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "original");
    const original = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "forged");
    git("replace", original, "HEAD");
    // The replacement is live for a git that has not been told to ignore it.
    expect(git("log", "-1", "--format=%s", original)).toBe("forged");

    const result = await runCommand("git log -1 --format=%s {{ run.base_sha }} > out", original);
    expect(result.status).toBe("succeeded");
    expect((await readOut()).trim()).toBe("original");
  });
});
