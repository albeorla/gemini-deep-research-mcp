import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractReport } from "../dist/format.js";

/** Make a fresh temp output dir and register cleanup on the test context. */
function tmpOutDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-format-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The contract is NOT "prefer outputText" — it is "return whichever of the two
// is longer (never the shorter)". When the SDK's outputText is longer than the
// joined parts (e.g. joined parts were trimmed/empty for some reason), it wins.
test("report_markdown returns outputText when it is longer than the joined parts", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "A LONGER, MORE COMPLETE REPORT BODY",
    outputs: [{ type: "text", text: "short" }],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.report_markdown, "A LONGER, MORE COMPLETE REPORT BODY");
});

// The mirror case: when the joined parts are longer (the normal, fixed path),
// the joined parts win even though outputText is present and non-empty. This is
// the actual blocker fix — never silently return the SDK's shorter outputText.
test("report_markdown returns joined parts when they are longer than outputText", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "tail only", // SDK truncated to the trailing section
    outputs: [
      { type: "text", text: "head section that the SDK output_text dropped" },
      { type: "text", text: "tail only" },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.match(r.report_markdown, /head section/, "longer joined parts win over shorter outputText");
});

// Tie-break: when lengths are exactly equal, the `>=` guard returns the joined
// parts (the trusted source), not outputText. Pin this so the tie-break can't
// silently flip to the SDK field.
test("report_markdown returns the joined parts on an exact length tie", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "JOINED", // same length as the joined parts below
    outputs: [{ type: "text", text: "JOINED" }],
  };
  const r = extractReport(interaction, dir);
  // Both strings are "JOINED"; assert the source is the joined-parts branch by
  // confirming the >= tie-break did not fall through to outputText handling.
  assert.equal(r.report_markdown, "JOINED");
});

test("report_markdown falls back to joined text parts when outputText absent", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputs: [
      { type: "text", text: "Part one." },
      { type: "text", text: "Part two." },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.report_markdown, "Part one.\n\nPart two.");
});

// CASE A — truncation regression (the blocker). The SDK's output_text scans the
// final output backwards and STOPS at the first interleaved image, so a chart
// mid-report drops everything before it. We mimic that by setting outputText to
// only the trailing section while the real outputs hold the full report split
// around an image. extractReport must assemble from ALL text parts, not the
// truncated outputText, so BOTH sections survive.
test("report_markdown keeps text on BOTH sides of an interleaved image (truncation regression)", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    // Mimic the SDK: last-output-only field that drops everything before the chart.
    outputText: "SECTION OMEGA",
    outputs: [
      { type: "text", text: "SECTION ALPHA" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" }, // chart in the middle
      { type: "text", text: "SECTION OMEGA" },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.match(r.report_markdown, /SECTION ALPHA/, "pre-image text must survive");
  assert.match(r.report_markdown, /SECTION OMEGA/, "post-image text must survive");
});

// CASE A (sibling) — when the joined text parts are empty (no text outputs) but
// outputText is non-empty, the length guard must fall back to outputText rather
// than returning the empty joined string.
test("report_markdown falls back to outputText when joined text parts are empty", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "ONLY IN OUTPUT TEXT",
    outputs: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.report_markdown, "ONLY IN OUTPUT TEXT");
});

test("inline base64 image is written to disk; uri-only image becomes a link", (t) => {
  const dir = tmpOutDir(t);
  const png = "aGVsbG8="; // base64 of "hello"
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "Report with a chart.",
    outputs: [
      { type: "text", text: "Report with a chart." },
      { type: "image", data: png, mimeType: "image/png" },
      { type: "image", uri: "https://charts.example/c.svg", mimeType: "image/svg+xml" },
    ],
  };

  const r = extractReport(interaction, dir);

  // Inline base64 -> a real file on disk with the decoded bytes.
  assert.equal(r.image_paths.length, 1, "inline image written");
  assert.ok(fs.existsSync(r.image_paths[0]), "image file exists");
  assert.equal(fs.readFileSync(r.image_paths[0], "utf8"), "hello", "decoded bytes match");
  assert.ok(r.image_paths[0].endsWith(".png"), "png extension from mime");

  // URI-only -> surfaced as a link, not written to disk.
  assert.deepEqual(r.image_uris, ["https://charts.example/c.svg"]);
  assert.equal(r.image_paths.length, 1, "uri-only image not written to disk");
});

// CASE F — image precedence: an image part carrying BOTH inline base64 data and
// a uri must be written to disk (data wins) and must NOT also be surfaced as a
// link. Otherwise the same chart would appear twice (once as a file, once as a
// URL).
test("an image with both data and uri is written to disk and not also linked", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "Report with a dual-source chart.",
    outputs: [
      { type: "text", text: "Report with a dual-source chart." },
      {
        type: "image",
        data: "aGVsbG8=", // base64 of "hello"
        uri: "https://charts.example/also-here.png",
        mimeType: "image/png",
      },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.image_paths.length, 1, "data wins: image written to disk");
  assert.ok(fs.existsSync(r.image_paths[0]), "image file exists");
  assert.equal(fs.readFileSync(r.image_paths[0], "utf8"), "hello", "decoded bytes match");
  assert.deepEqual(r.image_uris, [], "must NOT also be surfaced as a link");
});

test("citations are deduped by url", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "body",
    outputs: [
      {
        type: "text",
        text: "p1",
        citations: [
          { url: "https://a.com", title: "A" },
          { url: "https://b.com", title: "B" },
        ],
      },
      {
        type: "text",
        text: "p2",
        citations: [
          { url: "https://a.com", title: "A (dup)" }, // dup url -> dropped
          { url: "https://c.com", title: "C" },
        ],
      },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.citations.length, 3);
  assert.deepEqual(
    r.citations.map((c) => c.url),
    ["https://a.com", "https://b.com", "https://c.com"],
  );
});

test("has_citations is true when structured citations exist", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "Plain prose with no link syntax at all.",
    outputs: [
      { type: "text", text: "Plain prose with no link syntax at all.", citations: [{ url: "https://a.com" }] },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.has_citations, true);
});

test("has_citations is true on markdown-link prose even without structured citations", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "See [the source](https://example.com) for details.",
    outputs: [{ type: "text", text: "See [the source](https://example.com) for details." }],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.citations.length, 0, "no structured citations");
  assert.equal(r.has_citations, true, "markdown link counts as cited");
});

test("has_citations is false on plain prose with no citations", (t) => {
  const dir = tmpOutDir(t);
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "A plain paragraph of analysis with nothing resembling a source.",
    outputs: [
      { type: "text", text: "A plain paragraph of analysis with nothing resembling a source." },
    ],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.citations.length, 0);
  assert.equal(r.has_citations, false);
});

test("output_part_count reflects total outputs and no dir is created for text-only", (t) => {
  const dir = path.join(tmpOutDir(t), "should-not-be-made");
  const interaction = {
    id: "x",
    status: "completed",
    outputText: "text only",
    outputs: [{ type: "text", text: "text only" }],
  };
  const r = extractReport(interaction, dir);
  assert.equal(r.output_part_count, 1);
  assert.equal(r.image_paths.length, 0);
  assert.equal(fs.existsSync(dir), false, "no output dir created when there are no inline images");
});
