// End-to-end coverage that composes the real v2 parsing pipeline
// (normalize -> extractReport) and pins the citation dedupe behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalize } from "../dist/gemini.js";
import { extractReport } from "../dist/format.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dr-pipeline-"));
}

test("v2 steps -> normalize -> extractReport keeps text around an inline chart and writes the chart", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const raw = {
    id: "i1",
    status: "completed",
    // The SDK's output_text would be only the trailing "OMEGA" (it stops at the
    // interleaved image); the full report must still survive.
    output_text: "OMEGA",
    steps: [
      { type: "thought", content: [{ type: "text", text: "internal thinking, must be excluded" }] },
      {
        type: "model_output",
        content: [
          { type: "text", text: "ALPHA SECTION" },
          { type: "image", data: Buffer.from("PNGBYTES").toString("base64"), mime_type: "image/png" },
          { type: "text", text: "OMEGA" },
        ],
      },
    ],
  };

  const interaction = normalize(raw);
  assert.equal(interaction.status, "completed");
  assert.ok(!interaction.outputs.some((o) => o.text === "internal thinking, must be excluded"),
    "thought-step text must be excluded");

  const report = extractReport(interaction, dir);
  assert.match(report.report_markdown, /ALPHA SECTION/, "head section before the chart must survive");
  assert.match(report.report_markdown, /OMEGA/, "tail section after the chart must survive");
  assert.equal(report.image_paths.length, 1, "the inline chart is written to disk");
  assert.ok(fs.existsSync(report.image_paths[0]), "chart file exists on disk");
  assert.equal(fs.readFileSync(report.image_paths[0]).toString(), "PNGBYTES");
});

test("citation dedupe keeps distinct same-named places and all source types", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const raw = {
    id: "i2",
    status: "completed",
    output_text: "body",
    steps: [
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "body",
            annotations: [
              { type: "url_citation", url: "https://a.com", title: "Web A" },
              { type: "place_citation", name: "Starbucks", place_id: "places/AAA" },
              { type: "place_citation", name: "Starbucks", place_id: "places/BBB" },
              { type: "file_citation", document_uri: "file://doc1", file_name: "Doc One" },
            ],
          },
        ],
      },
    ],
  };

  const report = extractReport(normalize(raw), dir);
  // 1 web + 2 distinct same-named places + 1 file = 4 sources, none collapsed.
  assert.equal(report.citations.length, 4);
  assert.ok(report.has_citations);
  const titles = report.citations.map((c) => c.title).sort();
  assert.deepEqual(titles, ["Doc One", "Starbucks", "Starbucks", "Web A"]);
  // The two places kept distinct refs (place_id) so they didn't dedupe to one.
  const placeRefs = report.citations.filter((c) => c.title === "Starbucks").map((c) => c.url).sort();
  assert.deepEqual(placeRefs, ["places/AAA", "places/BBB"]);
});
