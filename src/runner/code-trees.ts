// Digests of the directories whose files a `command` node may execute, taken
// before the run's first node and compared before every `command` dispatch.
// See `docs/decisions/0058-Code-Tree-Digests-Before-Command-Nodes.md`.

import { type Stats, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { compareCodeUnits, digestFile } from "./outputs.js";

/** A directory of code to check, and the name a refusal calls it by. */
export interface CodeTree {
  label: string;
  /** Absolute path. */
  root: string;
}

/** One entry as found by `lstat`: a symlink is itself, never its target. */
export type CodeTreeEntry =
  | { kind: "directory" }
  /** `sha256` is null when the file could not be read. */
  | { kind: "file"; size: number; executable: boolean; sha256: string | null }
  | { kind: "symlink"; target: string }
  | { kind: "other" }
  | { kind: "unreadable" };

export interface CodeTreeSnapshot extends CodeTree {
  /** The root with every symlink resolved, or null when it did not resolve. */
  realRoot: string | null;
  /** By path relative to the root, `/`-separated. */
  entries: ReadonlyMap<string, CodeTreeEntry>;
}

/** The first difference {@link verifyCodeTrees} found. */
export interface CodeTreeChange extends CodeTree {
  /** Relative to the root; `.` when the root itself changed. */
  relPath: string;
  /** What the snapshot recorded there, and what is there now. */
  recorded: string;
  found: string;
}

/** Directories that change without anyone changing code: git refreshes its
 * index on a read, and Python writes bytecode beside a module it imports. The
 * `command` and `claude` executors keep Python from reading that bytecode back. */
const SKIPPED_DIRECTORIES = new Set([".git", "__pycache__"]);

/** An entry before its contents are read. */
type Scanned = Exclude<CodeTreeEntry, { kind: "file" }> | Omit<FileEntry, "sha256">;
type FileEntry = Extract<CodeTreeEntry, { kind: "file" }>;

/**
 * Record every file, directory and symlink under `root`. Never throws: a root
 * that is missing, or an entry that cannot be read, is recorded as such, so its
 * appearing later is a difference too.
 */
export function snapshotCodeTree({ label, root }: CodeTree): CodeTreeSnapshot {
  const realRoot = resolveRoot(root);
  const entries = new Map<string, CodeTreeEntry>();
  if (realRoot !== null) {
    for (const [relPath, entry] of scan(realRoot)) {
      entries.set(relPath, withDigest(realRoot, relPath, entry));
    }
  }
  return { label, root, realRoot, entries };
}

/**
 * Compare each tree on disk with its snapshot and return the first difference,
 * or null. Every entry's kind, size, executable bit and link target is compared
 * before any file is read, so a file grown to 1 TB is reported without holding
 * the runner's thread while it is hashed.
 */
export function verifyCodeTrees(snapshots: readonly CodeTreeSnapshot[]): CodeTreeChange | null {
  for (const snapshot of snapshots) {
    const { label, root, realRoot, entries } = snapshot;
    const change = (relPath: string, recorded: string, found: string): CodeTreeChange => ({
      label,
      root,
      relPath,
      recorded,
      found,
    });

    const nowRoot = resolveRoot(root);
    if (nowRoot !== realRoot) return change(".", realRoot ?? "nothing", nowRoot ?? "nothing");
    if (nowRoot === null) continue;

    const now = scan(nowRoot);
    const relPaths = [...new Set([...entries.keys(), ...now.keys()])].sort(compareCodeUnits);
    for (const relPath of relPaths) {
      const was = entries.get(relPath);
      const is = now.get(relPath);
      if (!sameButForContents(was, is)) return change(relPath, describe(was), describe(is));
    }
    for (const [relPath, was] of entries) {
      const is = now.get(relPath);
      if (was.kind !== "file" || is === undefined) continue;
      const read = withDigest(nowRoot, relPath, is);
      if (read.kind === "file" && read.sha256 !== was.sha256) {
        return change(relPath, describe(was), describe(read));
      }
    }
  }
  return null;
}

/** The one line a refusal is reported with. Names from disk are JSON-escaped,
 * so one holding a newline cannot start a line of its own. */
export function describeCodeTreeChange(change: CodeTreeChange): string {
  const { label, root, relPath, recorded, found } = change;
  const at = path.join(root, relPath);
  return `code_tree_changed: ${label} ${escapeName(relPath)}: recorded ${recorded}, found ${found} (path "${escapeName(at)}")`;
}

function escapeName(name: string): string {
  return JSON.stringify(name).slice(1, -1);
}

function resolveRoot(root: string): string | null {
  try {
    return realpathSync(root);
  } catch {
    return null;
  }
}

/** Everything under `root` without reading a file or following a link. */
function scan(root: string): Map<string, Scanned> {
  const found = new Map<string, Scanned>();
  const directories = ["."];
  for (const relDir of directories) {
    let names: string[];
    try {
      names = readdirSync(path.join(root, relDir));
    } catch {
      found.set(relDir, { kind: "unreadable" });
      continue;
    }
    for (const name of names) {
      const relPath = relDir === "." ? name : `${relDir}/${name}`;
      const entry = scanEntry(path.join(root, relPath));
      if (entry.kind === "directory" && SKIPPED_DIRECTORIES.has(name)) continue;
      found.set(relPath, entry);
      if (entry.kind === "directory") directories.push(relPath);
    }
  }
  return found;
}

function scanEntry(full: string): Scanned {
  try {
    const s: Stats = lstatSync(full);
    if (s.isDirectory()) return { kind: "directory" };
    if (s.isSymbolicLink()) return { kind: "symlink", target: readlinkSync(full) };
    if (s.isFile()) return { kind: "file", size: s.size, executable: (s.mode & 0o111) !== 0 };
    return { kind: "other" };
  } catch {
    return { kind: "unreadable" };
  }
}

function withDigest(root: string, relPath: string, entry: Scanned): CodeTreeEntry {
  if (entry.kind !== "file") return entry;
  try {
    return { ...entry, sha256: digestFile(path.join(root, relPath)) };
  } catch {
    return { ...entry, sha256: null };
  }
}

function sameButForContents(was: CodeTreeEntry | undefined, is: Scanned | undefined): boolean {
  if (was === undefined || is === undefined) return false;
  if (was.kind === "file" && is.kind === "file") {
    return was.size === is.size && was.executable === is.executable;
  }
  if (was.kind === "symlink" && is.kind === "symlink") return was.target === is.target;
  return was.kind === is.kind;
}

function describe(entry: CodeTreeEntry | Scanned | undefined): string {
  if (entry === undefined) return "nothing";
  if (entry.kind === "symlink") return `symlink -> ${escapeName(entry.target)}`;
  if (entry.kind !== "file") return entry.kind;
  const kind = `${entry.executable ? "executable " : ""}file`;
  const contents = "sha256" in entry ? `, sha256 ${entry.sha256 ?? "unreadable"}` : "";
  return `${kind} of ${entry.size} bytes${contents}`;
}
