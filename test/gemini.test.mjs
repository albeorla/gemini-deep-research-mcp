import { test } from "node:test";
import assert from "node:assert/strict";
// Importing dist/gemini.js loads @google/genai but makes NO network call and
// needs NO API key. The client is lazy; normalize() never touches it.
import { normalize } from "../dist/gemini.js";

test("normalize parses a v2 steps[] response (model_output only)", () => {
  const raw = {
    id: "ix_123",
    status: "completed",
    output_text: "REPORT",
    steps: [
      {
        type: "thought",
        content: [{ type: "text", text: "thinking" }],
      },
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "REPORT",
            annotations: [{ type: "url_citation", url: "https://a.com", title: "A" }],
          },
          { type: "image", data: "aGk=", mime_type: "image/png" },
        ],
      },
    ],
  };

  const n = normalize(raw);

  assert.equal(n.id, "ix_123");
  assert.equal(n.status, "completed");
  assert.equal(n.outputText, "REPORT");

  // Thought step must be excluded: only the 2 model_output parts survive.
  assert.equal(n.outputs.length, 2, "thought content must be excluded");
  assert.ok(
    !n.outputs.some((p) => p.text === "thinking"),
    "thought text must not leak into outputs",
  );

  const textPart = n.outputs.find((p) => p.type === "text");
  assert.equal(textPart.text, "REPORT");
  assert.deepEqual(textPart.citations, [{ url: "https://a.com", title: "A" }]);

  const imagePart = n.outputs.find((p) => p.type === "image");
  assert.equal(imagePart.data, "aGk=");
  assert.equal(imagePart.mimeType, "image/png", "mime_type maps to mimeType");
  assert.equal(imagePart.uri, undefined);
});

test("normalize falls back to legacy outputs[] when steps absent", () => {
  const raw = {
    id: "ix_legacy",
    status: "completed",
    outputs: [{ type: "text", text: "OLD" }],
  };

  const n = normalize(raw);

  assert.equal(n.outputs.length, 1);
  assert.equal(n.outputs[0].type, "text");
  assert.equal(n.outputs[0].text, "OLD");
  // No output_text on the legacy shape.
  assert.equal(n.outputText, undefined);
});

test("normalize passes through every known status", () => {
  for (const status of [
    "in_progress",
    "requires_action",
    "completed",
    "failed",
    "cancelled",
    "incomplete",
    "budget_exceeded",
  ]) {
    assert.equal(normalize({ id: "x", status }).status, status);
  }
});

test("normalize maps an unrecognized status to 'unknown'", () => {
  assert.equal(normalize({ id: "x", status: "some_new_state" }).status, "unknown");
  assert.equal(normalize({ id: "x" }).status, "unknown", "missing status -> unknown");
});

test("normalize handles a uri-only image part (no inline data)", () => {
  const raw = {
    id: "ix_uri",
    status: "completed",
    steps: [
      {
        type: "model_output",
        content: [
          { type: "image", uri: "https://charts.example/c.png", mime_type: "image/png" },
        ],
      },
    ],
  };

  const n = normalize(raw);
  const img = n.outputs.find((p) => p.type === "image");
  assert.equal(img.uri, "https://charts.example/c.png");
  assert.equal(img.data, undefined, "uri-only image must have no inline data");
});

test("normalize defaults id to '' and error to null when absent", () => {
  const n = normalize({ status: "completed" });
  assert.equal(n.id, "");
  assert.equal(n.error, null);
});

test("normalize keeps only annotations that name a source", () => {
  const raw = {
    id: "ix_ann",
    status: "completed",
    steps: [
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "body",
            annotations: [
              { type: "url_citation", url: "https://a.com", title: "A" },
              { type: "noise" }, // no url and no title -> dropped
            ],
          },
        ],
      },
    ],
  };
  const n = normalize(raw);
  const textPart = n.outputs.find((p) => p.type === "text");
  assert.equal(textPart.citations.length, 1);
  assert.equal(textPart.citations[0].url, "https://a.com");
});

test("normalize returns empty outputs when neither steps nor outputs present", () => {
  const n = normalize({ id: "x", status: "in_progress" });
  assert.deepEqual(n.outputs, []);
  assert.equal(n.outputText, undefined);
});

// CASE B — citation coverage. The annotation union has three source-bearing
// shapes: web URL citations (url/title), file-search citations (document_uri/
// file_name), and Maps/place citations (name). All three must be captured and
// normalized to {url, title} so file and place sources aren't silently dropped.
test("normalize captures url, file, and place citations and maps all three", () => {
  const raw = {
    id: "ix_cites",
    status: "completed",
    steps: [
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "body",
            annotations: [
              { type: "url_citation", url: "https://a.com", title: "Web A" },
              { type: "file_citation", document_uri: "gs://bucket/doc.pdf", file_name: "doc.pdf" },
              { type: "place_citation", name: "Central Library" },
            ],
          },
        ],
      },
    ],
  };

  const n = normalize(raw);
  const textPart = n.outputs.find((p) => p.type === "text");
  assert.equal(textPart.citations.length, 3, "all three source-bearing annotations kept");

  // url_citation: url and title pass straight through.
  assert.deepEqual(textPart.citations[0], { url: "https://a.com", title: "Web A" });
  // file_citation: url <- document_uri, title <- file_name.
  assert.deepEqual(textPart.citations[1], { url: "gs://bucket/doc.pdf", title: "doc.pdf" });
  // place_citation: no url -> undefined; title <- name.
  assert.deepEqual(textPart.citations[2], { url: undefined, title: "Central Library" });
});

// CASE E — malformed model_output steps must not throw. A step with no content,
// a step whose content is a string instead of an array, and a well-formed step
// can all arrive together during beta schema drift. Only the valid text part
// should survive; the bad steps are skipped, not fatal.
test("normalize skips malformed model_output steps without throwing", () => {
  const raw = {
    id: "ix_malformed",
    status: "completed",
    steps: [
      { type: "model_output" }, // no content at all
      { type: "model_output", content: "oops" }, // content is a string, not an array
      { type: "model_output", content: [{ type: "text", text: "good" }] }, // valid
    ],
  };

  let n;
  assert.doesNotThrow(() => {
    n = normalize(raw);
  });
  assert.equal(n.outputs.length, 1, "only the one valid text part survives");
  assert.equal(n.outputs[0].type, "text");
  assert.equal(n.outputs[0].text, "good");
});
