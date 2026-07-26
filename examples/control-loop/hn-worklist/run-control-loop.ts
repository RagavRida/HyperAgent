/**
 * # Control Loop Example — Hacker News Digest Worklist
 *
 * Demonstrates the `ControlLoop` primitive: convergence-style orchestration
 * borrowed from control systems (thermostats, Kubernetes controllers) and
 * from incremental code-migration loops, applied to a browser worklist.
 *
 * ## The four concepts on display
 *
 * 1. **Sensor / Controller / Actuator** — the loop drives toward a set
 *    point (a reviewed 3-story digest). The sensor diffs the Hacker News
 *    front page against a local ledger (`.loop-state/ledger.json`) and
 *    reports the gap: stories that still need a digest — the same role a
 *    code-search sensor (e.g. ast-grep) plays in a migration loop. The
 *    controller picks ONE story per iteration (FIFO by default); the
 *    actuator opens it and writes a digest entry. The loop repeats until
 *    the sensor reports no gap (convergence).
 * 2. **Golden patterns** — the actuator prompt embeds a handwritten exemplar
 *    digest entry via `buildLoopGuidance(ctx)`, so output follows YOUR
 *    format, not the model's default.
 * 3. **Human-in-the-loop feedback** — `.loop-state/feedback.md` is re-read
 *    before every iteration. Edit it while the loop runs (e.g. "skip Show HN
 *    posts") and the very next iteration obeys.
 * 4. **Flow control** — a gate refuses to start a new story while a digest is
 *    still awaiting review in `.loop-state/pending-review/`. The loop polls;
 *    approve by moving the file to `.loop-state/approved/` (or delete it to
 *    reject) and the loop resumes automatically — the same "refuse to open a
 *    new PR while one is unreviewed" discipline used in migration loops.
 *
 * ## Prerequisites
 *
 * 1. Node.js environment
 * 2. OpenAI API key set in your .env file (OPENAI_API_KEY)
 *
 * ## Running the Example
 *
 * ```bash
 * yarn ts-node -r tsconfig-paths/register examples/control-loop/hn-worklist/run-control-loop.ts
 * ```
 *
 * While the loop waits on review, approve from a second terminal:
 *
 * ```bash
 * mv examples/control-loop/hn-worklist/.loop-state/pending-review/*.md \
 *    examples/control-loop/hn-worklist/.loop-state/approved/
 * ```
 *
 * State lives in `.loop-state/` (gitignored); delete the folder to start
 * fresh. Rejected digests stay in the ledger — edit `ledger.json` to redo one.
 */

import "dotenv/config";
import fs from "fs";
import path from "path";

import chalk from "chalk";
import * as z from "zod";

import {
  buildLoopGuidance,
  ControlLoop,
  HyperAgent,
} from "@hyperbrowser/agent";
import { GateDecision } from "@hyperbrowser/agent/types";

const STATE_DIR = path.join(__dirname, ".loop-state");
const LEDGER_PATH = path.join(STATE_DIR, "ledger.json");
const PENDING_REVIEW_DIR = path.join(STATE_DIR, "pending-review");
const APPROVED_DIR = path.join(STATE_DIR, "approved");
const FEEDBACK_PATH = path.join(STATE_DIR, "feedback.md");

const TARGET_DIGEST_SIZE = 3;

const SEED_FEEDBACK = `Keep each digest under 120 words. Skip anything that is primarily a job
posting or a "Who is hiring" thread. Prefer stories with concrete technical
detail over pure business news.
`;

/** Handwritten exemplar the actuator must imitate — your format, not the model's. */
const GOLDEN_PATTERN = `**What it is:** Figma shipped a Dev Mode API that lets plugins read component
metadata straight from design files.
**Why it matters:** Teams can generate typed UI code from designs without a
manual handoff step, removing a whole review cycle from design-to-code.
**Read it if:** you maintain a design system or build design-to-code tooling.`;

interface StoryItem {
  title: string;
  url: string;
}

interface LedgerEntry extends StoryItem {
  digestFile: string;
  summarizedAt: string;
}

const StoriesSchema = z.object({
  stories: z.array(z.object({ title: z.string(), url: z.string() })),
});

const readLedger = (): LedgerEntry[] =>
  fs.existsSync(LEDGER_PATH)
    ? (JSON.parse(fs.readFileSync(LEDGER_PATH, "utf-8")) as LedgerEntry[])
    : [];

const appendLedger = (entry: LedgerEntry): void => {
  const ledger = readLedger();
  ledger.push(entry);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
};

const slugify = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "story";

const seedStateDirs = (): void => {
  for (const dir of [STATE_DIR, PENDING_REVIEW_DIR, APPROVED_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(FEEDBACK_PATH)) {
    fs.writeFileSync(FEEDBACK_PATH, SEED_FEEDBACK);
  }
};

const listPendingReview = (): string[] =>
  fs.readdirSync(PENDING_REVIEW_DIR).filter((file) => file.endsWith(".md"));

async function main(): Promise<void> {
  seedStateDirs();
  console.log(
    chalk.cyan.bold("\n===== Control Loop: HN Digest Worklist ====="),
  );
  console.log(
    chalk.white(
      `Steer the loop by editing ${path.relative(process.cwd(), FEEDBACK_PATH)} while it runs.\n`,
    ),
  );

  const agent = new HyperAgent({
    llm: {
      provider: "openai",
      model: "gpt-4o",
    },
  });

  const loop = new ControlLoop<StoryItem>(agent, {
    // SET POINT — the desired end state the sensor measures the gap to.
    setPoint: `a reviewed ${TARGET_DIGEST_SIZE}-story digest of today's Hacker News front page`,

    // SENSOR — measure the world: which top stories still need a digest?
    sensor: async (ctx) => {
      const ledger = readLedger();
      if (ledger.length >= TARGET_DIGEST_SIZE) {
        return []; // converged: the digest is complete
      }
      const page = await ctx.getPage();
      await page.goto("https://news.ycombinator.com", {
        waitUntil: "domcontentloaded",
      });
      const extracted = await page.extract(
        "Extract the titles and external article URLs of the top 10 stories on this page",
        StoriesSchema,
      );
      const { stories } = StoriesSchema.parse(extracted);
      const seen = new Set(ledger.map((entry) => entry.url));
      return stories.filter(
        (story) =>
          story.url.startsWith("http") &&
          !story.url.includes("news.ycombinator.com") &&
          !seen.has(story.url),
      );
    },

    // ACTUATOR — apply ONE small change: digest a single story.
    actuator: async (item, ctx) => {
      const page = await ctx.getPage();
      await page.goto(item.url, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      const summary = await page.extract(
        `Write a digest entry for this article, titled "${item.title}".\n\n${buildLoopGuidance(ctx)}`,
      );
      if (typeof summary !== "string" || summary.trim().length === 0) {
        return {
          success: false,
          message: "extraction returned no usable summary",
        };
      }
      const digestFile = path.join(
        PENDING_REVIEW_DIR,
        `${slugify(item.title)}.md`,
      );
      fs.writeFileSync(
        digestFile,
        `# ${item.title}\n\n> Source: ${item.url}\n\n${summary.trim()}\n`,
      );
      appendLedger({
        ...item,
        digestFile,
        summarizedAt: new Date().toISOString(),
      });
      return {
        success: true,
        message: `digest written to ${path.relative(process.cwd(), digestFile)}`,
      };
    },

    // GOLDEN PATTERNS — handwritten exemplar injected via buildLoopGuidance(ctx).
    goldenPatterns: [GOLDEN_PATTERN],

    // FEEDBACK — humans steer the next iteration by editing this file mid-run.
    feedback: { filePath: FEEDBACK_PATH },

    // FLOW CONTROL — refuse new work while a digest awaits review; poll until
    // a human approves (moves it to approved/) or rejects (deletes it).
    flowControl: {
      maxIterations: 10,
      maxConsecutiveFailures: 2,
      gate: async (): Promise<GateDecision> => {
        const pending = listPendingReview();
        if (pending.length === 0) {
          return { proceed: true };
        }
        return {
          proceed: false,
          action: "hold",
          reason: `${pending.length} digest(s) awaiting review in ${path.relative(
            process.cwd(),
            PENDING_REVIEW_DIR,
          )} — move to approved/ to accept, delete to reject`,
        };
      },
      holdPollMs: 8_000,
      maxConsecutiveHolds: 15,
      settleMs: 1_000,
    },

    describeItem: (item) => item.title,
    onIteration: (record) => {
      console.log(
        chalk.cyan(`[iteration ${record.iteration}] ${record.kind}`) +
          (record.itemDescription
            ? chalk.white(` — ${record.itemDescription}`)
            : "") +
          (record.reason ? chalk.yellow(` (${record.reason})`) : ""),
      );
    },
    debug: true,
  });

  const result = await loop.run();

  console.log(chalk.green.bold("\n===== Control Loop Result ====="));
  console.log(
    chalk.white(
      `status: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
    ),
  );
  console.log(
    chalk.white(
      `iterations: ${result.iterations}, acted: ${result.acted}, failed: ${result.failed}`,
    ),
  );
  console.log(
    chalk.white(
      `approved digests live in ${path.relative(process.cwd(), APPROVED_DIR)}`,
    ),
  );
  await agent.closeAgent();
}

main().catch((error) => {
  console.error(chalk.red("Error:"), error);
  process.exit(1);
});
