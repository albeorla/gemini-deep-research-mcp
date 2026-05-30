/**
 * gemini.ts — The schema-drift firewall.
 *
 * EVERY call into the Gemini Interactions API and EVERY read of its response
 * shape happens in this file. The rest of the server speaks in our own small,
 * stable types (`NormalizedInteraction`). When the beta API changes a field
 * name or nests something differently, you patch it here and nowhere else.
 *
 * The `interactions` namespace is a new beta surface; the installed SDK's
 * published types may not declare it yet, so we access it through a narrow
 * cast (`ix()`) rather than fighting the type checker over a moving target.
 *
 * Docs: https://ai.google.dev/gemini-api/docs/deep-research
 */

import { GoogleGenAI } from "@google/genai";
import { MODELS, FOLLOWUP_MODEL, type ResearchLevel } from "./constants.js";

// ---------------------------------------------------------------------------
// Our stable internal shape. Nothing outside gemini.ts/format.ts should read
// the raw SDK object.
// ---------------------------------------------------------------------------

/**
 * The full set of statuses the Interactions API can report (verified against
 * @google/genai 2.7.0). `requires_action` is what a collaborative-planning run
 * reaches when the plan is ready and awaiting approval; `incomplete` /
 * `budget_exceeded` are tasks that stopped before finishing (time / cost cap).
 * We keep "unknown" as a forward-compatible catch-all so a future status never
 * silently looks like success.
 */
export type InteractionStatus =
  | "in_progress"
  | "requires_action"
  | "completed"
  | "failed"
  | "cancelled"
  | "incomplete"
  | "budget_exceeded"
  | "unknown";

/** A citation pulled from a text part's `annotations` (e.g. URLCitation). */
export interface Citation {
  url?: string;
  title?: string;
}

export interface OutputPart {
  type: "text" | "image" | string;
  text?: string;
  /** base64 image payload (present when type === "image" and delivered inline) */
  data?: string;
  /** image delivered by reference (URI) instead of inline base64 */
  uri?: string;
  mimeType?: string;
  /** structured citations attached to a text part by the agent */
  citations?: Citation[];
}

export interface NormalizedInteraction {
  id: string;
  status: InteractionStatus;
  /**
   * SDK convenience field: concatenated text from the final model output. This
   * is the cleanest source for the report/plan markdown. Present on v2 (`steps`)
   * responses; undefined on the legacy schema, where we fall back to `outputs`.
   */
  outputText?: string;
  outputs: OutputPart[];
  error?: string | null;
}

/** Real statuses returned by the API; anything else normalizes to "unknown". */
const KNOWN_STATUSES: readonly string[] = [
  "in_progress",
  "requires_action",
  "completed",
  "failed",
  "cancelled",
  "incomplete",
  "budget_exceeded",
];

export interface ResearchTool {
  type: "google_search" | "url_context" | "code_execution" | "file_search" | "mcp_server";
  // file_search
  file_search_store_names?: string[];
  // mcp_server
  name?: string;
  url?: string;
  headers?: Record<string, string>;
  allowed_tools?: string[];
}

// ---------------------------------------------------------------------------
// Client (lazy, so the process can start even before the key is read).
// ---------------------------------------------------------------------------

let _client: GoogleGenAI | null = null;

function client(): GoogleGenAI {
  if (_client) return _client;
  // Accept either name: GEMINI_API_KEY is our documented variable, but the
  // @google/genai SDK conventionally also reads GOOGLE_API_KEY, so we honor it
  // as a fallback to match users' existing environments.
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY (or GOOGLE_API_KEY) is not set. Deep Research is a paid-tier " +
        "feature; set the key in your environment or in the MCP server's env config.",
    );
  }
  _client = new GoogleGenAI({ apiKey });
  return _client;
}

/** Narrow escape hatch for the beta `interactions` namespace. */
function ix(): any {
  return (client() as any).interactions;
}

// ---------------------------------------------------------------------------
// Normalization: the one place that knows the raw response layout.
// ---------------------------------------------------------------------------

/** Map a single raw content part (`TextContent`/`ImageContent`/…) to our shape. */
function mapContentPart(o: any): OutputPart {
  return {
    type: o?.type ?? "text",
    text: o?.text,
    data: o?.data,
    uri: o?.uri,
    mimeType: o?.mime_type ?? o?.mimeType,
    // Text parts carry citations in `annotations`, which is a union of:
    //   URLCitation   -> url, title
    //   FileCitation  -> document_uri, file_name   (no url/title)
    //   PlaceCitation -> name                       (no url/title)
    // Keep any annotation that identifies a source and normalize all three to
    // {url, title} so file-search and Maps citations aren't silently dropped.
    citations: Array.isArray(o?.annotations)
      ? o.annotations
          .filter(
            (a: any) => a?.url || a?.title || a?.document_uri || a?.file_name || a?.name,
          )
          .map((a: any) => ({
            // Fall back through the source-identifying fields so each citation
            // carries a stable, unique reference. place_id keeps two distinct
            // same-named Maps places from collapsing when they're deduped.
            url: a?.url ?? a?.document_uri ?? a?.place_id,
            title: a?.title ?? a?.file_name ?? a?.name,
          }))
      : undefined,
  };
}

/**
 * Flatten the model's textual/visual output into a flat OutputPart[].
 *
 * v2 schema (@google/genai >= 2): the response carries `steps[]`; the report
 * lives inside `model_output` steps as a `content[]` array. We deliberately keep
 * ONLY `model_output` content so thought summaries and tool-call steps never
 * pollute the report.
 *
 * Legacy schema (v1, removed by Google on 2026-06-08): a flat `outputs[]` array.
 * We still read it so the server keeps working if a call returns the old shape
 * during the beta transition.
 */
function extractOutputParts(raw: any): OutputPart[] {
  if (Array.isArray(raw?.steps)) {
    const parts: OutputPart[] = [];
    for (const step of raw.steps) {
      if (step?.type === "model_output" && Array.isArray(step?.content)) {
        for (const part of step.content) parts.push(mapContentPart(part));
      }
    }
    return parts;
  }
  if (Array.isArray(raw?.outputs)) {
    return raw.outputs.map(mapContentPart);
  }
  return [];
}

/**
 * Convert a raw Interaction (either schema) into our stable shape. Exported so
 * the response-parsing layer — the part most exposed to beta schema drift — can
 * be unit-tested directly without a live API call.
 */
export function normalize(raw: any): NormalizedInteraction {
  const rawStatus = raw?.status as string | undefined;
  const status: InteractionStatus =
    rawStatus && KNOWN_STATUSES.includes(rawStatus)
      ? (rawStatus as InteractionStatus)
      : "unknown";

  // The non-streaming Interaction has no top-level `error` field; we read it
  // defensively in case the API adds one, but failure detail is surfaced from
  // the output text by the caller.
  return {
    id: raw?.id ?? "",
    status,
    outputText: typeof raw?.output_text === "string" ? raw.output_text : undefined,
    outputs: extractOutputParts(raw),
    error: raw?.error ?? null,
  };
}

function modelForLevel(level: ResearchLevel): string {
  return MODELS[level];
}

// ---------------------------------------------------------------------------
// Public operations. Each maps to one documented capability.
// ---------------------------------------------------------------------------

interface StartArgs {
  query: string;
  level: ResearchLevel;
  collaborativePlanning: boolean;
  visualization: boolean;
  tools?: ResearchTool[];
}

/** Start a research run (or a planning turn if collaborativePlanning=true). */
export async function startResearch(args: StartArgs): Promise<NormalizedInteraction> {
  const raw = await ix().create({
    agent: modelForLevel(args.level),
    input: args.query,
    background: true,
    // background execution requires server-side state.
    store: true,
    agent_config: {
      type: "deep-research",
      thinking_summaries: "auto",
      visualization: args.visualization ? "auto" : "off",
      collaborative_planning: args.collaborativePlanning,
    },
    ...(args.tools && args.tools.length ? { tools: args.tools } : {}),
  });
  return normalize(raw);
}

/** Refine a proposed plan; stays in planning mode. */
export async function refinePlan(args: {
  previousInteractionId: string;
  instruction: string;
  level: ResearchLevel;
}): Promise<NormalizedInteraction> {
  const raw = await ix().create({
    agent: modelForLevel(args.level),
    input: args.instruction,
    previous_interaction_id: args.previousInteractionId,
    background: true,
    store: true,
    agent_config: {
      type: "deep-research",
      thinking_summaries: "auto",
      collaborative_planning: true,
    },
  });
  return normalize(raw);
}

/** Approve the current plan and kick off the actual research run. */
export async function approvePlan(args: {
  previousInteractionId: string;
  level: ResearchLevel;
  visualization: boolean;
}): Promise<NormalizedInteraction> {
  const raw = await ix().create({
    agent: modelForLevel(args.level),
    input: "The plan looks good. Proceed with the full research.",
    previous_interaction_id: args.previousInteractionId,
    background: true,
    store: true,
    agent_config: {
      type: "deep-research",
      thinking_summaries: "auto",
      // The API defaults visualization to "off", so we must re-assert the user's
      // original choice here or an approved run silently drops its charts.
      visualization: args.visualization ? "auto" : "off",
      collaborative_planning: false,
    },
  });
  return normalize(raw);
}

/** Poll a single interaction's current state. */
export async function getInteraction(id: string): Promise<NormalizedInteraction> {
  const raw = await ix().get(id);
  return normalize(raw);
}

/**
 * Cancel a running background interaction. Only affects tasks still
 * in_progress; the API exposes `interactions.cancel(id)`. Compute already
 * consumed may still bill.
 */
export async function cancelInteraction(id: string): Promise<NormalizedInteraction> {
  const raw = await ix().cancel(id);
  return normalize(raw);
}

/**
 * Ask a follow-up question about a *completed* report. This runs against a
 * plain model (not the agent) and returns synchronously.
 */
export async function followUp(args: {
  previousInteractionId: string;
  question: string;
}): Promise<NormalizedInteraction> {
  const raw = await ix().create({
    model: FOLLOWUP_MODEL,
    input: args.question,
    previous_interaction_id: args.previousInteractionId,
  });
  return normalize(raw);
}
