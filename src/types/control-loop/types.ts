import type { Page } from "playwright-core";
import type { HyperPage, TaskOutput, TaskParams } from "../agent/types";

/**
 * Minimal structural contract the control loop requires from an agent.
 *
 * `HyperAgent` satisfies this shape directly. Keeping the dependency
 * structural (instead of importing the concrete class) lets loops run against
 * the real agent in production and against lightweight fakes in deterministic
 * probes (see `scripts/test-control-loop.ts`).
 */
export interface ControlLoopAgent {
  newPage(): Promise<HyperPage>;
  executeTask(
    task: string,
    params?: TaskParams,
    initPage?: Page,
  ): Promise<TaskOutput>;
}

/**
 * Context passed to every sensor, controller, actuator, and gate invocation.
 */
export interface ControlLoopContext<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> {
  /** The agent driving this loop. */
  agent: TAgent;
  /**
   * Lazily acquires the page dedicated to this loop. The first call creates
   * (or adopts) the page; subsequent calls return the same instance. Loops
   * whose sensors and actuators never touch a page never launch a browser.
   */
  getPage(): Promise<HyperPage>;
  /** Zero-based index of the current sense/decide/act cycle. */
  iteration: number;
  /** Latest human feedback (re-read every iteration), or null when absent. */
  feedback: string | null;
  /** Handwritten exemplars the actuator should follow. */
  goldenPatterns: readonly string[];
  /** Records of previously completed iterations, oldest first. */
  history: readonly ControlLoopIterationRecord<TItem>[];
}

/**
 * Sensor: measures the current state of the world and returns the work that
 * still remains. An empty array means the loop has converged. Sensors should
 * be read-only measurements; all side effects belong in the actuator.
 */
export type SensorFn<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> = (ctx: ControlLoopContext<TItem, TAgent>) => Promise<TItem[]>;

export type ControlDecisionAction = "act" | "hold" | "stop";

/**
 * Controller output: act on exactly one item, hold (wait and re-check), or
 * stop the loop entirely.
 */
export interface ControlDecision<TItem> {
  action: ControlDecisionAction;
  /** Required when `action` is "act": the single item to work on next. */
  item?: TItem;
  /** Optional explanation surfaced in iteration records and results. */
  reason?: string;
}

/**
 * Controller: given the pending items reported by the sensor, decides the
 * next small step. The default controller picks the first item (FIFO).
 */
export type ControllerFn<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> = (
  items: TItem[],
  ctx: ControlLoopContext<TItem, TAgent>,
) => Promise<ControlDecision<TItem>>;

/** Outcome reported by an actuator for a single item. */
export interface ActuatorResult {
  success: boolean;
  message?: string;
  /** Underlying task output when the actuator ran a HyperAgent task. */
  taskOutput?: TaskOutput;
}

/**
 * Actuator: applies one small change for a single item, typically by running
 * a HyperAgent task. Thrown errors are treated as failed iterations (subject
 * to the consecutive-failure cap), not as fatal loop errors.
 */
export type ActuatorFn<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> = (
  item: TItem,
  ctx: ControlLoopContext<TItem, TAgent>,
) => Promise<ActuatorResult>;

/** Outcome of a flow-control gate check. */
export type GateDecision =
  | { proceed: true }
  | { proceed: false; action: "hold" | "stop"; reason: string };

/**
 * Gate: guard evaluated before each sense/decide/act cycle. Use it to refuse
 * new work while previous output is still awaiting human review (for example,
 * an unreviewed file or an open pull request).
 */
export type GateFn<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> = (ctx: ControlLoopContext<TItem, TAgent>) => Promise<GateDecision>;

/** Flow-control limits and guards for a loop. */
export interface ControlLoopFlowControl<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> {
  /**
   * Hard cap on loop iterations, counted as sensor runs (every
   * sense/decide/act cycle senses exactly once, including the final
   * convergence check). Default: 25.
   */
  maxIterations?: number;
  /**
   * Consecutive actuator failures tolerated before the loop halts with
   * status "failed". Default: 3.
   */
  maxConsecutiveFailures?: number;
  /** Guard evaluated before sensing; can hold or stop the loop. */
  gate?: GateFn<TItem, TAgent>;
  /**
   * When set, a holding gate or controller re-polls after this many
   * milliseconds instead of immediately halting the loop.
   */
  holdPollMs?: number;
  /**
   * Consecutive holds tolerated before the loop halts (only relevant when
   * `holdPollMs` is set). Default: 20.
   */
  maxConsecutiveHolds?: number;
  /** Idle delay in milliseconds between iterations. Default: 0. */
  settleMs?: number;
}

/** Human feedback source, re-read at the start of every iteration. */
export interface ControlLoopFeedbackConfig {
  /**
   * Path to a human-editable feedback file. Missing files and empty content
   * yield null feedback. Track this file in version control to let reviewers
   * steer the loop without touching code. Best used for durable standing
   * feedback — permanent scope exclusions, known false-positive areas,
   * reviewer preferences — rather than one-off instructions.
   */
  filePath?: string;
  /** Custom provider; takes precedence over `filePath` when both are set. */
  provider?: () => Promise<string | null>;
}

/** What a single loop iteration did. */
export type ControlLoopIterationKind =
  | "acted"
  | "failed"
  | "gate_hold"
  | "gate_stop"
  | "controller_hold"
  | "controller_stop";

/** Audit record appended for every iteration (including holds and stops). */
export interface ControlLoopIterationRecord<TItem = unknown> {
  /** Zero-based sense/decide/act cycle this record belongs to. */
  iteration: number;
  kind: ControlLoopIterationKind;
  /**
   * Pending items the sensor reported for this cycle, or null when the gate
   * held or stopped before sensing.
   */
  pendingCount: number | null;
  /** The item acted on, when applicable. */
  item?: TItem;
  /** Human-readable rendering of `item` (see `describeItem`). */
  itemDescription?: string;
  /** Actuator outcome, when the iteration reached the actuator. */
  result?: ActuatorResult;
  /** Feedback visible to this iteration. */
  feedback: string | null;
  /** Explanation attached by a gate or controller, when provided. */
  reason?: string;
  /** ISO timestamp for the start of the iteration. */
  startedAt: string;
  durationMs: number;
}

/** Why a loop run ended. */
export type ControlLoopStatus =
  | "converged"
  | "max_iterations"
  | "halted_by_gate"
  | "halted_by_controller"
  | "failed";

/** Summary returned by `ControlLoop.run()`. */
export interface ControlLoopResult<TItem = unknown> {
  status: ControlLoopStatus;
  /** Echo of `config.setPoint`, when provided. */
  setPoint?: string;
  /** Explanation for non-converged exits, when available. */
  reason?: string;
  /** Number of times the sensor ran. */
  iterations: number;
  /** Number of successful actuator executions. */
  acted: number;
  /** Number of failed actuator executions. */
  failed: number;
  /**
   * Pending item count observed at the most recent sense, or null when the
   * loop ended before sensing.
   */
  pendingAtLastSense: number | null;
  history: ControlLoopIterationRecord<TItem>[];
}

/** Configuration for a `ControlLoop`. */
export interface ControlLoopConfig<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> {
  /**
   * Human-readable description of the desired end state this loop drives
   * toward (the control-theory "set point"). The sensor measures the gap to
   * it: an empty measurement means the set point is reached and the loop
   * reports "converged". Purely descriptive — surfaced in logs and results.
   */
  setPoint?: string;
  /** Measures the world and returns the remaining work items. */
  sensor: SensorFn<TItem, TAgent>;
  /** Applies one small change for a single item. */
  actuator: ActuatorFn<TItem, TAgent>;
  /** Picks the next item, holds, or stops. Default: FIFO pick-first. */
  controller?: ControllerFn<TItem, TAgent>;
  /**
   * Handwritten exemplars of correct output that actuator prompts should
   * follow. Render them (together with feedback) into a task string with
   * `buildLoopGuidance`.
   */
  goldenPatterns?: string[];
  /** Human feedback source, re-read every iteration. */
  feedback?: ControlLoopFeedbackConfig;
  /** Loop limits and guards. */
  flowControl?: ControlLoopFlowControl<TItem, TAgent>;
  /** Renders an item for logs and records. Default: JSON.stringify. */
  describeItem?: (item: TItem) => string;
  /** Observer invoked after every iteration record is appended. */
  onIteration?: (record: ControlLoopIterationRecord<TItem>) => void;
  /**
   * Existing page to use instead of lazily creating one. Pages supplied here
   * are never closed by the loop.
   */
  page?: HyperPage;
  /** Log loop progress to the console. */
  debug?: boolean;
}
