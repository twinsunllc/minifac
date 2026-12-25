import type { Factory, FactoryNode, NodeOutputIndex } from "../factory/schema.js";

/**
 * How a node dispatch ended (ADR 0052). `success` and `failure` are the
 * node's own judgment; `error` means the executor could not produce one
 * (crash, timeout, API or rate-limit failure, unparseable result, invalid
 * configuration). An `error` routes on `on_error` edges when the node
 * declares any, and on `on_failure` edges otherwise.
 */
export type NodeOutcome = "success" | "failure" | "error";

export type NodeEvent =
  | { kind: "stdout"; line: string }
  | { kind: "stderr"; line: string }
  | {
      kind: "status";
      status: "started" | "succeeded" | "failed";
      meta?: unknown;
      /** Set to `error` on a `failed` status when the executor could not
       * produce a judgment (ADR 0052). Absent means `success` for
       * `succeeded` and `failure` for `failed`. The runner sets it on every
       * terminal status event it delivers, its own and the executor's. */
      outcome?: NodeOutcome;
    }
  // Runner-originated event: a one-line operator-visible narration of an
  // intervention the runner is performing on the executor's behalf
  // (e.g. nudging a missing-output protocol mistake). The event rides the
  // executor's event stream so downstream consumers see one ordered
  // timeline; the runner is the source, not the executor.
  // A routed hop (ADR 0055) also carries `chosen_by` (the routing node) and
  // `to` (the route it took), so tooling can read a run's path.
  | { kind: "runner-action"; line: string; chosen_by?: string; to?: string }
  // Runner-originated event: a synthetic user-message string the runner
  // is about to write to the executor's stdin (e.g. a nudge message).
  // Exposed on the event stream so observers see the same payload the
  // model receives.
  | { kind: "runner-nudge"; message: string };

/**
 * One entry per completed node execution. The runner accumulates these in
 * `priorResults` and threads them into each scheduled node's RunContext.
 * See `docs/decisions/0014-Structured-Prior-Results.md` and
 * `docs/decisions/0027-Node-Outputs.md`.
 */
export interface NodeResult {
  nodeId: string;
  iteration: number;
  status: "succeeded" | "failed";
  /** The dispatch's outcome (ADR 0052): `success`, a judged `failure`, or an
   * `error` where no judgment was produced. The runner always sets it;
   * optional so a caller that builds NodeResults itself (a resume) still
   * type-checks, and absent reads as `status`'s outcome. */
  outcome?: NodeOutcome;
  reason: string | null;
  startedAt: number;
  endedAt: number;
  outputs: NodeOutputIndex | null;
  /** Count of in-turn nudge messages the runner wrote to the executor's
   * stdin during this node iteration (per the `graph-runner` capability's
   * "Post-execution nudge loop" requirement). `0` for nodes that never
   * entered the nudge loop (sentinel-failed, outputs-valid-first-try,
   * no `outputs:` declared, budget zero, non-nudge-capable executor).
   * Only incremented on successful stdin write — a failed write does
   * not consume a nudge because the model never received it. */
  nudges_used: number;
  /** The executor session id announced by this dispatch (per the
   * `graph-runner` capability's "Per-dispatch session id capture"
   * requirement), or `null` when the dispatch announced none — including
   * dispatches the runner failed before spawn. Two entries may legitimately
   * carry the same id when one node resumed another's conversation. */
  session_id: string | null;
}

/**
 * One event emitted by a node executor, tagged with the emitting node and
 * its iteration. Used as the argument shape for the runner's `onEvent`
 * streaming callback and for raw event persistence in the Runs-DB. NOT
 * accumulated into per-node prompts — that's `priorResults`.
 */
export interface EmittedEvent {
  nodeId: string;
  iteration: number;
  emittedAt: number;
  event: NodeEvent;
}

export interface RunContext {
  factory: Factory;
  priorResults: readonly NodeResult[];
  nodeId: string;
  iteration: number;
  cwd: string;
  /** Absolute path to the per-node-per-iteration outputs directory. The
   * runner creates this directory (mkdirp) before invoking the executor. */
  outputsDir: string;
  /** Absolute path to the per-dispatch `.mcp.json` config file emitted by
   * the runner when the executor's `supportsMcp` is `true` and the run's
   * MCP server is in scope. Executors that speak MCP forward this to their
   * CLI's `--mcp-config` argument. Empty / undefined when the runner has
   * not emitted a config (e.g. unit-test invocations outside the runner,
   * or executors with `supportsMcp: false`). */
  mcpConfigPath?: string;
  /** The session id this dispatch should continue, resolved by the runner
   * from the node's `resume: <node-id>` declaration (per the `graph-runner`
   * capability's "Cross-node session resume resolution" requirement).
   * Absent for nodes that declare no `resume:`; executors that speak
   * sessions forward it to their CLI's resume argument. */
  resumeSessionId?: string;
  /** Per-command environment for the `command` executor, keyed by command
   * id: the `MINIFAC_TOKEN_<n>` values the runner's shell-safe substitution
   * of that command's `run` refers to (ADR 0051), plus `MINIFAC_BASE_SHA` and
   * `GIT_NO_REPLACE_OBJECTS` (SCARIFW-3607) and `MINIFAC_FACTORY_DIR`
   * (SCARIFW-3628). Absent for every other executor. */
  commandEnv?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The run's cancellation signal (`RunOptions.abortSignal`), when it has
   * one. The runner itself checks it only between events; an executor that
   * can sit silent for a long time (the `command` executor) listens to it so
   * a cancel reaches its running child. */
  abortSignal?: AbortSignal;
}

export type ResolvedNode = FactoryNode & { id: string };

export interface NodeExecutor {
  readonly type: string;
  /** Whether the executor's underlying runtime can connect to an MCP server
   * and invoke its tools. When `true`, the runner registers per-node MCP
   * tools for declared `type: "value"` outputs, emits a per-dispatch
   * `.mcp.json`, and threads its path through `ctx.mcpConfigPath`. When
   * `false`, all of the above are skipped and the executor falls back to
   * the filesystem-JSON transport for `value` outputs. See ADR-0029 and
   * the `node-executor` capability's "Executor `supportsMcp` capability
   * flag" requirement. */
  readonly supportsMcp: boolean;
  /** Whether the executor's underlying runtime can accept post-`result`
   * user messages on stdin (i.e. the runner can write an additional
   * stream-json user-message event after a `result` event lands and the
   * executor will produce a new turn of events). When `true`, the runner
   * enters the post-execution nudge loop on missing-required-output
   * detection (per ADR-0028 and the `graph-runner` capability's
   * "Post-execution nudge loop" requirement). When `false`, the runner
   * skips the loop entirely; the schema-accepted `output_nudge_budget`
   * has no runtime effect on those executors. */
  readonly supportsNudge: boolean;
  /** Whether the executor's underlying runtime can continue a previously
   * started session identified by an opaque session id, rather than
   * starting a fresh one. When `true`, the runner may thread a resolved
   * `ctx.resumeSessionId` into a dispatch for a node that declares
   * `resume:`. When `false`, the runner fails such a dispatch before spawn
   * with `resume_unsupported` (per the `node-executor` capability's
   * "Executor `supportsResume` capability flag" requirement). The flag does
   * not affect nodes that declare no `resume:`, and does not gate
   * session-id capture — the runner captures announced session ids
   * regardless. */
  readonly supportsResume: boolean;
  run(node: ResolvedNode, ctx: RunContext): AsyncIterable<NodeEvent>;
  /** When `supportsNudge` is `true`, the runner calls this method to
   * frame `msg` as a stream-json user-message event and write it to
   * the executor's stdin between `result` events. The returned promise
   * SHALL reject on stdin write failure (EPIPE, EBADF, OS error) so the
   * runner can record the broken-pipe failure path. When
   * `supportsNudge` is `false`, the method MAY be omitted. */
  writeUserMessage?(msg: string): Promise<void>;
}
