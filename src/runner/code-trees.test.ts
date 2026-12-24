import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeCodeTreeChange, snapshotCodeTree, verifyCodeTrees } from "./code-trees.js";
import { sha256Hex } from "./outputs.js";

const GATE = "echo original\n";

let dir: string;
let root: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "minifac-code-trees-")));
  root = path.join(dir, "tree");
  mkdirSync(path.join(root, "bin", "__pycache__"), { recursive: true });
  mkdirSync(path.join(root, ".git"));
  writeFileSync(path.join(root, "bin", "gate.sh"), GATE);
  writeFileSync(path.join(root, "bin", "mod.py"), "x = 1\n");
  writeFileSync(path.join(root, "bin", "__pycache__", "mod.pyc"), "bytecode");
  writeFileSync(path.join(root, ".git", "index"), "index");
  symlinkSync("bin/gate.sh", path.join(root, "gate"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = (...parts: string[]) => path.join(root, ...parts);

/** Snapshot the tree, make the change, and return what the check finds. */
function changeAfter(change: () => void) {
  const snapshot = snapshotCodeTree({ label: "factory", root });
  change();
  return verifyCodeTrees([snapshot]);
}

describe("snapshotCodeTree", () => {
  it("records each entry as lstat sees it, and nothing under .git or __pycache__", () => {
    const { realRoot, entries } = snapshotCodeTree({ label: "factory", root });
    expect(realRoot).toBe(root);
    expect(Object.fromEntries(entries)).toEqual({
      bin: { kind: "directory" },
      "bin/gate.sh": {
        kind: "file",
        size: GATE.length,
        executable: false,
        sha256: sha256Hex(GATE),
      },
      "bin/mod.py": { kind: "file", size: 6, executable: false, sha256: sha256Hex("x = 1\n") },
      gate: { kind: "symlink", target: "bin/gate.sh" },
    });
  });
});

describe("verifyCodeTrees", () => {
  it("finds nothing in an unchanged tree", () => {
    expect(changeAfter(() => {})).toBeNull();
    expect(verifyCodeTrees([])).toBeNull();
  });

  it.each<[string, string, () => void]>([
    ["a file edited", "bin/gate.sh", () => writeFileSync(at("bin", "gate.sh"), "echo tampered!\n")],
    ["a file added", "bin/new.sh", () => writeFileSync(at("bin", "new.sh"), "")],
    ["a directory added", "bin/new", () => mkdirSync(at("bin", "new"))],
    ["a file removed", "bin/gate.sh", () => unlinkSync(at("bin", "gate.sh"))],
    ["a file renamed", "bin/gate.sh", () => renameSync(at("bin", "gate.sh"), at("bin", "z.sh"))],
    ["a file made executable", "bin/gate.sh", () => chmodSync(at("bin", "gate.sh"), 0o755)],
    [
      "a symlink retargeted",
      "gate",
      () => {
        unlinkSync(at("gate"));
        symlinkSync("bin/mod.py", at("gate"));
      },
    ],
    [
      "a file replaced by a symlink to the same contents",
      "bin/gate.sh",
      () => {
        renameSync(at("bin", "gate.sh"), path.join(dir, "gate.sh"));
        symlinkSync(path.join(dir, "gate.sh"), at("bin", "gate.sh"));
      },
    ],
    [
      "a directory replaced by a symlink to the same contents",
      "bin",
      () => {
        renameSync(at("bin"), path.join(dir, "bin"));
        symlinkSync(path.join(dir, "bin"), at("bin"));
      },
    ],
    [
      "a skipped directory replaced by a symlink",
      "bin/__pycache__",
      () => {
        renameSync(at("bin", "__pycache__"), path.join(dir, "cache"));
        symlinkSync(path.join(dir, "cache"), at("bin", "__pycache__"));
      },
    ],
    [
      "the root replaced by a symlink to a copy",
      ".",
      () => {
        renameSync(root, path.join(dir, "copy"));
        symlinkSync(path.join(dir, "copy"), root);
      },
    ],
    ["the root removed", ".", () => rmSync(root, { recursive: true })],
  ])("reports %s", (_name, relPath, change) => {
    expect(changeAfter(change)).toMatchObject({ label: "factory", root, relPath });
  });

  it("reports an edit that keeps the size and the mtime", () => {
    const file = at("bin", "gate.sh");
    const change = changeAfter(() => {
      const { atime, mtime } = lstatSync(file);
      writeFileSync(file, "echo tampered\n");
      utimesSync(file, atime, mtime);
    });
    expect(readFileSync(file, "utf8")).toHaveLength(GATE.length);
    expect(change).toEqual({
      label: "factory",
      root,
      relPath: "bin/gate.sh",
      recorded: `file of ${GATE.length} bytes, sha256 ${sha256Hex(GATE)}`,
      found: `file of ${GATE.length} bytes, sha256 ${sha256Hex("echo tampered\n")}`,
    });
  });

  it("reports a changed size before hashing any file", () => {
    // gate.sh sorts first, and only its hash shows it changed.
    const change = changeAfter(() => {
      writeFileSync(at("bin", "gate.sh"), "echo tampered\n");
      truncateSync(at("bin", "mod.py"), 1024 ** 2);
    });
    expect(change).toMatchObject({
      relPath: "bin/mod.py",
      found: `file of ${1024 ** 2} bytes`,
    });
  });

  it("ignores what git and Python write", () => {
    const change = changeAfter(() => {
      writeFileSync(at(".git", "index"), "refreshed");
      writeFileSync(at("bin", "__pycache__", "mod.pyc"), "other");
      mkdirSync(at("__pycache__"));
      writeFileSync(at("__pycache__", "new.pyc"), "new");
    });
    expect(change).toBeNull();
  });

  it("reports a root that was missing and has appeared", () => {
    const absent = path.join(dir, "absent");
    const snapshot = snapshotCodeTree({ label: "skills", root: absent });
    expect(verifyCodeTrees([snapshot])).toBeNull();
    cpSync(root, absent, { recursive: true });
    expect(verifyCodeTrees([snapshot])).toMatchObject({
      label: "skills",
      relPath: ".",
      recorded: "nothing",
      found: absent,
    });
  });

  // Root reads a mode-000 file, so there is nothing to see there.
  it.skipIf(process.getuid?.() === 0)("holds an unreadable file to what was recorded", () => {
    const file = at("bin", "gate.sh");
    chmodSync(file, 0o000);
    const snapshot = snapshotCodeTree({ label: "factory", root });
    expect(verifyCodeTrees([snapshot])).toBeNull();
    chmodSync(file, 0o644);
    expect(verifyCodeTrees([snapshot])).toMatchObject({ relPath: "bin/gate.sh" });
  });

  it("checks every tree and names the one that changed", () => {
    const other = path.join(dir, "other");
    mkdirSync(other);
    const snapshots = [
      snapshotCodeTree({ label: "factory", root }),
      snapshotCodeTree({ label: "library", root: other }),
    ];
    writeFileSync(path.join(other, "step.sh"), "");
    expect(verifyCodeTrees(snapshots)).toMatchObject({ label: "library", relPath: "step.sh" });
  });
});

describe("describeCodeTreeChange", () => {
  it("is one line, whatever a name on disk holds", () => {
    const change = changeAfter(() => symlinkSync("to\nhere", at("bin", "a\nb")));
    expect(change).not.toBeNull();
    if (change === null) return;
    expect(describeCodeTreeChange(change)).toBe(
      `code_tree_changed: factory bin/a\\nb: recorded nothing, found symlink -> to\\nhere (path "${root}/bin/a\\nb")`,
    );
  });
});
