import { createHash } from "node:crypto";
import {
  type Stats,
  closeSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { type OutputSchemaViolation, validateOutputValue } from "../factory/output-schema.js";
import type {
  FactoryNode,
  NodeOutputEntry,
  NodeOutputIndex,
  NodeOutputType,
  OutputDef,
  OutputDirectoryDef,
  OutputFileDef,
  OutputValueDef,
} from "../factory/schema.js";

export interface ValidateOutputsResult {
  /** Index of outputs that were present (and satisfied — value parses, file
   * found unambiguously, directory non-empty). */
  index: NodeOutputIndex;
  /** Output keys that were declared `required: true` but unsatisfied. */
  missing: string[];
  /** Per-key detail string explaining why an output is unsatisfied. Keys
   * are the same as `missing`. */
  detail: Record<string, string>;
  /** Value output keys that were present and parsed but did not match their
   * declared `schema:` (ADR 0054). Not indexed, and not in `missing`
   * whether or not they are required. */
  mismatched: string[];
  /** Per-key schema violations. Keys are the same as `mismatched`. */
  violations: Record<string, OutputSchemaViolation[]>;
}

interface OutputCheck {
  /** When set, the output was present and the entry is included in the
   * resulting index. */
  entry?: NodeOutputEntry;
  /** When set, the output is considered unsatisfied; for required outputs
   * this turns into a failure. */
  unsatisfied?: string;
  /** When set, the value was present and parsed but violates its schema. */
  mismatch?: OutputSchemaViolation[];
}

export interface ValidateDeclaredOutputsOptions {
  /** True when the dispatching executor's `supportsMcp` was true and the
   * runner's per-run MCP server was in scope. Used to enrich the
   * `missing_outputs_detail` strings for absent `value` outputs. */
  mcpAvailable?: boolean;
  /** Optional map of outputs reported via MCP during the dispatch. Keys
   * present here landed via tool call; absent keys never reported via MCP
   * (they may still have landed via the filesystem fallback). */
  mcpReported?: ReadonlyMap<string, "mcp" | "fs"> | null;
}

export async function validateDeclaredOutputs(
  node: FactoryNode,
  outputsDir: string,
  options: ValidateDeclaredOutputsOptions = {},
): Promise<ValidateOutputsResult> {
  const index: NodeOutputIndex = {};
  const missing: string[] = [];
  const detail: Record<string, string> = {};
  const mismatched: string[] = [];
  const violations: Record<string, OutputSchemaViolation[]> = {};
  const mcpAvailable = options.mcpAvailable === true;
  const mcpReported = options.mcpReported ?? null;

  const outputs = node.outputs;
  if (!outputs) return { index, missing, detail, mismatched, violations };

  for (const [key, defRaw] of Object.entries(outputs)) {
    const def = defRaw as OutputDef;
    const check = await checkOne(key, def, outputsDir);
    if (check.entry) {
      index[key] = check.entry;
    }
    if (check.mismatch !== undefined) {
      mismatched.push(key);
      violations[key] = check.mismatch;
    }
    if (check.unsatisfied !== undefined && def.required) {
      missing.push(key);
      // For absent `value` outputs with MCP in scope, enrich the detail
      // string so the operator sees both the un-called tool and the
      // absent fallback file. Per the `graph-runner` capability's
      // "missing_outputs_detail" requirement.
      const baseDetail = check.unsatisfied;
      if (def.type === "value" && mcpAvailable && (mcpReported === null || !mcpReported.has(key))) {
        detail[key] =
          `${baseDetail} (MCP tool mcp__minifac__report_${key} was available but not called; no fallback file at ${key}.json either)`;
      } else {
        detail[key] = baseDetail;
      }
    }
  }

  return { index, missing, detail, mismatched, violations };
}

async function checkOne(key: string, def: OutputDef, outputsDir: string): Promise<OutputCheck> {
  if (def.type === "value") {
    return checkValue(key, def, outputsDir);
  }
  if (def.type === "file") {
    return checkFile(key, def, outputsDir);
  }
  return checkDirectory(key, def, outputsDir);
}

async function checkValue(
  key: string,
  def: OutputValueDef,
  outputsDir: string,
): Promise<OutputCheck> {
  const filePath = path.join(outputsDir, `${key}.json`);
  let s: Awaited<ReturnType<typeof stat>>;
  try {
    s = await stat(filePath);
  } catch {
    return { unsatisfied: `value output "${key}" not found at ${filePath}` };
  }
  if (!s.isFile()) {
    return { unsatisfied: `value output "${key}" expected a file at ${filePath}` };
  }
  let contents: Buffer;
  try {
    contents = await readFile(filePath);
  } catch (err) {
    return {
      unsatisfied: `value output "${key}" failed to read at ${filePath}: ${(err as Error).message}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.toString("utf8"));
  } catch (err) {
    return {
      unsatisfied: `value output "${key}" failed to parse as JSON at ${filePath}: ${(err as Error).message}`,
    };
  }
  if (def.schema !== undefined) {
    const violations = validateOutputValue(def.schema as object | boolean, parsed);
    if (violations.length > 0) return { mismatch: violations };
  }
  return {
    entry: {
      type: "value",
      path: filePath,
      size: s.size,
      mtime: s.mtimeMs,
      // The bytes that were parsed, not a second read of the file.
      sha256: sha256Hex(contents),
    },
  };
}

async function checkFile(
  key: string,
  def: OutputFileDef,
  outputsDir: string,
): Promise<OutputCheck> {
  if (def.filename !== undefined) {
    const filePath = path.join(outputsDir, def.filename);
    let s: Awaited<ReturnType<typeof stat>>;
    try {
      s = await stat(filePath);
    } catch {
      return { unsatisfied: `file output "${key}" not found at ${filePath}` };
    }
    if (!s.isFile()) {
      return { unsatisfied: `file output "${key}" expected a file at ${filePath}` };
    }
    return digestedEntry(key, { type: "file", path: filePath, size: s.size, mtime: s.mtimeMs });
  }
  // No filename → glob `<key>.*`
  let entries: string[];
  try {
    entries = await readdir(outputsDir);
  } catch {
    return { unsatisfied: `file output "${key}" not found (no files in ${outputsDir})` };
  }
  const prefix = `${key}.`;
  const matches = entries.filter((e) => e.startsWith(prefix) && e.length > prefix.length);
  if (matches.length === 0) {
    return {
      unsatisfied: `file output "${key}" not found (no match for ${prefix}* in ${outputsDir})`,
    };
  }
  if (matches.length > 1) {
    return {
      unsatisfied: `file output "${key}" ambiguous: matched ${matches.length} files: ${matches.join(", ")}`,
    };
  }
  const filename = matches[0] as string;
  const filePath = path.join(outputsDir, filename);
  let s: Awaited<ReturnType<typeof stat>>;
  try {
    s = await stat(filePath);
  } catch (err) {
    return {
      unsatisfied: `file output "${key}" stat failed at ${filePath}: ${(err as Error).message}`,
    };
  }
  if (!s.isFile()) {
    return {
      unsatisfied: `file output "${key}" matched non-file entry at ${filePath}`,
    };
  }
  return digestedEntry(key, { type: "file", path: filePath, size: s.size, mtime: s.mtimeMs });
}

async function checkDirectory(
  key: string,
  _def: OutputDirectoryDef,
  outputsDir: string,
): Promise<OutputCheck> {
  const dirPath = path.join(outputsDir, key);
  let s: Awaited<ReturnType<typeof stat>>;
  try {
    s = await stat(dirPath);
  } catch {
    return { unsatisfied: `directory output "${key}" not found at ${dirPath}` };
  }
  if (!s.isDirectory()) {
    return {
      unsatisfied: `directory output "${key}" expected a directory at ${dirPath}`,
    };
  }
  let scan: OutputScan;
  try {
    scan = scanOutput("directory", dirPath);
  } catch (err) {
    return {
      unsatisfied: `directory output "${key}" failed to read at ${dirPath}: ${(err as Error).message}`,
    };
  }
  if (scan.fileCount === 0) {
    return { unsatisfied: `directory output "${key}" exists but is empty at ${dirPath}` };
  }
  return digestedEntry(
    key,
    { type: "directory", path: dirPath, size: scan.size, mtime: scan.latestMtime },
    scan,
  );
}

/** The entry with its digest. An output that cannot be read cannot be
 * verified later either, so it is unsatisfied rather than indexed without
 * one. */
function digestedEntry(key: string, entry: NodeOutputEntry, scan?: OutputScan): OutputCheck {
  try {
    const { digest } = scan ?? scanOutput(entry.type, entry.path);
    return { entry: { ...entry, sha256: digest() } };
  } catch (err) {
    return {
      unsatisfied: `${entry.type} output "${key}" failed to read at ${entry.path}: ${(err as Error).message}`,
    };
  }
}

/** Hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** What a stat of an output shows, before any of its contents are read. */
export interface OutputScan {
  /** Bytes in the file, or in every regular file a directory's digest covers. */
  size: number;
  fileCount: number;
  latestMtime: number;
  /** Read the contents and return the digest {@link digestOutput} describes. */
  digest: () => string;
}

/**
 * Stat an output without reading it, so a caller can compare `size` first:
 * hashing runs on the runner's own thread, and an output replaced by a sparse
 * 1 TB file would hold it for as long as that takes to read. Throws when the
 * output is missing, unreadable, or no longer a regular file / directory.
 */
export function scanOutput(type: NodeOutputType, target: string): OutputScan {
  if (type === "directory") return scanDirectory(target);
  const s = statSync(target);
  // Opening a fifo would block, and no other kind has contents to compare.
  if (!s.isFile()) throw new Error(`not a regular file: ${target}`);
  return {
    size: s.size,
    fileCount: 1,
    latestMtime: s.mtimeMs,
    digest: () => digestFile(target),
  };
}

/**
 * The content digest of an output on disk (ADR 0057), as recorded in
 * `NodeOutputEntry.sha256`. Throws as {@link scanOutput} does.
 *
 * - `value`, `file`: hex SHA-256 of the file's bytes.
 * - `directory`: hex SHA-256 over one line per entry at any depth, sorted by
 *   relative path (`/`-separated, compared by UTF-16 code unit):
 *   - a regular file: `<relpath>\0<sha256 of its bytes>\n`;
 *   - a symlink: `<relpath>\0link:<sha256 of its target string>:<sha256 of the
 *     file it resolves to, or "-">\n`. One that resolves to a directory is
 *     also descended, its entries listed under the link's path;
 *   - any other non-directory: `<relpath>\0other\n`.
 *
 *   Names are walked in sorted order and each directory is listed once, at the
 *   first path that reaches it, so a link cycle ends.
 *
 * Synchronous because `substitute` is.
 */
export function digestOutput(type: NodeOutputType, target: string): string {
  return scanOutput(type, target).digest();
}

/** `readdirSync`'s own `recursive` is not used: whether it follows a link to a
 * directory is undocumented and differs between Node versions. */
function scanDirectory(target: string): OutputScan {
  const lines: Array<{ relPath: string; content: () => string }> = [];
  const listed = new Set<string>();
  let size = 0;
  let fileCount = 0;
  let latestMtime = 0;

  const addFile = (s: Stats): void => {
    size += s.size;
    fileCount += 1;
    if (s.mtimeMs > latestMtime) latestMtime = s.mtimeMs;
  };
  const list = (dir: string, prefix: string): void => {
    const real = realpathSync(dir);
    if (listed.has(real)) return;
    listed.add(real);
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(entry.parentPath, entry.name);
      const relPath = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        list(full, `${relPath}/`);
      } else if (entry.isSymbolicLink()) {
        const link = `link:${sha256Hex(readlinkSync(full))}`;
        const s = statLinked(full);
        if (s?.isFile()) {
          addFile(s);
          lines.push({ relPath, content: () => `${link}:${digestFile(full)}` });
        } else {
          lines.push({ relPath, content: () => `${link}:-` });
          if (s?.isDirectory()) list(full, `${relPath}/`);
        }
      } else if (entry.isFile()) {
        addFile(statSync(full));
        lines.push({ relPath, content: () => digestFile(full) });
      } else {
        lines.push({ relPath, content: () => "other" });
      }
    }
  };
  list(target, "");

  lines.sort((a, b) => compareCodeUnits(a.relPath, b.relPath));
  return {
    size,
    fileCount,
    latestMtime,
    digest: () => sha256Hex(lines.map((l) => `${l.relPath}\0${l.content()}\n`).join("")),
  };
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What a symlink resolves to, or null when it dangles. */
function statLinked(link: string): Stats | null {
  try {
    return statSync(link);
  } catch {
    return null;
  }
}

const DIGEST_CHUNK = 1024 * 1024;

/** Hex SHA-256 of a regular file, read in chunks: an output may be large. */
export function digestFile(filePath: string): string {
  const s = statSync(filePath);
  // Opening a fifo would block, and no other kind has contents to compare.
  if (!s.isFile()) throw new Error(`not a regular file: ${filePath}`);
  if (s.size <= DIGEST_CHUNK) return sha256Hex(readFileSync(filePath));
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(DIGEST_CHUNK);
  const fd = openSync(filePath, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) {
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export async function listDirectoryFiles(
  dir: string,
): Promise<Array<{ relativePath: string; size: number }>> {
  const out: Array<{ relativePath: string; size: number }> = [];
  async function recurse(current: string, rel: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const full = path.join(current, name);
      const relPath = rel ? path.join(rel, name) : name;
      let s: Awaited<ReturnType<typeof stat>>;
      try {
        s = await stat(full);
      } catch {
        continue;
      }
      if (s.isDirectory()) {
        await recurse(full, relPath);
      } else if (s.isFile()) {
        out.push({ relativePath: relPath, size: s.size });
      }
    }
  }
  await recurse(dir, "");
  return out;
}
