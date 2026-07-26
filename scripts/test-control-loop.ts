/**
 * # Control Loop Probe
 *
 * Deterministic smoke probe for the `ControlLoop` primitive. Exercises loop
 * mechanics — convergence, FIFO ordering, custom controllers, failure caps,
 * gate holds/stops, hold polling, feedback re-reads, page lifecycle, and
 * guidance rendering — against in-memory fakes.
 *
 * No browser, no LLM, no network, no API keys: the loop depends on the
 * structural `ControlLoopAgent` contract, so the fakes below satisfy it.
 *
 * Run: `yarn example scripts/test-control-loop.ts`
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import chalk from "chalk";

import {
  buildLoopGuidance,
  ControlLoop,
  fileFeedbackProvider,
} from "../src/control-loop";
import { ControlLoopAgent, GateDecision } from "../src/types";
import { HyperPage } from "../src/types/agent/types";

/** Agent fake for scenarios that must never touch a page or run a task. */
const inertAgent: ControlLoopAgent = {
  newPage: async () => {
    throw new Error("newPage must not be called by this scenario");
  },
  executeTask: async () => {
    throw new Error("executeTask must not be called by this scenario");
  },
};

const makeTempDir = (): string =>
  fs.mkdtempSync(path.join(os.tmpdir(), "hyperagent-control-loop-"));

const scenarios: [name: string, run: () => Promise<void>][] = [
  [
    "converges in FIFO order with the default controller",
    async () => {
      const queue = ["alpha", "beta", "gamma"];
      const processed: string[] = [];
      const loop = new ControlLoop(inertAgent, {
        setPoint: "an empty queue",
        sensor: async () => [...queue],
        actuator: async (item) => {
          processed.push(item);
          queue.splice(queue.indexOf(item), 1);
          return { success: true, message: `processed ${item}` };
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "converged");
      assert.equal(result.setPoint, "an empty queue");
      assert.equal(result.acted, 3);
      assert.equal(result.failed, 0);
      // Three acting senses plus the final empty sense that proves convergence.
      assert.equal(result.iterations, 4);
      assert.equal(result.pendingAtLastSense, 0);
      assert.deepEqual(processed, ["alpha", "beta", "gamma"]);
      assert.deepEqual(
        result.history.map((record) => record.kind),
        ["acted", "acted", "acted"],
      );
      assert.equal(result.history[0]?.itemDescription, "alpha");
      assert.equal(result.history[0]?.pendingCount, 3);
    },
  ],
  [
    "custom controller picks by priority and can stop the loop",
    async () => {
      interface Job {
        name: string;
        priority: number;
      }
      const jobs: Job[] = [
        { name: "low", priority: 1 },
        { name: "high", priority: 9 },
        { name: "mid", priority: 5 },
      ];
      const processed: string[] = [];
      const loop = new ControlLoop<Job>(inertAgent, {
        sensor: async () => [...jobs],
        controller: async (items) => {
          if (processed.length >= 2) {
            return { action: "stop", reason: "budget spent" };
          }
          const next = [...items].sort((a, b) => b.priority - a.priority)[0];
          return { action: "act", item: next };
        },
        actuator: async (job) => {
          processed.push(job.name);
          jobs.splice(
            jobs.findIndex((candidate) => candidate.name === job.name),
            1,
          );
          return { success: true };
        },
        describeItem: (job) => job.name,
      });
      const result = await loop.run();
      assert.equal(result.status, "halted_by_controller");
      assert.equal(result.reason, "budget spent");
      assert.deepEqual(processed, ["high", "mid"]);
      assert.equal(result.history.at(-1)?.kind, "controller_stop");
    },
  ],
  [
    "consecutive actuator failures halt the loop",
    async () => {
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => ["stubborn"],
        actuator: async () => {
          throw new Error("boom");
        },
        flowControl: { maxConsecutiveFailures: 2 },
      });
      const result = await loop.run();
      assert.equal(result.status, "failed");
      assert.equal(result.failed, 2);
      assert.equal(result.acted, 0);
      assert.match(result.reason ?? "", /boom/);
      assert.equal(result.history[0]?.kind, "failed");
      assert.equal(result.history[0]?.result?.message, "boom");
    },
  ],
  [
    "a gate can stop the loop before any work starts",
    async () => {
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => ["never-reached"],
        actuator: async () => ({ success: true }),
        flowControl: {
          gate: async (): Promise<GateDecision> => ({
            proceed: false,
            action: "stop",
            reason: "maintenance window",
          }),
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "halted_by_gate");
      assert.equal(result.reason, "maintenance window");
      assert.equal(result.iterations, 0);
      assert.equal(result.pendingAtLastSense, null);
      assert.deepEqual(
        result.history.map((record) => record.kind),
        ["gate_stop"],
      );
    },
  ],
  [
    "a holding gate without holdPollMs halts immediately",
    async () => {
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => ["never-reached"],
        actuator: async () => ({ success: true }),
        flowControl: {
          gate: async (): Promise<GateDecision> => ({
            proceed: false,
            action: "hold",
            reason: "output awaiting review",
          }),
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "halted_by_gate");
      assert.equal(result.reason, "output awaiting review");
      assert.deepEqual(
        result.history.map((record) => record.kind),
        ["gate_hold"],
      );
    },
  ],
  [
    "a holding gate with holdPollMs polls until released",
    async () => {
      let holds = 0;
      const queue = ["only"];
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => [...queue],
        actuator: async () => {
          queue.pop();
          return { success: true };
        },
        flowControl: {
          gate: async (): Promise<GateDecision> => {
            if (holds < 2) {
              holds += 1;
              return {
                proceed: false,
                action: "hold",
                reason: "await review",
              };
            }
            return { proceed: true };
          },
          holdPollMs: 1,
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "converged");
      assert.equal(result.acted, 1);
      assert.equal(
        result.history.filter((record) => record.kind === "gate_hold").length,
        2,
      );
    },
  ],
  [
    "hold polling is bounded by maxConsecutiveHolds",
    async () => {
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => ["never-reached"],
        actuator: async () => ({ success: true }),
        flowControl: {
          gate: async (): Promise<GateDecision> => ({
            proceed: false,
            action: "hold",
            reason: "forever",
          }),
          holdPollMs: 1,
          maxConsecutiveHolds: 3,
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "halted_by_gate");
      assert.equal(result.iterations, 0);
      assert.equal(result.history.length, 3);
    },
  ],
  [
    "feedback is re-read at the start of every iteration",
    async () => {
      const dir = makeTempDir();
      const feedbackPath = path.join(dir, "feedback.md");
      const seen: (string | null)[] = [];
      const queue = ["a", "b"];
      try {
        const loop = new ControlLoop(inertAgent, {
          sensor: async () => [...queue],
          actuator: async (item, ctx) => {
            seen.push(ctx.feedback);
            if (item === "a") {
              fs.writeFileSync(feedbackPath, "tighten the summaries");
            }
            queue.shift();
            return { success: true };
          },
          feedback: { filePath: feedbackPath },
        });
        const result = await loop.run();
        assert.equal(result.status, "converged");
        assert.deepEqual(seen, [null, "tighten the summaries"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  ],
  [
    "maxIterations bounds a loop that never converges",
    async () => {
      let sensed = 0;
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => {
          sensed += 1;
          return ["evergreen"];
        },
        actuator: async () => ({ success: true }),
        flowControl: { maxIterations: 3 },
      });
      const result = await loop.run();
      assert.equal(result.status, "max_iterations");
      assert.equal(sensed, 3);
      assert.equal(result.acted, 3);
    },
  ],
  [
    "pages are created lazily, cached, and closed only when loop-owned",
    async () => {
      let created = 0;
      let closed = 0;
      const fakePage = {
        close: async () => {
          closed += 1;
        },
      } as unknown as HyperPage;
      const pageAgent: ControlLoopAgent = {
        newPage: async () => {
          created += 1;
          return fakePage;
        },
        executeTask: async () => {
          throw new Error("executeTask must not be called by this scenario");
        },
      };

      const pagesSeen: HyperPage[] = [];
      const queue = ["x", "y"];
      const loop = new ControlLoop(pageAgent, {
        sensor: async () => [...queue],
        actuator: async (item, ctx) => {
          pagesSeen.push(await ctx.getPage());
          queue.shift();
          return { success: true };
        },
      });
      const result = await loop.run();
      assert.equal(result.status, "converged");
      assert.equal(created, 1);
      assert.equal(pagesSeen.length, 2);
      assert.equal(pagesSeen[0], pagesSeen[1]);
      assert.equal(closed, 1);

      // Pages supplied through config are adopted, never closed.
      created = 0;
      closed = 0;
      const suppliedQueue = ["z"];
      const suppliedLoop = new ControlLoop(pageAgent, {
        sensor: async () => [...suppliedQueue],
        actuator: async (_item, ctx) => {
          await ctx.getPage();
          suppliedQueue.pop();
          return { success: true };
        },
        page: fakePage,
      });
      const suppliedResult = await suppliedLoop.run();
      assert.equal(suppliedResult.status, "converged");
      assert.equal(created, 0);
      assert.equal(closed, 0);
    },
  ],
  [
    "buildLoopGuidance renders golden patterns before reviewer feedback",
    async () => {
      const guidance = buildLoopGuidance({
        goldenPatterns: ["**What it is:** X\n**Why it matters:** Y"],
        feedback: "skip job postings",
      });
      assert.match(guidance, /## Golden patterns/);
      assert.match(guidance, /### Golden pattern 1/);
      assert.match(guidance, /## Reviewer feedback/);
      assert.match(guidance, /skip job postings/);
      assert.ok(
        guidance.indexOf("## Golden patterns") <
          guidance.indexOf("## Reviewer feedback"),
      );
      assert.equal(buildLoopGuidance({}), "");
    },
  ],
  [
    "fileFeedbackProvider handles missing, blank, and padded files",
    async () => {
      const dir = makeTempDir();
      const feedbackPath = path.join(dir, "feedback.md");
      try {
        const provider = fileFeedbackProvider(feedbackPath);
        assert.equal(await provider(), null);
        fs.writeFileSync(feedbackPath, "   \n  ");
        assert.equal(await provider(), null);
        fs.writeFileSync(feedbackPath, "  be terser  ");
        assert.equal(await provider(), "be terser");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  ],
  [
    "sensor errors are fatal (unlike actuator errors)",
    async () => {
      const loop = new ControlLoop(inertAgent, {
        sensor: async () => {
          throw new Error("sensor exploded");
        },
        actuator: async () => ({ success: true }),
      });
      const result = await loop.run();
      assert.equal(result.status, "failed");
      assert.match(result.reason ?? "", /sensor exploded/);
    },
  ],
];

(async () => {
  console.log(chalk.cyan.bold("\n===== Control Loop Probe ====="));
  let failures = 0;
  for (const [name, run] of scenarios) {
    try {
      await run();
      console.log(chalk.green(`PASS ${name}`));
    } catch (error) {
      failures += 1;
      console.log(chalk.red(`FAIL ${name}`));
      console.error(error);
    }
  }
  if (failures > 0) {
    console.log(chalk.red.bold(`\n${failures} scenario(s) failed`));
    process.exit(1);
  }
  console.log(chalk.green.bold(`\nAll ${scenarios.length} scenarios passed`));
})();
