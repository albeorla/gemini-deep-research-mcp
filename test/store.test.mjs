import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// IMPORTANT: store.js -> constants.js computes STORE_DIR from os.homedir() AT
// MODULE LOAD. We must point HOME at a fresh temp dir BEFORE importing, and use
// a DYNAMIC import so the binding happens after the env is sandboxed. A static
// import at the top of the file would bind the real home dir first.
const realHome = process.env.HOME;
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "dr-store-home-"));
process.env.HOME = sandboxHome;

const { upsertJob, getJob, listJobs } = await import("../dist/store.js");
const storeFile = path.join(sandboxHome, ".gemini-deep-research-mcp", "jobs.json");

test.after(() => {
  process.env.HOME = realHome;
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

test("upsertJob writes to the sandboxed home, not the real one", () => {
  upsertJob({ id: "job-a", query: "first query" });
  assert.ok(fs.existsSync(storeFile), "store file lives under the sandbox HOME");
  // Sanity: the real home must NOT be where we wrote.
  assert.notEqual(path.dirname(path.dirname(storeFile)), realHome);
});

test("upsertJob applies defaults for unspecified fields", () => {
  const rec = getJob("job-a");
  assert.equal(rec.id, "job-a");
  assert.equal(rec.query, "first query");
  assert.equal(rec.level, "fast", "default level");
  assert.equal(rec.mode, "research", "default mode");
  assert.equal(rec.status, "in_progress", "default status");
  assert.ok(rec.created_at, "created_at set");
  assert.ok(rec.updated_at, "updated_at set");
});

test("upsertJob merges into an existing record without clobbering set fields", async () => {
  const before = getJob("job-a");
  // A status-only update must keep query/level/mode/created_at.
  await new Promise((r) => setTimeout(r, 5)); // ensure updated_at can advance
  upsertJob({ id: "job-a", status: "completed" });
  const after = getJob("job-a");

  assert.equal(after.status, "completed", "new field applied");
  assert.equal(after.query, "first query", "existing query preserved");
  assert.equal(after.level, "fast", "existing level preserved");
  assert.equal(after.created_at, before.created_at, "created_at preserved on merge");
  assert.notEqual(after.updated_at, undefined);
});

test("getJob returns undefined for an unknown id", () => {
  assert.equal(getJob("does-not-exist"), undefined);
});

test("listJobs orders newest-first by created_at and respects the limit", () => {
  // Seed records with explicit, ordered created_at timestamps. They must stay
  // INSIDE the 14-day prune window (relative to "now") or prune() drops them.
  const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
  upsertJob({ id: "old", query: "o", created_at: daysAgo(10) });
  upsertJob({ id: "mid", query: "m", created_at: daysAgo(5) });
  upsertJob({ id: "new", query: "n", created_at: daysAgo(1) });

  const all = listJobs(100);
  const idx = (id) => all.findIndex((r) => r.id === id);
  // Relative ordering among the records we seeded must be newest-first.
  // (job-a/job-b from earlier tests carry a real "now" created_at and may sort
  // ahead of these; we only assert the order of our three seeds.)
  assert.ok(idx("new") < idx("mid"), "newest before middle");
  assert.ok(idx("mid") < idx("old"), "middle before oldest");

  // The limit truncates the list; the global newest-first invariant means the
  // truncated head equals the head of the full sorted list.
  const limited = listJobs(2);
  assert.equal(limited.length, 2, "limit respected");
  assert.deepEqual(
    limited.map((r) => r.id),
    all.slice(0, 2).map((r) => r.id),
    "limited list is the head of the fully sorted list",
  );
  // And the global head must be the most-recently-created record overall.
  const newestCreatedAt = all.reduce(
    (max, r) => (r.created_at > max ? r.created_at : max),
    all[0].created_at,
  );
  assert.equal(limited[0].created_at, newestCreatedAt, "head is the newest record");
});

// The chart preference set at `start` must survive every later status-only
// update so plan approval can re-assert it (the API defaults visualization off).
test("upsertJob persists visualization=true and a status-only update does not clobber it", () => {
  upsertJob({ id: "viz-on", mode: "planning", visualization: true });
  assert.equal(getJob("viz-on").visualization, true, "visualization persisted on start");
  // A poll/refine that updates only the status must NOT drop the flag.
  upsertJob({ id: "viz-on", status: "requires_action" });
  assert.equal(getJob("viz-on").visualization, true, "visualization survives a status-only update");
});

// A user who explicitly chose NO charts (false) must stay false, and a job that
// never set the field must read back undefined — so resolveVisualization can
// tell "chose false" apart from "never set".
test("upsertJob keeps visualization=false distinct from an unset value", () => {
  upsertJob({ id: "viz-off", mode: "planning", visualization: false });
  assert.equal(getJob("viz-off").visualization, false, "explicit false persisted");
  upsertJob({ id: "viz-off", status: "requires_action" });
  assert.equal(getJob("viz-off").visualization, false, "false survives a status-only update");

  upsertJob({ id: "viz-unset", mode: "planning" });
  assert.equal(getJob("viz-unset").visualization, undefined, "never-set reads back undefined");
});

test("upsertJob prunes records older than the prune window", () => {
  // STORE_PRUNE_DAYS is 14. A record created 30 days ago must be dropped the
  // next time upsertJob runs (prune happens inside load->prune on write).
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  upsertJob({ id: "stale", query: "stale", created_at: old });
  // Trigger a fresh upsert so prune() runs over the loaded store.
  upsertJob({ id: "fresh", query: "fresh" });

  assert.equal(getJob("stale"), undefined, "old record pruned");
  assert.ok(getJob("fresh"), "fresh record retained");
});
