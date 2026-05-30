/**
 * constants.ts
 *
 * Single source of truth for everything that is likely to drift while the
 * Gemini Deep Research / Interactions API is in public beta: model strings,
 * cost estimates, and timing defaults.
 *
 * When Google bumps the preview date (e.g. `...-04-2026` -> `...-07-2026`)
 * or adjusts pricing, this is the ONLY file you should need to touch.
 */

import os from "node:os";
import path from "node:path";

export type ResearchLevel = "fast" | "max";

/** Agent strings for the Deep Research agent (Interactions API `agent` field). */
export const MODELS: Record<ResearchLevel, string> = {
  fast: "deep-research-preview-04-2026",
  max: "deep-research-max-preview-04-2026",
};

/**
 * Model used for *follow-up* questions on a completed report. Note this is a
 * plain model, NOT the agent: follow-ups run synchronously via
 * `interactions.create({ model, previous_interaction_id })`.
 */
export const FOLLOWUP_MODEL = "gemini-3.1-pro-preview";

/** Rough per-task cost bands published by Google (preview rates, will change). */
export const COST_ESTIMATES: Record<ResearchLevel, string> = {
  fast: "$1–$3 USD",
  max: "$3–$7 USD",
};

/** Human-readable description of each tier, surfaced in tool output. */
export const LEVEL_DESCRIPTION: Record<ResearchLevel, string> = {
  fast: "speed/efficiency tier; good for most cited reports",
  max: "maximum comprehensiveness; due-diligence / exhaustive landscapes",
};

/** Polling cadence and ceilings. */
export const POLL_INTERVAL_MS = 8_000;
/** Hard ceiling for a single bounded poll call, in seconds. Kept under the
 *  ~300s window most MCP clients allow a tool call to run. */
export const MAX_WAIT_SECONDS = 280;
export const DEFAULT_WAIT_SECONDS = 60;

/** Google's documented hard cap on a single research task. */
export const MAX_RESEARCH_MINUTES = 60;

/** Where generated charts/images are written (the terminal can't render base64). */
export const DEFAULT_OUTPUT_DIR = path.resolve(process.cwd(), "deep-research-output");

/** Local job registry location (a convenience index, not the source of truth). */
export const STORE_DIR = path.join(os.homedir(), ".gemini-deep-research-mcp");
export const STORE_FILE = path.join(STORE_DIR, "jobs.json");
export const STORE_PRUNE_DAYS = 14;
