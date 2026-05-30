import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPollResult } from "../dist/poll.js";

/** Fresh temp output dir, auto-cleaned after the test. */
function tmpOutDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-poll-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// CASE C — one branch per interaction status. buildPollResult is the pure
// dispatch that decides what Claude/the user sees for each status, so every
// branch needs a direct unit test.

test("completed -> ok with report markdown, citations, and verify note", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "ix",
    status: "completed",
    outputText: "FINAL REPORT",
    outputs: [
      {
        type: "text",
        text: "FINAL REPORT",
        citations: [{ url: "https://a.com", title: "A" }],
      },
    ],
  };

  const r = buildPollResult(interaction, 42, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.completed, true, "completed run sets completed_at");
  assert.equal(r.storeStatus, "completed");
  assert.equal(r.payload.status, "completed");
  assert.equal(r.payload.elapsed_seconds, 42);
  assert.match(r.payload.report_markdown, /FINAL REPORT/);
  assert.equal(r.payload.has_citations, true);
  assert.equal(r.payload.citations.length, 1);
  assert.ok(r.payload.verify, "verify note present");
});

test("requires_action -> ok plan with go-ahead wording and no completed flag", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "ix",
    status: "requires_action",
    outputText: "RESEARCH PLAN",
    outputs: [{ type: "text", text: "RESEARCH PLAN" }],
  };

  const r = buildPollResult(interaction, 7, dir);
  assert.equal(r.kind, "ok");
  assert.ok(!r.completed, "plan stage must NOT set completed");
  assert.equal(r.storeStatus, "requires_action");
  assert.equal(r.payload.status, "requires_action");
  assert.match(r.payload.plan_markdown, /RESEARCH PLAN/);
  assert.match(
    r.payload.next_step,
    /no research cost has been committed/,
    "plan note must reassure no spend yet",
  );
});

test("failed -> error with 'Research failed:' and detail from model text when error null", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "ix",
    status: "failed",
    error: null, // no structured error -> detail must come from output text
    outputs: [{ type: "text", text: "rate limit exceeded" }],
  };

  const r = buildPollResult(interaction, 3, dir);
  assert.equal(r.kind, "error");
  assert.equal(r.storeStatus, "failed");
  assert.ok(r.message.startsWith("Research failed:"), "message prefix");
  assert.match(r.message, /rate limit exceeded/, "detail recovered from model text parts");
});

test("cancelled -> ok with a cancellation note", (t) => {
  const dir = tmpOutDir(t);
  const interaction = { id: "ix", status: "cancelled", outputs: [] };

  const r = buildPollResult(interaction, 5, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.storeStatus, "cancelled");
  assert.equal(r.payload.status, "cancelled");
  assert.ok(r.payload.note, "cancellation note present");
  assert.match(r.payload.note, /cancelled/i);
});

test("incomplete -> ok with partial-output note and any partial report", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "ix",
    status: "incomplete",
    outputText: "partial findings so far",
    outputs: [{ type: "text", text: "partial findings so far" }],
  };

  const r = buildPollResult(interaction, 99, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.storeStatus, "incomplete");
  assert.equal(r.payload.status, "incomplete");
  assert.match(r.payload.report_markdown, /partial findings/);
  assert.match(r.payload.note, /partial/i, "note flags partial output");
});

test("budget_exceeded -> ok and the note specifically mentions budget", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "ix",
    status: "budget_exceeded",
    outputText: "got this far before the cap",
    outputs: [{ type: "text", text: "got this far before the cap" }],
  };

  const r = buildPollResult(interaction, 120, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.storeStatus, "budget_exceeded");
  assert.equal(r.payload.status, "budget_exceeded");
  assert.match(r.payload.note, /partial/i, "still flags partial output");
  assert.match(r.payload.note, /budget/i, "budget_exceeded note names the budget cause");
});

test("in_progress -> ok and tells the caller it is still running", (t) => {
  const dir = tmpOutDir(t);
  const interaction = { id: "ix", status: "in_progress", outputs: [] };

  const r = buildPollResult(interaction, 8, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.storeStatus, "in_progress");
  assert.equal(r.payload.status, "in_progress");
  assert.match(r.payload.next_step, /Still running/, "in_progress uses the still-running message");
});

test("unknown -> ok with the distinct unrecognized-status message, NOT 'still running'", (t) => {
  const dir = tmpOutDir(t);
  const interaction = { id: "ix", status: "unknown", outputs: [] };

  const r = buildPollResult(interaction, 11, dir);
  assert.equal(r.kind, "ok");
  assert.equal(r.storeStatus, "unknown");
  assert.equal(r.payload.status, "unknown");
  assert.match(
    r.payload.next_step,
    /does not recognize/,
    "unknown gets its own distinct message",
  );
  assert.doesNotMatch(
    r.payload.next_step,
    /Still running/,
    "unknown must NOT masquerade as still running (would loop forever on a terminal state)",
  );
});

// CASE D — failed-detail fallbacks.

test("failed with no text parts and error null -> message ends with the generic no-detail string", (t) => {
  const dir = tmpOutDir(t);
  const interaction = { id: "ix", status: "failed", error: null, outputs: [] };

  const r = buildPollResult(interaction, 2, dir);
  assert.equal(r.kind, "error");
  assert.ok(
    r.message.endsWith("the API reported a failure with no detail"),
    `expected generic no-detail tail, got: ${r.message}`,
  );
});

test("failed with a long text part -> detail truncated to <= 500 chars", (t) => {
  const dir = tmpOutDir(t);
  const longText = "x".repeat(900);
  const interaction = {
    id: "ix",
    status: "failed",
    error: null,
    outputs: [{ type: "text", text: longText }],
  };

  const r = buildPollResult(interaction, 4, dir);
  assert.equal(r.kind, "error");
  const prefix = "Research failed: ";
  assert.ok(r.message.startsWith(prefix), "message prefix");
  const detail = r.message.slice(prefix.length);
  assert.ok(detail.length <= 500, `detail must be capped at 500 chars, got ${detail.length}`);
  assert.equal(detail.length, 500, "a 900-char failure detail is sliced to exactly 500");
});
