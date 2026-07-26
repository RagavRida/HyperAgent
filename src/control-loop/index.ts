import { readFile } from "fs/promises";

import { HyperagentError } from "@/agent/error";
import {
  ActuatorResult,
  ControlDecision,
  ControlLoopAgent,
  ControlLoopConfig,
  ControlLoopContext,
  ControlLoopIterationKind,
  ControlLoopIterationRecord,
  ControlLoopResult,
  ControlLoopStatus,
} from "@/types";
import { HyperPage } from "@/types/agent/types";
import { sleep } from "@/utils";

const DEFAULT_MAX_ITERATIONS = 25;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_MAX_CONSECUTIVE_HOLDS = 20;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const defaultDescribeItem = (item: unknown): string => {
  if (typeof item === "string") {
    return item;
  }
  try {
    return JSON.stringify(item) ?? String(item);
  } catch {
    return String(item);
  }
};

/**
 * Reads human feedback from a file. Missing files and empty content resolve
 * to null; other filesystem errors are rethrown (they indicate a
 * misconfigured loop and should be fatal).
 */
export const fileFeedbackProvider = (
  filePath: string,
): (() => Promise<string | null>) => {
  return async (): Promise<string | null> => {
    try {
      const contents = await readFile(filePath, "utf-8");
      const trimmed = contents.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch (error) {
      if (
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
  };
};

/**
 * Renders golden patterns and human feedback into a prompt block that
 * actuators can append to their task strings. Accepts a
 * `ControlLoopContext` directly, or any object carrying the two fields.
 * Returns an empty string when there is nothing to render.
 */
export const buildLoopGuidance = (input: {
  goldenPatterns?: readonly string[];
  feedback?: string | null;
}): string => {
  const sections: string[] = [];
  const patterns = input.goldenPatterns ?? [];
  if (patterns.length > 0) {
    const rendered = patterns
      .map(
        (pattern, index) =>
          `### Golden pattern ${index + 1}\n${pattern.trim()}`,
      )
      .join("\n\n");
    sections.push(
      "## Golden patterns\n" +
        "Follow these handwritten exemplars exactly — match their structure, tone, and level of detail:\n\n" +
        rendered,
    );
  }
  const feedback = input.feedback?.trim();
  if (feedback) {
    sections.push(
      "## Reviewer feedback\n" +
        "A human reviewer left the feedback below. It has the highest priority and overrides any conflicting instruction:\n\n" +
        feedback,
    );
  }
  return sections.join("\n\n");
};

/**
 * Convergence-style orchestration for agent work, borrowed from control
 * systems (thermostats, Kubernetes controllers): a **sensor** measures the
 * current state of the world and reports the gap to the **set point** (the
 * work that remains), a **controller** picks the next small step and
 * enforces flow-control guards, and an **actuator** applies exactly one
 * change per iteration — usually by running a HyperAgent task. The loop
 * repeats until the sensor reports nothing left (the set point is reached)
 * or a guard halts it, making incremental progress despite **disturbances**
 * — changes to the system from outside the loop.
 *
 * Three collaboration primitives keep a human on the loop:
 * - **Golden patterns**: handwritten exemplars injected into actuator
 *   prompts via `buildLoopGuidance`, so generated output matches your
 *   standards instead of the model's defaults.
 * - **Feedback**: a human-editable file (or custom provider) re-read every
 *   iteration, letting reviewers steer the very next cycle without touching
 *   code. Best for durable standing feedback, not one-off instructions.
 * - **Gates**: guards that hold or stop the loop — for example, refusing to
 *   start new work while previous output is still awaiting review, or
 *   acting as a dampener that keeps the problem from getting worse.
 *
 * ```ts
 * const loop = new ControlLoop(agent, {
 *   sensor: async (ctx) => remainingWorkItems(),
 *   actuator: async (item, ctx) => {
 *     const page = await ctx.getPage();
 *     await page.ai(`Process ${item}. ${buildLoopGuidance(ctx)}`);
 *     return { success: true };
 *   },
 *   goldenPatterns: [EXEMPLAR],
 *   feedback: { filePath: "./feedback.md" },
 *   flowControl: { maxIterations: 20, gate: reviewGate, holdPollMs: 10_000 },
 * });
 * const result = await loop.run();
 * ```
 */
export class ControlLoop<
  TItem,
  TAgent extends ControlLoopAgent = ControlLoopAgent,
> {
  private page: HyperPage | null;
  private ownsPage = false;
  private readonly history: ControlLoopIterationRecord<TItem>[] = [];
  private readonly feedbackProvider: (() => Promise<string | null>) | null;
  private readonly describeItem: (item: TItem) => string;

  constructor(
    private readonly agent: TAgent,
    private readonly config: ControlLoopConfig<TItem, TAgent>,
  ) {
    if (typeof config.sensor !== "function") {
      throw new HyperagentError("ControlLoop requires a sensor function");
    }
    if (typeof config.actuator !== "function") {
      throw new HyperagentError("ControlLoop requires an actuator function");
    }
    const flow = config.flowControl ?? {};
    if (flow.maxIterations !== undefined && flow.maxIterations < 1) {
      throw new HyperagentError(
        "ControlLoop flowControl.maxIterations must be at least 1",
      );
    }
    if (
      flow.maxConsecutiveFailures !== undefined &&
      flow.maxConsecutiveFailures < 1
    ) {
      throw new HyperagentError(
        "ControlLoop flowControl.maxConsecutiveFailures must be at least 1",
      );
    }
    if (
      flow.maxConsecutiveHolds !== undefined &&
      flow.maxConsecutiveHolds < 1
    ) {
      throw new HyperagentError(
        "ControlLoop flowControl.maxConsecutiveHolds must be at least 1",
      );
    }
    if (flow.holdPollMs !== undefined && flow.holdPollMs < 0) {
      throw new HyperagentError(
        "ControlLoop flowControl.holdPollMs must not be negative",
      );
    }
    if (flow.settleMs !== undefined && flow.settleMs < 0) {
      throw new HyperagentError(
        "ControlLoop flowControl.settleMs must not be negative",
      );
    }
    this.page = config.page ?? null;
    this.describeItem = config.describeItem ?? defaultDescribeItem;
    if (config.feedback?.provider) {
      this.feedbackProvider = config.feedback.provider;
    } else if (config.feedback?.filePath) {
      this.feedbackProvider = fileFeedbackProvider(config.feedback.filePath);
    } else {
      this.feedbackProvider = null;
    }
  }

  /**
   * Runs the loop until convergence or a guard halts it. Fatal errors thrown
   * by the sensor, controller, gate, or feedback provider end the run with
   * status "failed"; actuator errors only count toward the
   * consecutive-failure cap.
   */
  public async run(): Promise<ControlLoopResult<TItem>> {
    const flow = this.config.flowControl ?? {};
    const maxIterations = flow.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    const maxConsecutiveFailures =
      flow.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    const maxConsecutiveHolds =
      flow.maxConsecutiveHolds ?? DEFAULT_MAX_CONSECUTIVE_HOLDS;

    let iteration = 0;
    let sensed = 0;
    let acted = 0;
    let failed = 0;
    let consecutiveFailures = 0;
    let consecutiveGateHolds = 0;
    let consecutiveControllerHolds = 0;
    let pendingAtLastSense: number | null = null;

    const finish = (
      status: ControlLoopStatus,
      reason?: string,
    ): ControlLoopResult<TItem> => {
      this.log(
        `Finished with status "${status}"${reason ? `: ${reason}` : ""}`,
      );
      return {
        status,
        setPoint: this.config.setPoint,
        reason,
        iterations: sensed,
        acted,
        failed,
        pendingAtLastSense,
        history: [...this.history],
      };
    };

    if (this.config.setPoint) {
      this.log(`Driving toward set point: ${this.config.setPoint}`);
    }

    try {
      for (;;) {
        const startedAt = new Date();
        const feedback = await this.readFeedback();
        const ctx = this.buildContext(iteration, feedback);
        const record = (
          kind: ControlLoopIterationKind,
          extra: Partial<ControlLoopIterationRecord<TItem>> = {},
        ): void =>
          this.appendRecord({
            iteration,
            kind,
            pendingCount: null,
            feedback,
            startedAt: startedAt.toISOString(),
            durationMs: Date.now() - startedAt.getTime(),
            ...extra,
          });

        // 1. Flow-control gate: refuse new work when the gate says so.
        if (flow.gate) {
          const gate = await flow.gate(ctx);
          if (!gate.proceed) {
            if (gate.action === "stop") {
              record("gate_stop", { reason: gate.reason });
              return finish("halted_by_gate", gate.reason);
            }
            consecutiveGateHolds += 1;
            record("gate_hold", { reason: gate.reason });
            this.log(`Gate hold (${consecutiveGateHolds}): ${gate.reason}`);
            if (
              flow.holdPollMs === undefined ||
              consecutiveGateHolds >= maxConsecutiveHolds
            ) {
              return finish("halted_by_gate", gate.reason);
            }
            await sleep(flow.holdPollMs);
            continue;
          }
          consecutiveGateHolds = 0;
        }

        // 2. Sense: measure the world and get the remaining work.
        if (sensed >= maxIterations) {
          return finish(
            "max_iterations",
            `Reached the maximum of ${maxIterations} iterations`,
          );
        }
        const items = await this.config.sensor(ctx);
        sensed += 1;
        pendingAtLastSense = items.length;
        this.log(
          `Iteration ${iteration}: sensor reported ${items.length} pending item(s)`,
        );
        if (items.length === 0) {
          return finish("converged");
        }

        // 3. Decide: pick one small step (default: FIFO pick-first).
        const decision: ControlDecision<TItem> = this.config.controller
          ? await this.config.controller(items, ctx)
          : { action: "act", item: items[0] };
        if (decision.action === "stop") {
          record("controller_stop", {
            pendingCount: items.length,
            reason: decision.reason,
          });
          return finish("halted_by_controller", decision.reason);
        }
        if (decision.action === "hold") {
          consecutiveControllerHolds += 1;
          record("controller_hold", {
            pendingCount: items.length,
            reason: decision.reason,
          });
          this.log(
            `Controller hold (${consecutiveControllerHolds}): ${decision.reason ?? "no reason given"}`,
          );
          if (
            flow.holdPollMs === undefined ||
            consecutiveControllerHolds >= maxConsecutiveHolds
          ) {
            return finish("halted_by_controller", decision.reason);
          }
          await sleep(flow.holdPollMs);
          continue;
        }
        if (decision.item === undefined) {
          throw new HyperagentError(
            'ControlLoop controller returned action "act" without an item',
          );
        }
        consecutiveControllerHolds = 0;

        // 4. Act: apply exactly one small change.
        const itemDescription = this.describeItem(decision.item);
        this.log(`Iteration ${iteration}: acting on ${itemDescription}`);
        let result: ActuatorResult;
        try {
          result = await this.config.actuator(decision.item, ctx);
        } catch (error) {
          result = { success: false, message: describeError(error) };
        }
        record(result.success ? "acted" : "failed", {
          pendingCount: items.length,
          item: decision.item,
          itemDescription,
          result,
        });
        if (result.success) {
          acted += 1;
          consecutiveFailures = 0;
        } else {
          failed += 1;
          consecutiveFailures += 1;
          this.log(
            `Iteration ${iteration}: actuator failed (${consecutiveFailures}/${maxConsecutiveFailures}): ${result.message ?? "no message"}`,
          );
          if (consecutiveFailures >= maxConsecutiveFailures) {
            return finish(
              "failed",
              `${consecutiveFailures} consecutive actuator failure(s); last error: ${result.message ?? "unknown"}`,
            );
          }
        }

        iteration += 1;
        if (flow.settleMs) {
          await sleep(flow.settleMs);
        }
      }
    } catch (error) {
      return finish(
        "failed",
        `Control loop halted by unexpected error: ${describeError(error)}`,
      );
    } finally {
      await this.releasePage();
    }
  }

  private buildContext(
    iteration: number,
    feedback: string | null,
  ): ControlLoopContext<TItem, TAgent> {
    return {
      agent: this.agent,
      getPage: () => this.getPage(),
      iteration,
      feedback,
      goldenPatterns: this.config.goldenPatterns ?? [],
      history: this.history,
    };
  }

  private async getPage(): Promise<HyperPage> {
    if (!this.page) {
      this.page = await this.agent.newPage();
      this.ownsPage = true;
    }
    return this.page;
  }

  private async releasePage(): Promise<void> {
    if (this.ownsPage && this.page) {
      try {
        await this.page.close();
      } catch (error) {
        this.log(`Failed to close loop page: ${describeError(error)}`);
      }
      this.page = null;
      this.ownsPage = false;
    }
  }

  private async readFeedback(): Promise<string | null> {
    if (!this.feedbackProvider) {
      return null;
    }
    const feedback = await this.feedbackProvider();
    const trimmed = feedback?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  }

  private appendRecord(record: ControlLoopIterationRecord<TItem>): void {
    this.history.push(record);
    if (this.config.onIteration) {
      try {
        this.config.onIteration(record);
      } catch (error) {
        this.log(`onIteration observer threw: ${describeError(error)}`);
      }
    }
  }

  private log(message: string): void {
    if (this.config.debug) {
      console.log(`[ControlLoop] ${message}`);
    }
  }
}
