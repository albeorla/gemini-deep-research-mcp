/**
 * format.ts — Turning a finished interaction into something a terminal agent
 * can actually use.
 *
 * Three jobs:
 *  1. Assemble the markdown report from ALL model_output text parts (in
 *     `outputs`). We do NOT use the SDK's `output_text` as the source of truth:
 *     it scans the final output backwards and stops at the first interleaved
 *     image, so a report with a chart in the middle would be truncated. It is
 *     used only as a length-checked fallback.
 *  2. Write any agent-generated charts/images to disk and return paths, since
 *     a CLI can't render a base64 blob inline. Images delivered by URI instead
 *     of inline base64 are surfaced as links rather than silently dropped.
 *  3. Extract structured citations from text-part `annotations` so the caller
 *     can verify sources precisely instead of guessing from the prose.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Citation, NormalizedInteraction, OutputPart } from "./gemini.js";

export interface ExtractedReport {
  report_markdown: string;
  /** Local file paths for inline (base64) images written to disk. */
  image_paths: string[];
  /** URLs for images the agent returned by reference instead of inline. */
  image_uris: string[];
  /** Structured citations pulled from the agent's annotations. */
  citations: Citation[];
  output_part_count: number;
  /** True if structured citations exist OR the prose looks cited. */
  has_citations: boolean;
}

function mimeToExt(mime?: string): string {
  if (!mime) return "png";
  if (mime.includes("png")) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("svg")) return "svg";
  if (mime.includes("webp")) return "webp";
  return "png";
}

function looksLikeCitations(text: string): boolean {
  // Markdown links, footnote markers, or "Sources/References" headings.
  return (
    /\]\(https?:\/\//.test(text) ||
    /\[\d+\]/.test(text) ||
    /\b(sources|references|citations)\b/i.test(text)
  );
}

export function extractReport(
  interaction: NormalizedInteraction,
  outputDir: string,
): ExtractedReport {
  const textParts = interaction.outputs.filter(
    (o: OutputPart) => o.type === "text" && typeof o.text === "string",
  );
  const imageParts = interaction.outputs.filter((o: OutputPart) => o.type === "image");

  // Assemble the report from EVERY model_output text part (normalize captured
  // them in order). We deliberately avoid trusting the SDK's `output_text`: it
  // collects only the trailing run of text and bails at the first interleaved
  // image, so a chart in the middle of the report would truncate everything
  // before it. Keep `output_text` only as a fallback, and never return the
  // shorter of the two.
  const joinedTextParts = textParts.map((o) => o.text!.trim()).join("\n\n").trim();
  const outputText = interaction.outputText?.trim() ?? "";
  const report_markdown =
    joinedTextParts.length >= outputText.length ? joinedTextParts : outputText;

  // Citations come from the structured annotations on text parts; dedupe by URL.
  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const part of textParts) {
    for (const c of part.citations ?? []) {
      const key = c.url ?? c.title ?? "";
      if (!key || seen.has(key)) continue;
      seen.add(key);
      citations.push(c);
    }
  }

  const image_paths: string[] = [];
  const image_uris: string[] = [];
  const inlineImages = imageParts.filter((o) => typeof o.data === "string");
  if (inlineImages.length) {
    fs.mkdirSync(outputDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    inlineImages.forEach((o, i) => {
      const ext = mimeToExt(o.mimeType);
      const file = path.join(outputDir, `chart-${stamp}-${i}-${randomUUID().slice(0, 8)}.${ext}`);
      fs.writeFileSync(file, Buffer.from(o.data!, "base64"));
      image_paths.push(file);
    });
  }
  for (const o of imageParts) {
    if (typeof o.data !== "string" && typeof o.uri === "string") image_uris.push(o.uri);
  }

  return {
    report_markdown,
    image_paths,
    image_uris,
    citations,
    output_part_count: interaction.outputs.length,
    has_citations: citations.length > 0 || looksLikeCitations(report_markdown),
  };
}
