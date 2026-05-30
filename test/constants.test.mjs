import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODELS,
  FOLLOWUP_MODEL,
  MAX_WAIT_SECONDS,
  DEFAULT_WAIT_SECONDS,
  POLL_INTERVAL_MS,
} from "../dist/constants.js";

test("model and timing constants match the verified API values", () => {
  assert.equal(MODELS.fast, "deep-research-preview-04-2026");
  assert.equal(MODELS.max, "deep-research-max-preview-04-2026");
  assert.equal(FOLLOWUP_MODEL, "gemini-3.1-pro-preview");
  assert.equal(MAX_WAIT_SECONDS, 280);
  assert.equal(DEFAULT_WAIT_SECONDS, 60);
  assert.equal(POLL_INTERVAL_MS, 8000);
});
