import { getInlinedInputs } from "../step/inline.js";
import type { Factory, FactoryNode } from "./schema.js";

/**
 * SCARIFW-3628: a path segment `<name>-factory` that is relative to the run's
 * cwd. It starts a word (the start of the text, or after whitespace, a quote,
 * a backtick or one of `=(:,;|&<>`), optionally after `./`, `../`, or the
 * run's cwd as `{{ run.cwd }}`, `$PWD`, `${PWD}` or `$(pwd)` (bare or in double
 * quotes) and a `/`, and ends at a `/` or at the end of the text. An absolute
 * path (`/x/y-factory/`), a path under `.claude/skills/` and one under
 * `{{ run.factory_dir }}` do not start a word there, so they do not match.
 */
const CWD_FACTORY_PATH_RE =
  /(?<![^\s"'`=(:,;|&<>])(?:"?(?:\{\{\s*run\.cwd\s*\}\}|\$PWD|\$\{PWD\}|\$\(pwd\))"?\/|(?:\.\.?\/)+)?[A-Za-z0-9][A-Za-z0-9_.-]*-factory(?=\/|$)/g;

/** One cwd-relative `<name>-factory` path found in a node's text. */
export interface CwdFactoryPath {
  node: string;
  /** Where it was found: `cwd`, `with.<key>`, `with.commands[<i>].run`,
   * `with.commands[<i>].cwd` or `inputs.<key>`. */
  field: string;
  /** The matched text, e.g. `cudrc-factory` or `./setandco-factory`. */
  match: string;
}

/** Every cwd-relative `<name>-factory` path in `text`, each once. */
export function cwdFactoryPathsIn(text: string): string[] {
  return [...new Set(text.match(CWD_FACTORY_PATH_RE) ?? [])];
}

/**
 * The cwd-relative `<name>-factory` paths each resolved node names in its
 * `cwd`, in every string value of its `with` (its prompt and `base` among
 * them), in each command's `run` and `cwd`, and in each of its step inputs
 * (defaults included). Such a path reaches the factory repository's clone
 * under the run's cwd, which a node of the run can write, rather than the
 * pinned checkout.
 */
export function findCwdFactoryPaths(factory: Factory): CwdFactoryPath[] {
  const found: CwdFactoryPath[] = [];
  for (const [node, def] of Object.entries(factory.nodes)) {
    for (const [field, text] of nodeTexts(def)) {
      for (const match of cwdFactoryPathsIn(text)) found.push({ node, field, match });
    }
  }
  return found;
}

function nodeTexts(node: FactoryNode): Array<[string, string]> {
  const texts: Array<[string, string]> = [];
  if (typeof node.cwd === "string") texts.push(["cwd", node.cwd]);
  for (const [key, value] of Object.entries(node.with ?? {})) {
    if (typeof value === "string") texts.push([`with.${key}`, value]);
  }
  const commands = (node.with as { commands?: unknown } | undefined)?.commands;
  if (Array.isArray(commands)) {
    commands.forEach((entry: unknown, i) => {
      if (entry === null || typeof entry !== "object") return;
      const { run, cwd } = entry as { run?: unknown; cwd?: unknown };
      if (typeof run === "string") texts.push([`with.commands[${i}].run`, run]);
      if (typeof cwd === "string") texts.push([`with.commands[${i}].cwd`, cwd]);
    });
  }
  for (const [key, value] of Object.entries(getInlinedInputs(node) ?? {})) {
    if (typeof value === "string") texts.push([`inputs.${key}`, value]);
  }
  return texts;
}
