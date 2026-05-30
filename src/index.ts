#!/usr/bin/env node
/**
 * index.ts — Gemini Deep Research MCP server.
 *
 * Exposes a small, complete tool surface to Claude Code:
 *
 *   deep_research_start          start a research run (or a plan)
 *   deep_research_refine_plan    iterate on a proposed plan
 *   deep_research_approve_plan   approve a plan -> kick off the real run
 *   deep_research_poll           bounded wait for results (does NOT hang)
 *   deep_research_followup       ask a question about a finished report
 *   deep_research_list           list recent jobs
 *   deep_research_cancel         cancel a still-running background job
 *
 * Design notes:
 *  - A stdio MCP server speaks JSON-RPC on stdout. We therefore log ONLY to
 *    stderr (console.error). A stray console.log corrupts the protocol.
 *  - `start` returns immediately with an interaction id. Claude polls in
 *    SEPARATE turns. `poll` waits at most ~280s per call so the tool never
 *    hangs for the 5–60 minutes a research task can take.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  COST_ESTIMATES,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_WAIT_SECONDS,
  LEVEL_DESCRIPTION,
  MAX_RESEARCH_MINUTES,
  MAX_WAIT_SECONDS,
  POLL_INTERVAL_MS,
  type ResearchLevel,
} from "./constants.js";
import * as gemini from "./gemini.js";
import type { ResearchTool } from "./gemini.js";
import { assertNoSecrets } from "./safety.js";
import { buildPollResult } from "./poll.js";
import { upsertJob, getJob, listJobs } from "./store.js";

// --- helpers ---------------------------------------------------------------

const log = (msg: string) => console.error(`[gemini-deep-research] ${msg}`);

function text(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorText(message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolve the effective level, preferring the stored level for a prior job. */
function resolveLevel(previousId: string | undefined, explicit: ResearchLevel): ResearchLevel {
  if (previousId) {
    const prior = getJob(previousId);
    if (prior?.level) return prior.level;
  }
  return explicit;
}

/**
 * Recover the user's chart preference from the prior job so it survives a
 * plan -> refine -> approve chain (the API defaults visualization off, so an
 * approved run would otherwise drop charts the user asked for during planning).
 */
function resolveVisualization(previousId: string | undefined): boolean {
  if (previousId) {
    const prior = getJob(previousId);
    if (prior?.visualization !== undefined) return prior.visualization;
  }
  return false;
}

// --- server ----------------------------------------------------------------

const server = new McpServer({
  name: "gemini-deep-research",
  version: "1.0.0",
});

// 1) START -------------------------------------------------------------------
server.registerTool(
  "deep_research_start",
  {
    title: "Start Deep Research",
    description:
      "Start a Gemini Deep Research task. Returns an interaction_id immediately; " +
      "the task runs in the background for 5–20 minutes (up to 60). Poll with " +
      "deep_research_poll in a LATER turn. Use level 'max' only for exhaustive / " +
      "due-diligence work, and only with confirm_high_cost=true.",
    inputSchema: {
      query: z
        .string()
        .describe("The research question. You may embed formatting/structure instructions."),
      level: z
        .enum(["fast", "max"])
        .default("fast")
        .describe("'fast' (~$1–3) for most tasks; 'max' (~$3–7) for exhaustive research."),
      collaborative_planning: z
        .boolean()
        .default(false)
        .describe("If true, returns a research PLAN to review instead of running immediately."),
      visualization: z
        .boolean()
        .default(false)
        .describe("If true, allow agent-generated charts. Also ask for visuals in the query."),
      file_search_store: z
        .string()
        .optional()
        .describe("Optional File Search store name to ground research in your own documents."),
      urls: z
        .array(z.string())
        .optional()
        .describe("Optional URLs to seed; enables the url_context tool."),
      confirm_high_cost: z
        .boolean()
        .default(false)
        .describe("Required to be true when level='max'."),
      allow_sensitive: z
        .boolean()
        .default(false)
        .describe("Override the secret-scan guard. Use only if the content is safe to send."),
    },
  },
  async (args) => {
    try {
      const level = args.level as ResearchLevel;
      if (level === "max" && !args.confirm_high_cost) {
        return errorText(
          `level='max' costs ~${COST_ESTIMATES.max} per task. Re-run with ` +
            `confirm_high_cost=true, or use level='fast' (~${COST_ESTIMATES.fast}).`,
        );
      }

      let query = args.query;
      if (args.urls?.length) {
        query += `\n\nRelevant URLs to consult:\n${args.urls.map((u) => `- ${u}`).join("\n")}`;
      }
      assertNoSecrets(query, args.allow_sensitive);

      // Build tool overrides only when we need something beyond the defaults
      // (default = google_search + url_context + code_execution).
      const tools: ResearchTool[] = [];
      if (args.file_search_store) {
        tools.push(
          { type: "google_search" },
          { type: "url_context" },
          { type: "code_execution" },
          { type: "file_search", file_search_store_names: [args.file_search_store] },
        );
      } else if (args.urls?.length) {
        tools.push({ type: "google_search" }, { type: "url_context" }, { type: "code_execution" });
      }

      const interaction = await gemini.startResearch({
        query,
        level,
        collaborativePlanning: args.collaborative_planning,
        visualization: args.visualization,
        tools: tools.length ? tools : undefined,
      });

      const mode = args.collaborative_planning ? "planning" : "research";
      upsertJob({
        id: interaction.id,
        query: args.query,
        level,
        mode,
        status: interaction.status,
        visualization: args.visualization,
      });

      return text({
        interaction_id: interaction.id,
        status: interaction.status,
        mode,
        level,
        level_note: LEVEL_DESCRIPTION[level],
        estimated_cost: COST_ESTIMATES[level],
        next_step:
          mode === "planning"
            ? "Poll for the plan, then refine (deep_research_refine_plan) or approve (deep_research_approve_plan)."
            : "Poll with deep_research_poll in a later turn. Do not block the conversation.",
        note: `Research can take 5–20 min (max ${MAX_RESEARCH_MINUTES} min).`,
      });
    } catch (err) {
      log(`start failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// 2) REFINE PLAN -------------------------------------------------------------
server.registerTool(
  "deep_research_refine_plan",
  {
    title: "Refine Research Plan",
    description:
      "Refine a proposed research plan (stays in planning mode). Returns a new " +
      "interaction_id to poll for the updated plan. Only valid after a " +
      "collaborative_planning start.",
    inputSchema: {
      previous_interaction_id: z.string().describe("The id of the planning interaction to refine."),
      instruction: z
        .string()
        .describe("How to adjust the plan, e.g. 'focus on OSS licensing risk, drop feature parity'."),
      level: z.enum(["fast", "max"]).default("fast"),
      allow_sensitive: z.boolean().default(false),
    },
  },
  async (args) => {
    try {
      assertNoSecrets(args.instruction, args.allow_sensitive);
      const level = resolveLevel(args.previous_interaction_id, args.level as ResearchLevel);
      // Carry the chart preference down the planning chain so it's still known
      // at approval time.
      const visualization = resolveVisualization(args.previous_interaction_id);
      const interaction = await gemini.refinePlan({
        previousInteractionId: args.previous_interaction_id,
        instruction: args.instruction,
        level,
      });
      upsertJob({
        id: interaction.id,
        level,
        mode: "planning",
        status: interaction.status,
        visualization,
      });
      return text({
        interaction_id: interaction.id,
        status: interaction.status,
        mode: "planning",
        next_step: "Poll for the refined plan, then refine again or approve.",
      });
    } catch (err) {
      log(`refine failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// 3) APPROVE PLAN ------------------------------------------------------------
server.registerTool(
  "deep_research_approve_plan",
  {
    title: "Approve Research Plan",
    description:
      "Approve the current plan and start the actual research run. Returns a new " +
      "interaction_id to poll for the final report.",
    inputSchema: {
      previous_interaction_id: z.string().describe("The id of the (refined) plan to approve."),
      level: z.enum(["fast", "max"]).default("fast"),
      confirm_high_cost: z.boolean().default(false),
    },
  },
  async (args) => {
    try {
      const level = resolveLevel(args.previous_interaction_id, args.level as ResearchLevel);
      if (level === "max" && !args.confirm_high_cost) {
        return errorText(
          `This plan runs at level='max' (~${COST_ESTIMATES.max}). Re-run with confirm_high_cost=true.`,
        );
      }
      const visualization = resolveVisualization(args.previous_interaction_id);
      const interaction = await gemini.approvePlan({
        previousInteractionId: args.previous_interaction_id,
        level,
        visualization,
      });
      upsertJob({
        id: interaction.id,
        level,
        mode: "research",
        status: interaction.status,
        visualization,
      });
      return text({
        interaction_id: interaction.id,
        status: interaction.status,
        mode: "research",
        estimated_cost: COST_ESTIMATES[level],
        next_step: "Poll with deep_research_poll in a later turn.",
      });
    } catch (err) {
      log(`approve failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// 4) POLL --------------------------------------------------------------------
server.registerTool(
  "deep_research_poll",
  {
    title: "Poll Deep Research",
    description:
      "Check a research/plan task. Waits up to wait_seconds (bounded) for completion, " +
      "then returns. If still running, returns status so you can call again later. " +
      "On completion returns the report markdown and paths to any generated charts.",
    inputSchema: {
      interaction_id: z.string(),
      wait_seconds: z
        .number()
        .min(0)
        .max(MAX_WAIT_SECONDS)
        .default(DEFAULT_WAIT_SECONDS)
        .describe(`Max seconds to wait this call (0–${MAX_WAIT_SECONDS}).`),
      output_dir: z
        .string()
        .optional()
        .describe("Directory for generated charts. Defaults to ./deep-research-output."),
    },
  },
  async (args) => {
    const started = Date.now();
    const deadline = started + Math.min(args.wait_seconds, MAX_WAIT_SECONDS) * 1000;
    const outputDir = args.output_dir ?? DEFAULT_OUTPUT_DIR;

    try {
      let interaction = await gemini.getInteraction(args.interaction_id);
      while (
        interaction.status === "in_progress" &&
        Date.now() + POLL_INTERVAL_MS < deadline
      ) {
        await sleep(POLL_INTERVAL_MS);
        interaction = await gemini.getInteraction(args.interaction_id);
      }

      const elapsed = Math.round((Date.now() - started) / 1000);
      const result = buildPollResult(interaction, elapsed, outputDir);
      upsertJob({
        id: interaction.id,
        status: result.storeStatus,
        ...(result.kind === "ok" && result.completed
          ? { completed_at: new Date().toISOString() }
          : {}),
      });
      return result.kind === "error" ? errorText(result.message) : text(result.payload);
    } catch (err) {
      log(`poll failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// 5) FOLLOW-UP ---------------------------------------------------------------
server.registerTool(
  "deep_research_followup",
  {
    title: "Follow up on a report",
    description:
      "Ask a clarifying / elaboration question about a COMPLETED report without " +
      "re-running research. Returns the answer synchronously.",
    inputSchema: {
      previous_interaction_id: z.string().describe("The id of the completed research interaction."),
      question: z.string(),
      allow_sensitive: z.boolean().default(false),
    },
  },
  async (args) => {
    try {
      assertNoSecrets(args.question, args.allow_sensitive);
      const interaction = await gemini.followUp({
        previousInteractionId: args.previous_interaction_id,
        question: args.question,
      });
      const answer =
        interaction.outputText?.trim() ||
        interaction.outputs
          .filter((o) => o.type === "text" && o.text)
          .map((o) => o.text!.trim())
          .join("\n\n")
          .trim();
      return text({ answer: answer || "(no text returned)" });
    } catch (err) {
      log(`followup failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// 6) LIST --------------------------------------------------------------------
server.registerTool(
  "deep_research_list",
  {
    title: "List recent research jobs",
    description: "List recent Deep Research jobs tracked locally (id, query, level, status).",
    inputSchema: {
      limit: z.number().min(1).max(50).default(10),
    },
  },
  async (args) => {
    try {
      return text({ jobs: listJobs(args.limit) });
    } catch (err) {
      return errorText((err as Error).message);
    }
  },
);

// 7) CANCEL ------------------------------------------------------------------
server.registerTool(
  "deep_research_cancel",
  {
    title: "Cancel Deep Research",
    description:
      "Cancel a running background research/plan task. Only affects tasks still " +
      "in progress. Note: compute already consumed before cancellation may still " +
      "be billed; cancelling stops further work and further cost.",
    inputSchema: {
      interaction_id: z.string().describe("The id of the in-progress interaction to cancel."),
    },
  },
  async (args) => {
    try {
      const interaction = await gemini.cancelInteraction(args.interaction_id);
      upsertJob({ id: interaction.id, status: interaction.status });
      return text({
        interaction_id: interaction.id,
        status: interaction.status,
        note: "Cancellation requested. Compute already consumed may still be billed; no further cost accrues.",
      });
    } catch (err) {
      log(`cancel failed: ${(err as Error).message}`);
      return errorText((err as Error).message);
    }
  },
);

// --- boot -------------------------------------------------------------------

async function main() {
  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    log("WARNING: neither GEMINI_API_KEY nor GOOGLE_API_KEY is set; tool calls will fail until one is.");
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("server started (stdio).");
}

main().catch((err) => {
  log(`fatal: ${(err as Error).message}`);
  process.exit(1);
});
