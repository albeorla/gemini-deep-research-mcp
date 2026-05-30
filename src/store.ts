/**
 * store.ts — A convenience index, NOT the source of truth.
 *
 * Gemini holds the real interaction state server-side (we pass store=true).
 * This local JSON file just lets us list recent jobs and remember their level
 * across Claude Code restarts, so `/dr-status` and `deep_research_list` work.
 * If this file is deleted, nothing breaks — you just lose the local history.
 */

import fs from "node:fs";
import { STORE_DIR, STORE_FILE, STORE_PRUNE_DAYS, type ResearchLevel } from "./constants.js";

export interface JobRecord {
  id: string;
  query: string;
  level: ResearchLevel;
  mode: "planning" | "research";
  status: string;
  /** Whether the user asked for agent-generated charts. Persisted so plan
   *  approval/refinement can re-assert it (the API otherwise defaults it off). */
  visualization?: boolean;
  created_at: string;
  updated_at: string;
  completed_at?: string;
}

type Store = Record<string, JobRecord>;

function load(): Store {
  try {
    const txt = fs.readFileSync(STORE_FILE, "utf8");
    return JSON.parse(txt) as Store;
  } catch {
    return {};
  }
}

function save(store: Store): void {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    // Non-fatal: the registry is best-effort. Log to stderr only.
    console.error(`[store] failed to persist job registry: ${(err as Error).message}`);
  }
}

function prune(store: Store): Store {
  const cutoff = Date.now() - STORE_PRUNE_DAYS * 24 * 60 * 60 * 1000;
  for (const [id, rec] of Object.entries(store)) {
    if (new Date(rec.created_at).getTime() < cutoff) delete store[id];
  }
  return store;
}

export function upsertJob(
  partial: Pick<JobRecord, "id"> & Partial<JobRecord>,
): void {
  const store = prune(load());
  const now = new Date().toISOString();
  const existing = store[partial.id];
  // Layer order: defaults -> previously stored -> this update -> updated_at.
  const defaults: JobRecord = {
    id: partial.id,
    query: "",
    level: "fast",
    mode: "research",
    status: "in_progress",
    created_at: now,
    updated_at: now,
  };
  store[partial.id] = Object.assign(defaults, existing ?? {}, partial, { updated_at: now });
  save(store);
}

export function getJob(id: string): JobRecord | undefined {
  return load()[id];
}

export function listJobs(limit = 10): JobRecord[] {
  return Object.values(load())
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit);
}
