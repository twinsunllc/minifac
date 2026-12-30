import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Brief } from "../brief/loader.js";
import type { ExecutorRegistry } from "../executor/registry.js";
import type {
  EmittedEvent,
  NodeEvent,
  NodeOutcome,
  NodeResult,
  ResolvedNode,
  RunContext,
} from "../executor/types.js";
import type { LoadedFactory } from "../factory/loader.js";
import { describeViolation } from "../factory/output-schema.js";
import {
  type GraphEdge,
  NEXT_OUTPUT,
  ROUTE_WHEN,
  graphEdges,
  normalizeRoutes,
  routeEdgeKey,
} from "../factory/routes.js";
import type { FactoryEdge, FactoryNode, NodeOutputIndex } from "../factory/schema.js";
import { startNodeIds } from "../factory/start-nodes.js";
import {
  conditionMatches,
  edgeWhenKey,
  isValueCondition,
  splitOutputPath,
} from "../factory/value-edges.js";
import type { RunStore, StoredEventKind } from "../storage/run-store.js";
import { minifacHome } from "../worktree/config.js";
import {
  type CodeTree,
  type CodeTreeSnapshot,
  describeCodeTreeChange,
  snapshotCodeTree,
  verifyCodeTrees,
} from "./code-trees.js";
import { markBriefDone } from "./mark-done.js";
import { writeMcpConfig } from "./mcp-config.js";
import { type RunnerMcpServer, startRunnerMcpServer } from "./mcp-server.js";
import { type MissingOutput, buildNudgeMessage } from "./nudge.js";
import { type ValidateOutputsResult, validateDeclaredOutputs } from "./outputs.js";
import type { ExecutionLogEntry, RunResult } from "./result.js";
import {
  type FollowUpState,
  type ResumeState,
  type SplitIntegrationState,
  type SplitState,
  humanAnswerBlock,
  splitContextBlock,
} from "./resume.js";
import {
  type Substitutions,
  TemplateSubstitutionError,
  substitute,
  substituteForShell,
  verifyPriorOutputs,
} from "./substitute.js";

export interface RunOptions {
  registry: ExecutorRegistry;
  /** Called for every event yielded by any node, in order. */
  onEvent?: (entry: EmittedEvent) => void;
  /**
   * Events that open the run's stored event log, written to `store` in order
   * right after the run's row is created (or reopened), before any node runs.
   * They are NOT passed to `onEvent`: the caller already holds them, as
   * `minifac serve` does for a factory's load warnings (ADR 0053), and this
   * is how a daemon restart replays them from the run store.
   */
  preludeEvents?: readonly EmittedEvent[];
  /** Optional brief in scope for this run. */
  brief?: Brief;
  /** Optional run-level cwd. */
  runCwd?: string;
  /** Optional base branch the run's worktree was created from. Resolves the
   * `{{ run.base_branch }}` template token. When the field is absent the
   * token passes through verbatim; when supplied as the empty string the
   * token substitutes the empty string (so executors can detect the
   * "in-place / no base branch" case via their own `with:` validation). */
  runBaseBranch?: string;
  /** Optional commit the run's work is based on, recorded by the caller
   * before any node ran and outside the checkout (SCARIFW-3607). Resolves
   * `{{ run.base_sha }}` and every command's `MINIFAC_BASE_SHA`. A full
   * lowercase hex object id (40 or 64 characters); anything else counts as
   * absent, and then the token fails the node that binds it and the variable
   * is empty. minifac does not persist it: a caller resuming a run passes the
   * value it recorded at the first start. */
  runBaseSha?: string;
  /** Optional absolute path of the pinned factory checkout the embedder
   * materialized: the factory's code at its pinned ref, not a clone under the
   * run's cwd (SCARIFW-3628). A step reads its `gates/` and `bin/` there.
   * Resolves `{{ run.factory_dir }}` and every command's `MINIFAC_FACTORY_DIR`.
   * When absent the token fails the node that binds it and the variable is
   * empty, as with `runBaseSha`; a relative path makes `runFactory` throw
   * before anything runs. Pass the same directory as a `codeTrees` root, so
   * what a step reads through the token is compared before every node.
   * minifac does not persist it: a caller resuming a run passes it again. */
  factoryDir?: string;
  /** Optional persistence backend. */
  store?: RunStore;
  /** Optional pre-generated run id. */
  runId?: string;
  /**
   * The directory each run's outputs tree goes under: `<outputsRoot>/<runId>/<node>/<iteration>/`.
   * Unset, `${MINIFAC_HOME}/outputs`, as before. An embedder whose node processes run as
   * another user, who cannot reach `MINIFAC_HOME`, points it at a directory they can reach,
   * while the rest of the runner's state stays under `MINIFAC_HOME`.
   */
  outputsRoot?: string;
  /** Optional branch name to persist on the runs DB row. */
  branchName?: string;
  /** Optional cancellation signal. */
  abortSignal?: AbortSignal;
  /** When true, the runner SHALL NOT invoke `markBriefDone` on terminal-
   *  success. The runs row is still recorded as `succeeded`. Used by
   *  autorun's wrapper when it plans to own the mark-done call after a
   *  successful auto-merge. Defaults to `false` so manual `minifac run`
   *  callers retain today's behavior. */
  skipMarkDone?: boolean;
  /** Resume this run at a named node instead of at the declared start nodes,
   * with a parked run's results and iteration counts already in scope and a
   * human's answer bound as feedback. See `./resume.ts` and
   * `docs/decisions/0042-Resume-At-Node.md`. */
  resume?: ResumeState;
  /** This run is a follow-up of an earlier one on the same work (red CI,
   * requested changes, an unblock): it starts at the declared start nodes
   * as usual, but `{{ run.follow_up }}` renders `true` and
   * `{{ run.prior_asks }}` the asks the earlier run already had answered,
   * so a gate can tell it was answered before. See
   * `docs/decisions/0043-Follow-Up-And-Resumed-At.md`. */
  followUp?: FollowUpState;
  /** This run is one child of a split. `{{ run.split }}` renders it as JSON
   * and `{{ run.split.<key> }}` its fields; every prompt-bearing dispatch
   * gets a `## Split child (run.split)` block. Does not change the start
   * nodes. See `docs/decisions/0044-Split-Run-Context.md`. */
  split?: SplitState | null;
  /** This run is a split parent resumed for integration.
   * `{{ run.split_integration }}` renders it, and prompts get a
   * `## Split integration (run.split_integration)` block. See ADR 0044. */
  splitIntegration?: SplitIntegrationState | null;
  /** Consulted at each node boundary before a dispatch, once the dispatch is
   * admitted by `max_iterations`: before the run's first dispatch and
   * between nodes, never after a terminal node or an unrecovered failure,
   * and not while more than one dispatch is pending (a fan-out boundary does
   * not park). `"park"` ends the run without dispatching that node, with
   * `status: "parked"` and a `parked` payload; anything else continues. A
   * hook that throws, rejects or outlives `nodeBoundaryTimeoutMs` counts as
   * continue, and the failure is emitted as a `stderr` event. See
   * `docs/decisions/0048-Park-At-Node-Boundary.md`. */
  onNodeBoundary?: (boundary: NodeBoundary) => NodeBoundaryDecision | Promise<NodeBoundaryDecision>;
  /** How long `onNodeBoundary` may take before it counts as continue.
   * Defaults to `DEFAULT_NODE_BOUNDARY_TIMEOUT_MS`. */
  nodeBoundaryTimeoutMs?: number;
  /** Directories whose files a `command` node may execute and no node may
   * change: a factory's own checkout, the skills exposed from it. Recorded
   * before the first dispatch, a resumed run's included, with the pinned
   * library's tree, and compared before every dispatch, whatever the node's
   * executor; a difference fails that node before it starts. The project root
   * is not added for the caller: from the CLI it is the repository the run is
   * changing. See `docs/decisions/0058-Code-Tree-Digests-Before-Command-Nodes.md`
   * and `docs/decisions/0059-Code-Trees-Before-Every-Node-And-Factory-Dir.md`. */
  codeTrees?: readonly CodeTree[];
}

/** The dispatch an `onNodeBoundary` hook is asked about. */
export interface NodeBoundary {
  nodeId: string;
  /** The iteration the dispatch will have if the run continues. */
  iteration: number;
  /** True when no node has been dispatched yet in this run (for a resumed
   * run: since it resumed). */
  first: boolean;
}

export type NodeBoundaryDecision = "continue" | "park";

export const DEFAULT_NODE_BOUNDARY_TIMEOUT_MS = 10_000;

/** A full object id, SHA-1 or SHA-256, as git prints it. */
const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface QueueItem {
  nodeId: string;
  /** True for the single dispatch an ANSWER-resumed run is seeded with. That
   * dispatch is exempt from the node's `max_iterations` (a human answered;
   * the ask is not a cycle) and carries the injected human-answer block.
   * Every dispatch after it — including later iterations of the same node —
   * is ordinary, and so is a pause resume's seed (ADR 0048) unless the run
   * was parked before an answer resume's seed (`ResumeState.resumeSeed`). */
  resumeSeed?: boolean;
  /** The edge that queued this dispatch (ADR 0050), with its traversal count
   * taken when it was traversed, so a second traversal of the same edge
   * before this item dispatches does not change what this one renders.
   * Absent for a start node, and for a resume seed with no `ResumeState.via`. */
  via?: QueueVia;
}

interface QueueVia {
  /** `<from>-><to>:<when>`, the `edgeTraversals` key. */
  key: string;
  traversals: number;
  maxTraversals?: number;
}

class CodeTreeChangedError extends Error {}

/** The caller's trees and the pinned library's, each directory once, under the
 * first label that names it. */
function snapshotCodeTrees(
  loaded: LoadedFactory,
  callerTrees: readonly CodeTree[],
): CodeTreeSnapshot[] {
  const trees = [...callerTrees];
  if (loaded.libraryRoot !== undefined) trees.push({ label: "library", root: loaded.libraryRoot });
  const seen = new Set<string>();
  return trees
    .filter(({ root }) => !seen.has(root) && seen.add(root))
    .map((tree) => snapshotCodeTree(tree));
}

export async function runFactory(loaded: LoadedFactory, options: RunOptions): Promise<RunResult> {
  const { factory, sourceDir, sourcePath } = loaded;
  const { registry, onEvent, brief, runCwd, runBaseBranch, store } = options;
  const baseSubs: Substitutions = {};
  if (brief) baseSubs.brief = brief;
  const resume = options.resume;
  const runScope: NonNullable<Substitutions["run"]> = {};
  if (runCwd !== undefined && runCwd.length > 0) runScope.cwd = runCwd;
  if (runBaseBranch !== undefined) runScope.base_branch = runBaseBranch;
  const runBaseSha = options.runBaseSha;
  if (runBaseSha !== undefined && COMMIT_SHA_RE.test(runBaseSha)) runScope.base_sha = runBaseSha;
  const factoryDir = options.factoryDir;
  if (factoryDir !== undefined && factoryDir.length > 0) {
    // SCARIFW-3628: a relative path would resolve against whatever cwd a
    // command or an agent has, which is the agent-writable clone this token
    // exists to keep gates away from.
    if (!path.isAbsolute(factoryDir)) {
      throw new Error(
        `runFactory: factoryDir must be an absolute path, got ${JSON.stringify(factoryDir)}`,
      );
    }
    runScope.factory_dir = factoryDir;
  }
  // `{{ run.feedback }}` resolves for EVERY run, not only a resumed one: a
  // step that binds it must never hand the model the literal token, and a
  // run nobody answered has the empty answer. Set unconditionally so the
  // run scope always exists for that token; the other `run.*` fields keep
  // their pass-through-when-absent convention (see `substitute.ts`).
  runScope.feedback = resume?.feedback ?? "";
  // A pause resume (ADR 0048) is not an answer: the run continues with the
  // run scope it was parked with, so `run.resumed_at` is the carried value,
  // not the seed's id.
  const pauseResume = resume?.reason === "pause";
  // A park before an answer resume's seed dispatched nothing, so that seed's
  // privileges were never used: the pause resume hands them back (ADR 0048 §4).
  const seedPrivileged = !pauseResume || resume?.resumeSeed === true;
  // Same always-resolves convention for the three tokens ADR 0043 adds.
  // `run.feedback` stays set for the WHOLE resumed run (ADR 0042), so a node
  // re-dispatched downstream of a re-plan seed still sees the answer;
  // `run.resumed_at` is how it tells "I was answered" (resumed_at is its own
  // id) from "an upstream node was re-planned" (resumed_at names that node).
  runScope.resumed_at = pauseResume ? (resume?.resumedAt ?? "") : (resume?.at ?? "");
  runScope.follow_up = options.followUp !== undefined ? "true" : "false";
  runScope.prior_asks = JSON.stringify(options.followUp?.priorAsks ?? []);
  // ADR 0044. Null when absent, so the tokens render `null` / empty.
  runScope.split = options.split ?? null;
  runScope.split_integration = options.splitIntegration ?? null;
  baseSubs.run = runScope;
  const splitBlock = splitContextBlock(runScope.split, runScope.split_integration);

  const runStart = Date.now();
  const runId = options.runId ?? randomUUID();
  const priorResults: NodeResult[] = [];
  const log: ExecutionLogEntry[] = [];
  const outputsRoot = path.join(options.outputsRoot ?? path.join(minifacHome(), "outputs"), runId);

  // Per-node outputs dirs are mkdirp'd ad-hoc when a node dispatches; we
  // mkdirp the per-run root here unconditionally so the run's state tree
  // exists from run start rather than from the first dispatch.
  try {
    await mkdir(outputsRoot, { recursive: true, mode: 0o755 });
  } catch (err) {
    reportStoreError(onEvent, runStart, err);
  }

  // Per-dispatch transport tracking. Populated by the MCP server's
  // `onOutput` callback when a tool call lands. Read by the validator's
  // detail-string composer so `missing_outputs_detail` can name the MCP
  // tool that was available but not called.
  let perDispatchTransports: Map<string, "mcp" | "fs"> | null = null;

  let mcpServer: RunnerMcpServer | null = null;
  /** Set when the MCP server failed to start; replayed into the run's event
   * log once the store is ready so the fallback is visible after the fact. */
  let mcpStartFailure: EmittedEvent | null = null;
  try {
    // The socket lives under `os.tmpdir()`, not `MINIFAC_HOME` — see
    // `mcp-server.ts` for the `sun_path` length rationale (issue #35).
    mcpServer = await startRunnerMcpServer({
      runId,
      onOutput: (nodeId, key) => {
        // Only mark when we're inside the dispatching node; tool calls
        // landing during another node's window are defensive impossibilities
        // because per-node tool registration is torn down at termination.
        if (perDispatchTransports) {
          perDispatchTransports.set(key, "mcp");
        }
      },
    });
  } catch (err) {
    // Surface server-start failures LOUDLY and continue — the v1
    // filesystem-JSON transport is still available as a fallback for
    // every executor (`supportsMcp: false` semantics), but the
    // `mcp__minifac__report_*` tools will be absent from every session in
    // this run, which is easy to misread as "the model didn't call them"
    // (issue #35). So: process stderr, the run's event stream, and (below,
    // once the store is up) the run log.
    const line = `mcp server failed to start: ${(err as Error).message}; falling back to filesystem-JSON transport — mcp__minifac__report_* tools will be absent for this run`;
    mcpStartFailure = {
      nodeId: "__mcp__",
      iteration: 0,
      emittedAt: Date.now() - runStart,
      event: { kind: "stderr", line },
    };
    console.error(`[minifac mcp] ${line}`);
    onEvent?.(mcpStartFailure);
  }
  /** Absolute paths of every `.mcp.json` written during the run; cleaned up
   * at run termination so the per-node outputs dirs are left containing
   * only the model's outputs. */
  const mcpConfigPaths: string[] = [];

  const cleanupRunResources = async (): Promise<void> => {
    if (mcpServer) {
      try {
        await mcpServer.close();
      } catch (err) {
        reportStoreError(onEvent, runStart, err);
      }
      mcpServer = null;
    }
    for (const p of mcpConfigPaths) {
      try {
        await rm(p, { force: true });
      } catch {
        /* already gone */
      }
    }
    mcpConfigPaths.length = 0;
  };

  try {
    if (store) {
      try {
        // A resumed run continues the row it already has. `reopenRun` puts it
        // back to `running` and clears the termination that is no longer its
        // last word; a store without the optional method (the droid's
        // structurally-typed adapter) falls back to `createRun`, which is
        // right there — it resumes under a fresh run id.
        if (resume && typeof store.reopenRun === "function") {
          await store.reopenRun(runId);
        } else {
          await store.createRun({
            id: runId,
            factoryPath: sourcePath,
            factoryName: factory.name,
            briefPath: brief?.sourcePath ?? null,
            change: brief?.frontmatter.change ?? null,
            baseBranch: brief?.frontmatter.base_branch ?? null,
            worktreePath: runCwd ?? null,
            branchName: options.branchName ?? null,
            library: loaded.library ?? null,
            startedAt: runStart,
          });
        }
      } catch (err) {
        reportStoreError(onEvent, runStart, err);
      }
    }

    const appendStoreEvent = async (
      nodeId: string | null,
      iteration: number,
      kind: StoredEventKind,
      payload: unknown,
      emittedAt: number,
    ): Promise<void> => {
      if (!store) return;
      try {
        await store.appendEvent(runId, {
          nodeId,
          iteration,
          kind,
          payload,
          emittedAt,
        });
      } catch (err) {
        reportStoreError(onEvent, runStart, err);
      }
    };

    for (const entry of options.preludeEvents ?? []) {
      await appendStoreEvent(
        entry.nodeId,
        entry.iteration,
        entry.event.kind,
        entry.event,
        entry.emittedAt,
      );
    }

    if (mcpStartFailure) {
      await appendStoreEvent(
        mcpStartFailure.nodeId,
        mcpStartFailure.iteration,
        "stderr",
        mcpStartFailure.event,
        mcpStartFailure.emittedAt,
      );
    }

    const iterations = new Map<string, number>();
    // Keyed `<from>-><to>:<when>`: the format `ParkedRun.edgeTraversals` and
    // `ResumeState.edgeTraversals` carry (ADR 0048). A value edge's `<when>`
    // is `output:<path>=<JSON>` or `output:<path> in <JSON array>`, and a
    // route's is `route` (ADR 0055).
    const edgeKey = (edge: GraphEdge): string => `${edge.from}->${edge.to}:${edgeWhenKey(edge)}`;
    // Declared edges then routes, for resume's key and `via` lookups.
    const allEdges = graphEdges(factory);
    const edgeTraversals = new Map<string, number>();
    for (const id of Object.keys(factory.nodes)) iterations.set(id, 0);

    let budgetHit = false;
    let dispatchedAny = false;

    // Resumed run (ADR 0042): the queue is seeded with the named node alone
    // and the parked run's state is rehydrated, so the resumed node's
    // templates resolve `{{ priorResults.<id>.* }}` exactly as they did and
    // its dispatch is numbered iteration n+1. Every declared start node is
    // deliberately NOT dispatched: the human answered a question about one
    // node, not a request to re-run the graph.
    const queue: QueueItem[] = [];
    let resumeFatal: RunResult | null = null;
    if (resume) {
      if (!factory.nodes[resume.at]) {
        const known = Object.keys(factory.nodes).join(", ") || "none";
        const line =
          `resume_unknown_node: \`--at ${resume.at}\` names no node in factory ` +
          `"${factory.name}" (nodes: ${known}); nothing was dispatched`;
        const entry: EmittedEvent = {
          nodeId: "__resume__",
          iteration: 0,
          emittedAt: Date.now() - runStart,
          event: { kind: "stderr", line },
        };
        onEvent?.(entry);
        await appendStoreEvent(null, 0, "stderr", entry.event, entry.emittedAt);
        resumeFatal = {
          status: "failed",
          reason: "resume_unknown_node",
          log,
          durationMs: Date.now() - runStart,
        };
      } else {
        for (const entry of resume.priorResults) {
          priorResults.push(entry);
          // A result implies its iteration was spent, whatever the supplied
          // counts say. Taking the max of the two means a caller that hands
          // over only `priorResults` still gets correct numbering.
          const seen = iterations.get(entry.nodeId) ?? 0;
          if (entry.iteration > seen) iterations.set(entry.nodeId, entry.iteration);
        }
        for (const [id, spent] of Object.entries(resume.iterations ?? {})) {
          if (!factory.nodes[id]) continue;
          if (!Number.isFinite(spent) || spent < 0) continue;
          const seen = iterations.get(id) ?? 0;
          if (spent > seen) iterations.set(id, Math.trunc(spent));
        }
        // Edge budgets carry over (ADR 0048): a park must not hand a bounded
        // revise loop a fresh budget. Same rehydration rules as iterations.
        const declaredEdges = new Set(allEdges.map(edgeKey));
        for (const [key, used] of Object.entries(resume.edgeTraversals ?? {})) {
          if (!declaredEdges.has(key)) continue;
          if (!Number.isFinite(used) || used < 0) continue;
          edgeTraversals.set(key, Math.trunc(used));
        }
        // The entering edge of a parked dispatch (ADR 0050). The seed itself
        // traverses no edge, so the count is the rehydrated one, unchanged.
        let seedVia: QueueVia | undefined;
        // Only a declared edge INTO the seed counts; anything else is ignored.
        if (resume.via !== undefined) {
          const viaEdge = allEdges.find((e) => edgeKey(e) === resume.via && e.to === resume.at);
          if (viaEdge) {
            seedVia = { key: resume.via, traversals: edgeTraversals.get(resume.via) ?? 0 };
            if (viaEdge.max_traversals !== undefined) {
              seedVia.maxTraversals = viaEdge.max_traversals;
            }
          }
        }
        queue.push({
          nodeId: resume.at,
          resumeSeed: seedPrivileged,
          ...(seedVia ? { via: seedVia } : {}),
        });
        const answered = resume.feedback !== undefined && resume.feedback.length > 0;
        const nextIteration = (iterations.get(resume.at) ?? 0) + 1;
        const exempt = `is exempt from this node's max_iterations${answered ? "; a human answer is injected into its prompt" : ""}`;
        const line = !pauseResume
          ? `resuming at node "${resume.at}" (iteration ${nextIteration}); the seed dispatch traverses no edge and ${exempt}`
          : seedPrivileged
            ? `resuming a parked run at node "${resume.at}" (iteration ${nextIteration}); it was parked before a resume's seed, so the seed dispatch traverses no edge and ${exempt}`
            : `resuming a parked run at node "${resume.at}" (iteration ${nextIteration}); the seed dispatch traverses no edge and is checked against this node's max_iterations like any dispatch`;
        const entry: EmittedEvent = {
          nodeId: resume.at,
          iteration: (iterations.get(resume.at) ?? 0) + 1,
          emittedAt: Date.now() - runStart,
          event: { kind: "runner-action", line },
        };
        onEvent?.(entry);
        await appendStoreEvent(
          resume.at,
          entry.iteration,
          "runner-action",
          entry.event,
          entry.emittedAt,
        );
      }
    } else {
      // See `startNodeIds` in `../factory/start-nodes.ts`: no inbound edge
      // from another node (any `when`), or `start: true`.
      for (const id of startNodeIds(factory)) queue.push({ nodeId: id });
    }

    let result: RunResult | null = resumeFatal;

    // ADR 0058: before any node of this process has run.
    const codeTrees = result === null ? snapshotCodeTrees(loaded, options.codeTrees ?? []) : [];

    const resolveCwd = (
      nodeCwd: string | undefined,
      nodeInputs: Record<string, unknown> | undefined,
      outputsDir: string,
      dispatchSubs: Pick<Substitutions, "node" | "edge">,
    ): string => {
      let effective = nodeCwd;
      if (typeof effective === "string" && effective.length > 0) {
        const localSubs: Substitutions = { ...baseSubs, ...dispatchSubs };
        if (nodeInputs !== undefined) localSubs.inputs = nodeInputs;
        localSubs.run = { ...(baseSubs.run ?? {}), outputsDir };
        effective = substitute(effective, localSubs);
      }
      if (effective !== undefined && effective.length > 0) {
        if (path.isAbsolute(effective)) return effective;
        return path.resolve(sourceDir, effective);
      }
      if (runCwd !== undefined && runCwd.length > 0) return runCwd;
      return sourceDir;
    };

    while (queue.length > 0 && result === null) {
      if (options.abortSignal?.aborted) {
        result = {
          status: "failed",
          reason: "user_quit",
          log,
          durationMs: Date.now() - runStart,
        };
        break;
      }
      const next = queue.shift();
      if (!next) break;
      const { nodeId } = next;
      const node = factory.nodes[nodeId];
      if (!node) continue;

      // The resumed seed is exempt: the run was parked BECAUSE this node
      // escalated, so its budget is typically already spent, and refusing
      // the answer the human just gave would make the whole path useless.
      // The exemption is one dispatch wide — a later iteration of the same
      // node arrives through an edge and is checked normally, right here.
      const isResumeSeed = next.resumeSeed === true;
      const usedIterations = iterations.get(nodeId) ?? 0;
      if (
        !isResumeSeed &&
        node.max_iterations !== undefined &&
        usedIterations >= node.max_iterations
      ) {
        budgetHit = true;
        if (store) {
          try {
            await store.recordNodeEnd(runId, nodeId, usedIterations + 1, {
              status: "skipped",
              at: Date.now(),
            });
          } catch (err) {
            reportStoreError(onEvent, runStart, err);
          }
        }
        continue;
      }

      const executorType = node.executor ?? "";
      const executor = registry.get(executorType);
      if (!executor) {
        result = {
          status: "failed",
          reason: "unknown_executor",
          proximateNodeId: nodeId,
          log,
          durationMs: Date.now() - runStart,
        };
        break;
      }

      const iteration = usedIterations + 1;

      // Node boundary (ADR 0048): the dispatch is admitted; ask the caller
      // whether to park here instead. Only with exactly one dispatch
      // pending — a fan-out boundary cannot be resumed from one seed.
      if (options.onNodeBoundary && queue.length === 0) {
        const outcome = await consultNodeBoundary(
          options.onNodeBoundary,
          { nodeId, iteration, first: !dispatchedAny },
          options.nodeBoundaryTimeoutMs ?? DEFAULT_NODE_BOUNDARY_TIMEOUT_MS,
        );
        if (outcome.error !== undefined) {
          const entry: EmittedEvent = {
            nodeId: "__boundary__",
            iteration: 0,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "stderr",
              line: `node boundary hook failed before "${nodeId}" (iteration ${iteration}): ${outcome.error}; continuing (fail open)`,
            },
          };
          onEvent?.(entry);
          await appendStoreEvent(null, 0, "stderr", entry.event, entry.emittedAt);
        } else if (outcome.decision === "park") {
          const entry: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "runner-action",
              line: `parked before node "${nodeId}" (iteration ${iteration}); it was not dispatched`,
            },
          };
          onEvent?.(entry);
          await appendStoreEvent(nodeId, iteration, "runner-action", entry.event, entry.emittedAt);
          result = {
            status: "parked",
            reason: "parked",
            proximateNodeId: nodeId,
            log,
            durationMs: Date.now() - runStart,
            parked: {
              nodeId,
              iteration,
              pending: [{ nodeId, iteration, ...(next.via ? { via: next.via.key } : {}) }],
              edgeTraversals: Object.fromEntries(edgeTraversals),
              resumeSeed: isResumeSeed,
              ...(next.via ? { via: next.via.key } : {}),
            },
          };
          break;
        }
        // The hook may have taken a while; honour an abort that landed
        // meanwhile exactly as the queue-head check does.
        if (options.abortSignal?.aborted) {
          result = {
            status: "failed",
            reason: "user_quit",
            log,
            durationMs: Date.now() - runStart,
          };
          break;
        }
      }

      dispatchedAny = true;
      iterations.set(nodeId, iteration);

      // Per-node-per-iteration outputs directory. Created mkdirp before
      // dispatch so the executor (and `{{ run.outputs_dir }}` token) can
      // rely on its existence.
      const outputsDir = path.join(outputsRoot, nodeId, String(iteration));
      try {
        await mkdir(outputsDir, { recursive: true, mode: 0o755 });
      } catch (err) {
        reportStoreError(onEvent, runStart, err);
      }

      if (store) {
        try {
          await store.recordNodeStart(runId, nodeId, iteration, Date.now());
        } catch (err) {
          reportStoreError(onEvent, runStart, err);
        }
      }

      const nodeInputs = (node as { __inputs?: unknown }).__inputs;
      const inputsMap =
        nodeInputs !== undefined &&
        nodeInputs !== null &&
        typeof nodeInputs === "object" &&
        !Array.isArray(nodeInputs)
          ? (nodeInputs as Record<string, unknown>)
          : undefined;

      // Build the per-node Substitutions, including outputsDir and the
      // priorResults map (latest entry per nodeId wins).
      const priorMap = new Map<string, NodeResult>();
      for (const entry of priorResults) {
        priorMap.set(entry.nodeId, entry);
      }
      // ADR 0050: this dispatch's iteration and entering edge.
      const dispatchSubs: Pick<Substitutions, "node" | "edge"> = {
        node: { iteration },
        edge: {
          traversals: next.via?.traversals ?? 0,
          max_traversals: next.via?.maxTraversals ?? null,
        },
      };
      const nodeSubs: Substitutions = { ...baseSubs, ...dispatchSubs };
      nodeSubs.run = { ...(baseSubs.run ?? {}), outputsDir };
      if (inputsMap !== undefined) nodeSubs.inputs = inputsMap;
      nodeSubs.priorResults = priorMap;

      let resolvedNode: ResolvedNode = { ...node, id: nodeId };
      // `command` nodes only (ADR 0051): each command's `run` token env and
      // the runner-set variables (SCARIFW-3607), keyed by command id, handed
      // to the executor through the RunContext.
      let commandEnv: Record<string, Record<string, string>> | undefined;
      let nodeCwd = "";
      let substitutionFailed = false;
      try {
        // ADR 0057: every output the executor is about to be handed, not only
        // the ones a token names, because a prompt can send its agent to a
        // path in the prior-results preamble.
        verifyPriorOutputs(priorResults);
        // ADR 0058, widened by ADR 0059 (SCARIFW-3628) from `command` nodes to
        // every dispatch: a `claude` gate reads, and may run, the factory's
        // scripts too, and a node that judges the run must not be handed
        // scripts the run itself rewrote.
        const change = verifyCodeTrees(codeTrees);
        if (change !== null) throw new CodeTreeChangedError(describeCodeTreeChange(change));
        if ((nodeSubs.brief || nodeSubs.run || nodeSubs.inputs) && node.with) {
          const nextWith: Record<string, unknown> = { ...node.with };
          let changed = false;
          if (typeof node.with.prompt === "string") {
            nextWith.prompt = substitute(node.with.prompt, nodeSubs);
            changed = true;
          }
          if (typeof node.with.base === "string") {
            nextWith.base = substitute(node.with.base, nodeSubs);
            changed = true;
          }
          if (node.executor === "command") {
            const rendered = renderCommandWith(node.with, nodeSubs);
            if (rendered !== null) {
              nextWith.commands = rendered.commands;
              if (rendered.resultFile !== undefined) nextWith.result_file = rendered.resultFile;
              commandEnv = rendered.env;
              changed = true;
            }
          }
          if (changed) {
            resolvedNode = { ...resolvedNode, with: nextWith };
          }
        }
        // Inside the try (SCARIFW-3628): a `cwd` binding `{{ run.factory_dir }}`
        // or `{{ run.base_sha }}` on a run without one fails this node, as the
        // same token in the prompt does, rather than rejecting runFactory.
        nodeCwd = resolveCwd(node.cwd, inputsMap, outputsDir, dispatchSubs);
      } catch (err) {
        if (err instanceof TemplateSubstitutionError || err instanceof CodeTreeChangedError) {
          // Surface the error and fail the run cleanly.
          const line =
            err instanceof CodeTreeChangedError
              ? err.message
              : `template substitution error: ${err.message}`;
          const entry: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: { kind: "stderr", line },
          };
          onEvent?.(entry);
          await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
          if (store) {
            try {
              await store.recordNodeEnd(runId, nodeId, iteration, {
                status: "failed",
                outcome: "error",
                at: Date.now(),
              });
            } catch (err2) {
              reportStoreError(onEvent, runStart, err2);
            }
          }
          result = {
            status: "failed",
            reason: "node_failed",
            proximateNodeId: nodeId,
            log,
            durationMs: Date.now() - runStart,
          };
          substitutionFailed = true;
        } else {
          throw err;
        }
      }
      if (substitutionFailed) break;

      // Split run context (ADR 0044): prepended to every prompt-bearing
      // dispatch of a split child or resumed split parent, after substitution
      // and before any human-answer block is appended. Absent otherwise.
      if (splitBlock !== null) {
        const currentWith = resolvedNode.with;
        if (currentWith && typeof currentWith.prompt === "string") {
          resolvedNode = {
            ...resolvedNode,
            with: { ...currentWith, prompt: `${splitBlock}\n\n${currentWith.prompt}` },
          };
        }
      }

      // Resume answer delivery, second channel (ADR 0042). `{{ run.feedback }}`
      // is the first, but the step library that would bind that token lives in
      // another repository, so the answer also rides in as a delimited block
      // the runner appends — ADR 0007's runner-injects precedent. Appended
      // AFTER substitution, so nothing a human wrote is read as a template;
      // and only on the seed, so a second iteration of the same node is not
      // told the answer twice as though it were new.
      if (isResumeSeed && resume?.feedback !== undefined && resume.feedback.length > 0) {
        const currentWith = resolvedNode.with;
        if (currentWith && typeof currentWith.prompt === "string") {
          resolvedNode = {
            ...resolvedNode,
            with: {
              ...currentWith,
              prompt: `${currentWith.prompt}\n\n${humanAnswerBlock(resume.feedback)}`,
            },
          };
        }
      }

      const snapshot: readonly NodeResult[] = Object.freeze(priorResults.slice());

      // MCP integration. Per ADR-0029 D6, the runner consults the executor's
      // `supportsMcp` flag: when true we register per-node MCP tools, emit a
      // per-dispatch `.mcp.json`, and thread its path through `ctx`. When
      // false, none of that happens (the per-run server still runs — other
      // nodes in the same run may use it).
      const mcpInScope = executor.supportsMcp && mcpServer !== null;
      perDispatchTransports = new Map();
      let mcpConfigPath: string | undefined;
      if (mcpInScope && mcpServer) {
        if (node.outputs) {
          mcpServer.registerNodeOutputs(nodeId, outputsDir, node.outputs);
        }
        try {
          mcpConfigPath = await writeMcpConfig({
            outputsDir,
            socketPath: mcpServer.socketPath,
          });
          mcpConfigPaths.push(mcpConfigPath);
        } catch (err) {
          reportStoreError(onEvent, runStart, err);
        }
      }

      // Cross-node session resume. When the node declares `resume: <id>`,
      // resolve the session captured for that node's most recent completed
      // dispatch (`priorMap` already holds latest-per-nodeId) and thread it
      // to the executor. An unresolvable resume fails the dispatch BEFORE
      // spawn: silently starting a fresh session would hand the model an
      // empty context and produce a plausible-looking wrong result. See the
      // `graph-runner` capability's "Cross-node session resume resolution".
      let resumeSessionId: string | undefined;
      let resumeFailure: { reason: string; detail: string } | null = null;
      if (node.resume !== undefined) {
        const target = node.resume;
        const targetResult = priorMap.get(target);
        if (!executor.supportsResume) {
          resumeFailure = {
            reason: "resume_unsupported",
            detail: `node "${nodeId}" declares \`resume: ${target}\` but executor "${executorType}" cannot resume a session`,
          };
        } else if (targetResult === undefined) {
          resumeFailure = {
            reason: "resume_unavailable",
            detail: `no_prior_dispatch: node "${nodeId}" declares \`resume: ${target}\` but "${target}" has not run in this run`,
          };
        } else if (targetResult.session_id === null) {
          resumeFailure = {
            reason: "resume_unavailable",
            detail: `no_session_captured: node "${nodeId}" declares \`resume: ${target}\` but "${target}" iteration ${targetResult.iteration} announced no session`,
          };
        } else {
          resumeSessionId = targetResult.session_id;
        }
      }

      const ctx: RunContext = {
        factory,
        priorResults: snapshot,
        nodeId,
        iteration,
        cwd: nodeCwd,
        outputsDir,
        mcpConfigPath,
        ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
        ...(commandEnv !== undefined ? { commandEnv } : {}),
        ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      };

      const startedAt = Date.now() - runStart;
      let finalStatus: "succeeded" | "failed" | null = null;
      // ADR 0052: what the terminal status means for routing. Taken from the
      // terminal status event; the runner's own failures below are errors.
      let finalOutcome: NodeOutcome | null = null;
      let terminalMeta: unknown = undefined;
      // Session id announced by this dispatch. The CLI emits a
      // `system` / `init` line per TURN (a nudged dispatch emits several),
      // and the line is not necessarily first — so scan every stdout line
      // and keep the last announcement.
      const sessionIdBox: { value: string | null } = { value: null };

      // Nudge-loop state: tracks the runner's in-turn nudge accounting for
      // this dispatch. See `docs/decisions/0028-Node-Outputs-Nudge.md`
      // and the `graph-runner` capability's "Post-execution nudge loop"
      // requirement.
      let nudgesUsed = 0;
      let remainingBudget = node.output_nudge_budget ?? 1;
      let inputClosed = false;
      const stdinWriteErrorBox: { value: string | null } = { value: null };
      const nudgeEligible =
        executor.supportsNudge === true && typeof executor.writeUserMessage === "function";

      type SupportsNudgeExecutor = typeof executor & {
        writeUserMessage(msg: string): Promise<void>;
        closeInput?(): void;
      };
      const nudgeCapable = executor as SupportsNudgeExecutor;

      const ensureInputClosed = (): void => {
        if (inputClosed) return;
        inputClosed = true;
        if (typeof nudgeCapable.closeInput === "function") {
          nudgeCapable.closeInput();
        }
      };

      // Parse a single stdout line for a stream-json `result` event. Returns
      // the (per-turn) sentinel decision, or null when the line is not a
      // `result` event. The `result.result` text is the model's final
      // assistant message for that turn.
      const parseTurnFromStdout = (
        line: string,
      ): { sentinel: "succeeded" | "failed" | null } | null => {
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          return null;
        }
        if (
          !obj ||
          typeof obj !== "object" ||
          (obj as { type?: unknown }).type !== "result" ||
          typeof (obj as { result?: unknown }).result !== "string"
        ) {
          return null;
        }
        const resultText = (obj as { result: string }).result;
        const SENTINEL_LINE = /^MINIFAC_STATUS:[ \t]*(succeeded|failed)\b/m;
        const m = resultText.match(SENTINEL_LINE);
        if (!m) return { sentinel: null };
        return { sentinel: m[1] === "failed" ? "failed" : "succeeded" };
      };

      const buildMissingList = (validation: ValidateOutputsResult): MissingOutput[] => {
        const missing: MissingOutput[] = [];
        if (!node.outputs) return missing;
        for (const key of validation.missing) {
          const def = node.outputs[key];
          if (!def) continue;
          let expectedPath = path.join(outputsDir, `${key}`);
          if (def.type === "value") {
            expectedPath = path.join(outputsDir, `${key}.json`);
          } else if (def.type === "file") {
            const filename = (def as { filename?: string }).filename ?? `${key}.*`;
            expectedPath = path.join(outputsDir, filename);
          } else if (def.type === "directory") {
            expectedPath = path.join(outputsDir, key);
          }
          const detail = validation.detail[key];
          const entry: MissingOutput = {
            key,
            type: def.type,
            expected_path: expectedPath,
          };
          if (detail !== undefined && detail.length > 0) entry.detail = detail;
          missing.push(entry);
        }
        return missing;
      };

      // Decide what to do at a turn boundary (a `result` event). For
      // nudge-capable executors this orchestrates the nudge loop; for
      // others it's a no-op (those executors close their own stdin).
      const handleTurnBoundary = async (turnSentinel: "succeeded" | "failed" | null) => {
        if (inputClosed) return;
        if (!nudgeEligible) return;
        // Sentinel-failed turn: never nudge; close input and let the
        // executor finalize with the sentinel-failed status.
        if (turnSentinel === "failed") {
          ensureInputClosed();
          return;
        }
        // No outputs declared: nothing to validate; close so the
        // executor can finalize.
        if (!node.outputs) {
          ensureInputClosed();
          return;
        }
        // Validate the just-completed turn's outputs.
        const validation = await validateDeclaredOutputs(node, outputsDir, {
          mcpAvailable: mcpInScope,
          mcpReported: perDispatchTransports,
        });
        if (validation.missing.length === 0) {
          ensureInputClosed();
          return;
        }
        if (remainingBudget <= 0) {
          ensureInputClosed();
          return;
        }
        // Nudge.
        const missingList = buildMissingList(validation);
        const nudgeMessage = buildNudgeMessage(missingList);
        const newRemaining = remainingBudget - 1;
        const actionLine = `Required outputs missing, nudging (budget remaining: ${newRemaining})...`;
        const actionEmit: EmittedEvent = {
          nodeId,
          iteration,
          emittedAt: Date.now() - runStart,
          event: { kind: "runner-action", line: actionLine },
        };
        onEvent?.(actionEmit);
        await appendStoreEvent(
          nodeId,
          iteration,
          "runner-action",
          actionEmit.event,
          actionEmit.emittedAt,
        );
        const nudgeEmit: EmittedEvent = {
          nodeId,
          iteration,
          emittedAt: Date.now() - runStart,
          event: { kind: "runner-nudge", message: nudgeMessage },
        };
        onEvent?.(nudgeEmit);
        await appendStoreEvent(
          nodeId,
          iteration,
          "runner-nudge",
          nudgeEmit.event,
          nudgeEmit.emittedAt,
        );
        try {
          await nudgeCapable.writeUserMessage(nudgeMessage);
          nudgesUsed += 1;
          remainingBudget = newRemaining;
        } catch (err) {
          stdinWriteErrorBox.value = err instanceof Error ? err.message : String(err);
          ensureInputClosed();
        }
      };

      // Pre-spawn resume failure: emit the terminal status event and skip
      // the dispatch entirely. Everything downstream (prior-results entry,
      // `recordNodeEnd`, edge traversal) treats it as an ordinary node
      // error: it takes `on_error` edges when the node declares any, and
      // `on_failure` recovery edges otherwise (ADR 0052).
      if (resumeFailure !== null) {
        const failEvent: EmittedEvent = {
          nodeId,
          iteration,
          emittedAt: Date.now() - runStart,
          event: {
            kind: "status",
            status: "failed",
            meta: { reason: resumeFailure.reason, detail: resumeFailure.detail },
            outcome: "error",
          },
        };
        onEvent?.(failEvent);
        await appendStoreEvent(nodeId, iteration, "status", failEvent.event, failEvent.emittedAt);
        const errEvent: EmittedEvent = {
          nodeId,
          iteration,
          emittedAt: Date.now() - runStart,
          event: { kind: "stderr", line: `${resumeFailure.reason}: ${resumeFailure.detail}` },
        };
        onEvent?.(errEvent);
        await appendStoreEvent(nodeId, iteration, "stderr", errEvent.event, errEvent.emittedAt);
        finalStatus = "failed";
        finalOutcome = "error";
        terminalMeta = { reason: resumeFailure.reason, detail: resumeFailure.detail };
      }

      // A pre-spawn resume failure yields no executor events; the terminal
      // status above is the whole dispatch.
      const dispatchEvents: AsyncIterable<NodeEvent> =
        resumeFailure !== null ? EMPTY_EVENTS : executor.run(resolvedNode, ctx);

      let aborted = false;
      for await (const executorEvent of dispatchEvents) {
        if (options.abortSignal?.aborted) {
          aborted = true;
          break;
        }
        // A terminal status is delivered with its outcome always set
        // (ADR 0052), so a consumer never has to derive it from `status`.
        let event = executorEvent;
        if (
          event.kind === "status" &&
          (event.status === "succeeded" || event.status === "failed")
        ) {
          const terminal = event.status;
          const outcome: NodeOutcome =
            terminal === "succeeded" ? "success" : event.outcome === "error" ? "error" : "failure";
          event = { ...event, outcome };
          finalStatus = terminal;
          finalOutcome = outcome;
          terminalMeta = event.meta;
        }
        const emittedAt = Date.now() - runStart;
        const entry: EmittedEvent = {
          nodeId,
          iteration,
          emittedAt,
          event,
        };
        onEvent?.(entry);
        await appendStoreEvent(nodeId, iteration, event.kind, event, emittedAt);

        if (event.kind === "stdout") {
          // Session capture runs on every stdout line, including after the
          // runner has closed stdin — the last announcement in the dispatch
          // wins.
          const announced = parseSessionIdFromStdout(event.line);
          if (announced !== null) sessionIdBox.value = announced;
          if (!inputClosed) {
            const turn = parseTurnFromStdout(event.line);
            if (turn !== null) {
              await handleTurnBoundary(turn.sentinel);
            }
          }
        }
      }
      // Belt-and-suspenders: if the executor's stream ended without our
      // having closed stdin (e.g. the executor self-finalized), this is a
      // no-op; otherwise it prevents a dangling open handle. Skipped on the
      // pre-spawn resume failure path — nothing was spawned, so there is no
      // stdin to close (and the executor instance is shared across nodes).
      if (resumeFailure === null) ensureInputClosed();
      if (aborted) {
        result = {
          status: "failed",
          reason: "user_quit",
          proximateNodeId: nodeId,
          log,
          durationMs: Date.now() - runStart,
        };
        break;
      }

      const endedAt = Date.now() - runStart;

      // The stream ended with no terminal status: no judgment was produced.
      if (finalStatus === null || finalOutcome === null) {
        finalStatus = "failed";
        finalOutcome = "error";
      }

      const logEntry: ExecutionLogEntry = {
        nodeId,
        iteration,
        status: finalStatus,
        outcome: finalOutcome,
        startedAt,
        endedAt,
      };
      log.push(logEntry);

      // De-register the dispatching node's MCP tools immediately after the
      // executor's event stream drains, before validation. A late tool call
      // arriving after this point returns an MCP "unknown tool" error (per
      // ADR-0029's tear-down rules).
      if (mcpInScope && mcpServer && node.outputs) {
        mcpServer.clearNodeOutputs(nodeId);
      }

      // Post-execution outputs validation. Runs whenever the node declared
      // an `outputs:` block, whatever its terminal status (ADR 0041).
      //  - `succeeded`: required outputs are enforced — a missing one
      //    routes through the nudge loop and then overrides the status to
      //    `failed` / `missing_required_output`. The nudge loop's own
      //    scan is not reused: the node could still write after it, and the
      //    digests recorded here must be of what the node finished with
      //    (ADR 0057).
      //  - `failed`: nothing is enforced and the reason is preserved; the
      //    scan only indexes what is present-and-satisfied so a verdict
      //    that routes by failing (revise, CI failed) keeps its structured
      //    payload addressable downstream. An unsatisfied required key is
      //    a stderr warning, not a status change.
      // Either way `NodeResult.outputs` carries the present-and-satisfied
      // index, or null when nothing was declared or nothing landed.
      let outputsForResult: NodeOutputIndex | null = null;
      let resultReason: string | null = extractReason(finalStatus, terminalMeta);
      let validatedIndex: NodeOutputIndex = {};
      if (finalStatus === "failed" && node.outputs) {
        const validation = await validateDeclaredOutputs(node, outputsDir, {
          mcpAvailable: mcpInScope,
          mcpReported: perDispatchTransports,
        });
        validatedIndex = validation.index;
        outputsForResult = Object.keys(validation.index).length > 0 ? validation.index : null;
        if (validation.missing.length > 0) {
          const lines: string[] = [
            `outputs_warning: node "${nodeId}" failed and is missing required outputs: ${validation.missing.join(", ")} (dir: ${outputsDir}); indexed: ${Object.keys(validation.index).join(", ") || "none"}`,
          ];
          for (const key of validation.missing) {
            const d = validation.detail[key];
            if (d) lines.push(`  - ${d}`);
          }
          for (const line of lines) {
            const entry: EmittedEvent = {
              nodeId,
              iteration,
              emittedAt: Date.now() - runStart,
              event: { kind: "stderr", line },
            };
            onEvent?.(entry);
            await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
          }
        }
        // A value that violates its schema is not indexed; on a node that
        // already failed it is a warning and the node keeps its own reason
        // (ADR 0054).
        if (validation.mismatched.length > 0) {
          const lines: string[] = [
            `outputs_warning: node "${nodeId}" failed and has outputs that do not match their schema: ${validation.mismatched.join(", ")} (dir: ${outputsDir})`,
            ...schemaViolationLines(validation),
          ];
          for (const line of lines) {
            const entry: EmittedEvent = {
              nodeId,
              iteration,
              emittedAt: Date.now() - runStart,
              event: { kind: "stderr", line },
            };
            onEvent?.(entry);
            await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
          }
        }
      } else if (finalStatus === "succeeded" && node.outputs) {
        const validation = await validateDeclaredOutputs(node, outputsDir, {
          mcpAvailable: mcpInScope,
          mcpReported: perDispatchTransports,
        });
        validatedIndex = validation.index;
        // What landed is addressable downstream whether or not the
        // override below fires.
        outputsForResult = Object.keys(validation.index).length > 0 ? validation.index : null;
        if (validation.missing.length > 0) {
          // The node claimed success without its declared outputs, after
          // every nudge: no usable judgment, so an error (ADR 0052).
          finalStatus = "failed";
          finalOutcome = "error";
          logEntry.status = finalStatus;
          logEntry.outcome = finalOutcome;
          resultReason = "missing_required_output";
          // Compose the detail map. When a stdin-write failure broke the
          // nudge loop, suffix the detail strings so operators can
          // distinguish stdin failures from genuine output omissions.
          const composedDetail: Record<string, string> = { ...validation.detail };
          const stdinErrMsg = stdinWriteErrorBox.value;
          if (stdinErrMsg !== null) {
            for (const key of validation.missing) {
              const base = composedDetail[key] ?? "";
              const suffix = `nudge stdin write failed: ${stdinErrMsg}`;
              composedDetail[key] = base.length > 0 ? `${base}; ${suffix}` : suffix;
            }
          }
          // Surface the override on stderr so operators see what happened.
          const lines: string[] = [];
          lines.push(
            `missing_required_output: node "${nodeId}" succeeded but is missing required outputs: ${validation.missing.join(", ")} (dir: ${outputsDir})`,
          );
          for (const key of validation.missing) {
            const d = composedDetail[key];
            if (d) lines.push(`  - ${d}`);
          }
          if (nudgesUsed > 0) {
            lines.push(`  - nudges_used: ${nudgesUsed}`);
          }
          for (const line of lines) {
            const entry: EmittedEvent = {
              nodeId,
              iteration,
              emittedAt: Date.now() - runStart,
              event: { kind: "stderr", line },
            };
            onEvent?.(entry);
            await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
          }
          // Re-emit a status event so consumers can observe the override.
          const statusEvent: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "status",
              status: "failed",
              meta: {
                reason: "missing_required_output",
                missing_outputs: validation.missing,
                missing_outputs_detail: composedDetail,
                outputs_dir: outputsDir,
                partial_index: validation.index,
                nudges_used: nudgesUsed,
              },
              outcome: "error",
            },
          };
          onEvent?.(statusEvent);
          await appendStoreEvent(
            nodeId,
            iteration,
            "status",
            statusEvent.event,
            statusEvent.emittedAt,
          );
        } else if (validation.mismatched.length > 0) {
          // The node ran and returned a result, but the result is not the
          // shape its schema declares: a judged failure, not an error, so it
          // routes `on_failure` (ADR 0054). A missing output above wins.
          finalStatus = "failed";
          finalOutcome = "failure";
          logEntry.status = finalStatus;
          logEntry.outcome = finalOutcome;
          const firstKey = validation.mismatched[0] as string;
          const first = validation.violations[firstKey]?.[0];
          resultReason =
            first !== undefined
              ? `output_schema_mismatch: ${describeViolation(firstKey, first)}`
              : "output_schema_mismatch";
          const lines: string[] = [
            `output_schema_mismatch: node "${nodeId}" succeeded but outputs do not match their schema: ${validation.mismatched.join(", ")} (dir: ${outputsDir})`,
            ...schemaViolationLines(validation),
          ];
          for (const line of lines) {
            const entry: EmittedEvent = {
              nodeId,
              iteration,
              emittedAt: Date.now() - runStart,
              event: { kind: "stderr", line },
            };
            onEvent?.(entry);
            await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
          }
          const statusEvent: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "status",
              status: "failed",
              meta: {
                reason: "output_schema_mismatch",
                mismatched_outputs: validation.mismatched,
                schema_errors: validation.violations,
                outputs_dir: outputsDir,
                partial_index: validation.index,
              },
              outcome: "failure",
            },
          };
          onEvent?.(statusEvent);
          await appendStoreEvent(
            nodeId,
            iteration,
            "status",
            statusEvent.event,
            statusEvent.emittedAt,
          );
        }
      }

      priorResults.push({
        nodeId,
        iteration,
        status: finalStatus,
        outcome: finalOutcome,
        reason: resultReason,
        startedAt,
        endedAt,
        outputs: outputsForResult,
        nudges_used: nudgesUsed,
        session_id: sessionIdBox.value,
      });

      // Persist any indexed outputs (including the partial index on override)
      // BEFORE recordNodeEnd so the storage state is consistent.
      if (store && Object.keys(validatedIndex).length > 0) {
        try {
          await store.recordNodeOutputs(runId, nodeId, iteration, validatedIndex);
        } catch (err) {
          reportStoreError(onEvent, runStart, err);
        }
      }

      if (store) {
        try {
          await store.recordNodeEnd(runId, nodeId, iteration, {
            status: finalStatus,
            outcome: finalOutcome,
            sessionId: sessionIdBox.value,
            at: Date.now(),
          });
        } catch (err) {
          reportStoreError(onEvent, runStart, err);
        }
      }

      if (finalStatus === "succeeded" && node.terminal) {
        result = {
          status: "succeeded",
          reason: "terminal_node_succeeded",
          proximateNodeId: nodeId,
          log,
          durationMs: Date.now() - runStart,
        };
        break;
      }

      const outbound = factory.edges.filter((e) => e.from === nodeId);
      // ADR 0052: an error takes the node's `on_error` edges when it declares
      // any, and its `on_failure` edges otherwise (today's routing). Whether
      // one is DECLARED decides, not whether one is traversable, so an
      // exhausted `on_error` budget ends the run rather than falling into a
      // revise loop. A judged failure never takes `on_error`.
      const takeWhen =
        finalOutcome === "success"
          ? "on_success"
          : finalOutcome === "error" && outbound.some((e) => e.when === "on_error")
            ? "on_error"
            : "on_failure";
      // ADR 0055: on a success or a judged failure, the value edges that
      // match the node's indexed outputs replace the outcome's edges; with
      // none matching, the outcome's edges are taken. An error never takes a
      // value edge. A matched edge that is budget-exhausted does not fall
      // back below: the selection is made before budgets are read.
      let selected: GraphEdge[] = outbound.filter((e) => e.when === takeWhen);
      const valueEdges = outbound.filter((e) => isValueCondition(e.when));
      // ADR 0055: `next` > value edges > outcome edges. On a success or a
      // judged failure, a `next` naming one of the node's routes takes that
      // route alone; `null`, absent or unindexed (an off-list `next` failed
      // its schema) falls through. An error ignores `next`.
      const chosen =
        finalOutcome !== "error" ? await readChosenRoute(node.routes, validatedIndex) : undefined;
      if (chosen !== undefined) {
        const edge: GraphEdge = { from: nodeId, to: chosen.to, when: ROUTE_WHEN };
        if (chosen.max_traversals !== undefined) edge.max_traversals = chosen.max_traversals;
        selected = [edge];
      } else if (finalOutcome !== "error" && valueEdges.length > 0) {
        const matched = await matchValueEdges(valueEdges, validatedIndex);
        if (matched.length > 0) {
          selected = matched;
        } else {
          const entry: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "stderr",
              line: `value_edges: node "${nodeId}" matched no value edge; following ${takeWhen} edges`,
            },
          };
          onEvent?.(entry);
          await appendStoreEvent(nodeId, iteration, "stderr", entry.event, entry.emittedAt);
        }
      }
      let traversedAny = false;
      let skippedDueToBudget = false;
      for (const edge of selected) {
        const key = edgeKey(edge);
        const used = edgeTraversals.get(key) ?? 0;
        if (edge.max_traversals !== undefined && used >= edge.max_traversals) {
          skippedDueToBudget = true;
          budgetHit = true;
          continue;
        }

        const succ = factory.nodes[edge.to];
        if (succ?.max_iterations !== undefined) {
          const succUsed = iterations.get(edge.to) ?? 0;
          if (succUsed >= succ.max_iterations) {
            skippedDueToBudget = true;
            budgetHit = true;
            continue;
          }
        }

        edgeTraversals.set(key, used + 1);
        const via: QueueVia = { key, traversals: used + 1 };
        if (edge.max_traversals !== undefined) via.maxTraversals = edge.max_traversals;
        queue.push({ nodeId: edge.to, via });
        traversedAny = true;
        if (edge.when === ROUTE_WHEN) {
          // The run record of a routed hop (SCARIFW-2252, amending ADR 0055).
          const entry: EmittedEvent = {
            nodeId,
            iteration,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "runner-action",
              line: `route: node "${nodeId}" chose "${edge.to}" (chosen_by: ${nodeId})`,
              chosen_by: nodeId,
              to: edge.to,
            },
          };
          onEvent?.(entry);
          await appendStoreEvent(nodeId, iteration, "runner-action", entry.event, entry.emittedAt);
        }
      }

      if (finalStatus === "failed" && !traversedAny) {
        result = {
          status: "failed",
          reason: skippedDueToBudget ? "budget_exhausted" : "node_failed",
          proximateNodeId: nodeId,
          log,
          durationMs: Date.now() - runStart,
        };
        break;
      }
    }

    if (result === null) {
      result = {
        status: "failed",
        reason: budgetHit ? "budget_exhausted" : "graph_drained",
        log,
        durationMs: Date.now() - runStart,
      };
    }

    if (
      result.status === "succeeded" &&
      brief &&
      runCwd !== undefined &&
      runCwd.length > 0 &&
      options.skipMarkDone !== true
    ) {
      const change = brief.frontmatter.change;
      if (typeof change === "string" && change.length > 0) {
        try {
          const markRes = await markBriefDone({ change, runCwd });
          if (markRes.warning) {
            const entry: EmittedEvent = {
              nodeId: "__mark_done__",
              iteration: 0,
              emittedAt: Date.now() - runStart,
              event: { kind: "stderr", line: markRes.warning },
            };
            onEvent?.(entry);
          }
        } catch (err) {
          const entry: EmittedEvent = {
            nodeId: "__mark_done__",
            iteration: 0,
            emittedAt: Date.now() - runStart,
            event: {
              kind: "stderr",
              line: `mark-done: unexpected error: ${(err as Error).message}`,
            },
          };
          onEvent?.(entry);
        }
      }
    }

    if (store) {
      try {
        // Invariant: `finalizeRun` MUST resolve before the caller releases the
        // per-change lockfile. See `worktree-management` capability,
        // "Runner finalizes runs.db status before releasing the per-change
        // lockfile" — the orphan-probe in `auto-mode` relies on it. Callers
        // (e.g. `runBriefAutomated`) hold the lock for the whole life of
        // `runFactory` and unlink in `finally`, so awaiting here is what
        // makes the ordering load-bearing.
        await store.finalizeRun(runId, {
          status: result.status,
          reason: result.reason,
          proximateNodeId: result.proximateNodeId ?? null,
          endedAt: Date.now(),
        });
      } catch (err) {
        reportStoreError(onEvent, runStart, err);
      }
    }

    return result;
  } finally {
    // Tear down the MCP server (closes connections, removes the socket
    // file) and sweep every `.mcp.json` written during the run. The
    // per-node outputs directories themselves are left for
    // `prune --outputs`. Lives in a finally block so an exception thrown
    // mid-run still releases the socket per ADR-0029's lifecycle scenario.
    await cleanupRunResources();
  }
}

/**
 * The value edges whose condition holds on the node's indexed outputs
 * (ADR 0055). Each referenced output is read once from its indexed
 * `<key>.json`; an output that is not indexed (missing, or mismatching its
 * schema) or does not parse matches no edge.
 */
async function matchValueEdges(
  edges: FactoryEdge[],
  index: NodeOutputIndex,
): Promise<FactoryEdge[]> {
  const values = new Map<string, { value: unknown } | null>();
  const matched: FactoryEdge[] = [];
  for (const edge of edges) {
    const when = edge.when;
    if (!isValueCondition(when)) continue;
    const { key } = splitOutputPath(when.output);
    if (!values.has(key)) {
      const entry = index[key];
      let read: { value: unknown } | null = null;
      if (entry !== undefined) {
        try {
          read = { value: JSON.parse(await readFile(entry.path, "utf8")) };
        } catch {
          read = null;
        }
      }
      values.set(key, read);
    }
    const read = values.get(key);
    if (read && conditionMatches(when, read.value)) matched.push(edge);
  }
  return matched;
}

/**
 * The route a routing node's indexed `next` output names (ADR 0055), or
 * undefined when the node has no routes, `next` is not indexed (absent, or
 * failed its schema), does not parse, is `null`, or names no route.
 */
async function readChosenRoute(
  routes: FactoryNode["routes"],
  index: NodeOutputIndex,
): Promise<{ to: string; max_traversals?: number } | undefined> {
  if (routes === undefined) return undefined;
  const entry = index[NEXT_OUTPUT];
  if (entry === undefined) return undefined;
  let next: unknown;
  try {
    next = JSON.parse(await readFile(entry.path, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof next !== "string") return undefined;
  return normalizeRoutes({ routes }).find((r) => r.to === next);
}

/** One stderr line per schema violation, every mismatched output. */
function schemaViolationLines(validation: ValidateOutputsResult): string[] {
  const lines: string[] = [];
  for (const key of validation.mismatched) {
    for (const v of validation.violations[key] ?? []) {
      lines.push(`  - ${describeViolation(key, v)}`);
    }
  }
  return lines;
}

function extractReason(status: "succeeded" | "failed", meta: unknown): string | null {
  if (status !== "failed") return null;
  if (!meta || typeof meta !== "object") return null;
  const m = meta as { reason?: unknown; sentinel?: unknown };
  // Pre-spawn resume failures name themselves; the categorical string IS
  // the reason (there is no sentinel, because nothing ran).
  if (m.reason === "resume_unavailable" || m.reason === "resume_unsupported") {
    return m.reason;
  }
  // The command executor's REASON line, or its generated reason (ADR 0051).
  if (m.reason !== "sentinel_failed" && m.reason !== "command_failed") return null;
  if (typeof m.sentinel !== "string") return null;
  return m.sentinel.replace(/\s+$/, "");
}

/**
 * Render a `command` node's `with:` (ADR 0051): each command's `run` through
 * {@link substituteForShell}, so a token's value reaches the shell as an
 * environment variable, and its `cwd` and the node's `result_file`, which are
 * not shell, through {@link substitute}. Returns `null` when `commands` is not
 * a list; the executor's own validation reports that. Entries that are not
 * objects are passed on untouched for the same reason.
 *
 * Every command's env also carries `MINIFAC_BASE_SHA`, the run's recorded base
 * commit or the empty string, `MINIFAC_FACTORY_DIR`, the pinned factory
 * checkout or the empty string (SCARIFW-3628), and `GIT_NO_REPLACE_OBJECTS=1`,
 * so a `refs/replace/*` object an earlier node made does not change what git
 * reads (SCARIFW-3607). The executor spreads this env over `process.env`, so an
 * inherited value of any of these names does not survive.
 */
function renderCommandWith(
  withValue: Record<string, unknown>,
  subs: Substitutions,
): {
  commands: unknown[];
  resultFile: string | undefined;
  env: Record<string, Record<string, string>>;
} | null {
  if (!Array.isArray(withValue.commands)) return null;
  const runnerEnv = {
    MINIFAC_BASE_SHA: subs.run?.base_sha ?? "",
    MINIFAC_FACTORY_DIR: subs.run?.factory_dir ?? "",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const env: Record<string, Record<string, string>> = {};
  const commands = withValue.commands.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const cmd = { ...(entry as Record<string, unknown>) };
    if (typeof cmd.run === "string") {
      const shell = substituteForShell(cmd.run, subs);
      cmd.run = shell.text;
      if (typeof cmd.id === "string") env[cmd.id] = { ...shell.env, ...runnerEnv };
    }
    if (typeof cmd.cwd === "string") cmd.cwd = substitute(cmd.cwd, subs);
    return cmd;
  });
  const resultFile =
    typeof withValue.result_file === "string" ? substitute(withValue.result_file, subs) : undefined;
  return { commands, resultFile, env };
}

/**
 * Parse one stream-json stdout line for a session announcement. Returns the
 * announced session id, or `null` when the line is not a `system` / `init`
 * event carrying a non-empty string `session_id`.
 *
 * Non-fatal in every failure mode, matching `parseTurnFromStdout`: a
 * non-JSON line, a JSON line of another shape, or a non-string `session_id`
 * is simply not an announcement. The caller keeps the LAST announcement
 * seen — the CLI emits one init line per turn, so a nudged dispatch
 * announces several times (all carrying the same id).
 */
export function parseSessionIdFromStdout(line: string): string | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as { type?: unknown; subtype?: unknown; session_id?: unknown };
  if (o.type !== "system" || o.subtype !== "init") return null;
  if (typeof o.session_id !== "string" || o.session_id.length === 0) return null;
  return o.session_id;
}

/**
 * Call the boundary hook, failing open: a synchronous throw, a rejection or
 * a hook still pending after `timeoutMs` yields `error` and the caller
 * continues. Any resolved value other than `"park"` is continue.
 */
async function consultNodeBoundary(
  hook: (boundary: NodeBoundary) => NodeBoundaryDecision | Promise<NodeBoundaryDecision>,
  boundary: NodeBoundary,
  timeoutMs: number,
): Promise<{ decision: NodeBoundaryDecision; error?: undefined } | { error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    const decision = await Promise.race([Promise.resolve().then(() => hook(boundary)), timeout]);
    return { decision: decision === "park" ? "park" : "continue" };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** No-event iterable for dispatches the runner fails before spawn. */
const EMPTY_EVENTS: AsyncIterable<NodeEvent> = {
  async *[Symbol.asyncIterator]() {
    // intentionally empty
  },
};

function reportStoreError(
  onEvent: ((entry: EmittedEvent) => void) | undefined,
  runStart: number,
  err: unknown,
): void {
  const entry: EmittedEvent = {
    nodeId: "__store__",
    iteration: 0,
    emittedAt: Date.now() - runStart,
    event: {
      kind: "stderr",
      line: `store error: ${(err as Error).message}`,
    },
  };
  onEvent?.(entry);
}
