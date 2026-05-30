/**
 * poll.ts — Turn a finished/polled interaction into the user-facing payload.
 *
 * This is the ship-critical dispatch that decides what Claude (and the user)
 * sees for each of the seven interaction statuses. It is a pure function of
 * (interaction, elapsed, outputDir) so every branch can be unit-tested without
 * a live API call. index.ts owns the bounded polling loop and the side effects
 * (store writes, MCP framing); this module owns only the mapping.
 */

import { extractReport } from "./format.js";
import type { NormalizedInteraction } from "./gemini.js";

export interface PollOk {
  kind: "ok";
  /** Status to persist in the local job registry. */
  storeStatus: string;
  /** True only for a fully completed run (sets completed_at). */
  completed?: boolean;
  /** The JSON payload to return to the caller. */
  payload: Record<string, unknown>;
}

export interface PollErr {
  kind: "error";
  storeStatus: string;
  message: string;
}

export type PollResult = PollOk | PollErr;

const VERIFY_NOTE =
  "Before trusting these claims, confirm citations are present and " +
  "flag any source conflicts, uncertainty, or missing evidence to the user.";

const PLAN_NEXT_STEP =
  "This is a research PLAN awaiting your go-ahead — the full run has NOT started " +
  "and no research cost has been committed. Review it with the user, then call " +
  "deep_research_refine_plan to adjust it or deep_research_approve_plan to start " +
  "the full run.";

const STILL_RUNNING =
  "Still running. Call deep_research_poll again later (or tell the user you'll check back).";

const UNKNOWN_NEXT_STEP =
  "The API returned a status this server does not recognize. It may be a new " +
  "state; check the job directly or poll again, but do not assume it is still running.";

/** Map a polled interaction to the MCP response payload for its status. */
export function buildPollResult(
  interaction: NormalizedInteraction,
  elapsedSeconds: number,
  outputDir: string,
): PollResult {
  const status = interaction.status;

  if (status === "completed") {
    const report = extractReport(interaction, outputDir);
    return {
      kind: "ok",
      storeStatus: "completed",
      completed: true,
      payload: {
        status: "completed",
        elapsed_seconds: elapsedSeconds,
        report_markdown: report.report_markdown,
        chart_files: report.image_paths,
        chart_urls: report.image_uris,
        citations: report.citations,
        has_citations: report.has_citations,
        verify: VERIFY_NOTE,
      },
    };
  }

  // Collaborative planning: the agent produced a plan and is waiting for the
  // user to approve or refine it before committing to the full (paid) run.
  if (status === "requires_action") {
    const plan = extractReport(interaction, outputDir);
    return {
      kind: "ok",
      storeStatus: "requires_action",
      payload: {
        status: "requires_action",
        elapsed_seconds: elapsedSeconds,
        plan_markdown: plan.report_markdown,
        chart_files: plan.image_paths,
        chart_urls: plan.image_uris,
        next_step: PLAN_NEXT_STEP,
      },
    };
  }

  if (status === "failed") {
    const detail =
      interaction.error ||
      interaction.outputs
        .filter((o) => o.type === "text" && o.text)
        .map((o) => o.text!.trim())
        .join(" ")
        .slice(0, 500) ||
      "the API reported a failure with no detail";
    return { kind: "error", storeStatus: "failed", message: `Research failed: ${detail}` };
  }

  if (status === "cancelled") {
    return {
      kind: "ok",
      storeStatus: "cancelled",
      payload: {
        status: "cancelled",
        elapsed_seconds: elapsedSeconds,
        note: "This task was cancelled; no further results will be produced.",
      },
    };
  }

  // Stopped before finishing: `incomplete` (time cap) or `budget_exceeded`
  // (cost/token cap). Surface whatever partial output exists.
  if (status === "incomplete" || status === "budget_exceeded") {
    const report = extractReport(interaction, outputDir);
    const why =
      status === "budget_exceeded"
        ? "The task hit its cost/token budget before finishing."
        : "The task ended before fully completing (likely the time cap).";
    return {
      kind: "ok",
      storeStatus: status,
      payload: {
        status,
        elapsed_seconds: elapsedSeconds,
        report_markdown: report.report_markdown,
        chart_files: report.image_paths,
        chart_urls: report.image_uris,
        citations: report.citations,
        has_citations: report.has_citations,
        note: `${why} Any output above is partial — tell the user it may be incomplete.`,
      },
    };
  }

  // A status this server doesn't recognize (forward-compat). Do NOT imply it is
  // still running — a future terminal state would otherwise loop forever.
  if (status === "unknown") {
    return {
      kind: "ok",
      storeStatus: "unknown",
      payload: {
        status: "unknown",
        elapsed_seconds: elapsedSeconds,
        next_step: UNKNOWN_NEXT_STEP,
      },
    };
  }

  // in_progress: the only remaining case — tell Claude to poll again later.
  return {
    kind: "ok",
    storeStatus: status,
    payload: {
      status,
      elapsed_seconds: elapsedSeconds,
      next_step: STILL_RUNNING,
    },
  };
}
