---
name: deep-research-escalation
description: >-
  Escalate to the Gemini Deep Research agent (via the gemini-deep-research MCP
  server) for complex, multi-source, cited research that exceeds a normal web
  search. Use this skill whenever the user asks for a competitive landscape,
  vendor or technology comparison, due diligence, market or literature review,
  an architecture/build-vs-buy decision that needs many sources, or "a cited
  report" rather than a quick answer — even if they don't say "deep research."
  Also use it to decide that a request is NOT worth escalating (simple lookups,
  syntax checks, single-doc questions) and should stay on normal search.
---

# Deep Research Escalation

Gemini Deep Research is a background **agent**, not a search box. It plans,
searches ~80–160 queries, reads pages, and synthesizes a cited report over
**5–20 minutes (up to 60)** at a cost of roughly **$1–3 (fast)** or **$3–7
(max)** per task. Treat it as a research subcontractor you call deliberately,
never as a default replacement for normal web search.

## When to escalate

Escalate when the answer requires synthesizing many independent sources into
something a quick search can't produce:

- Competitive / vendor / technology landscape comparisons
- Build-vs-buy or architecture decisions that need broad, cited evidence
- Due diligence on a company, library, standard, or market
- Market sizing, literature reviews, policy/regulatory surveys
- "Give me a report with sources" requests

## When NOT to escalate (stay on normal search)

- Looking up API/library docs or current syntax
- A single fact, definition, version number, or price
- Anything answerable from the local repository
- Quick "what is X" questions
- Anything where waiting minutes and spending dollars isn't justified

If you're unsure, prefer normal web search first; escalate only if it proves
too shallow.

## Routing: fast vs max, and planning

- **Default to `level: "fast"`.** It produces a solid cited report for almost
  everything.
- **Use `level: "max"` only** when the user explicitly asks for exhaustive /
  comprehensive / due-diligence depth. It requires `confirm_high_cost: true`,
  and you should **tell the user the ~$3–7 cost before starting**.
- **Use `collaborative_planning: true`** when the question is broad or
  ambiguous. Review the returned plan with the user, refine it
  (`deep_research_refine_plan`), then approve (`deep_research_approve_plan`).
- **Set `visualization: true`** only if charts would help, and also ask for
  them in the query text (e.g. "include charts showing trends over time") —
  the flag alone won't produce visuals.
- To ground research in the user's own files, pass a `file_search_store`.

## Operational protocol (important)

The task is asynchronous. Do not block the conversation waiting for it.

1. Call `deep_research_start`. It returns an `interaction_id` immediately.
2. Tell the user it's running and roughly how long it takes.
3. Poll with `deep_research_poll` **in a later turn** (it waits up to ~280s
   then returns). If it's still running, say so and either poll again or offer
   to check back — don't sit in a blocking loop.
4. Use `deep_research_followup` for clarifying questions about a finished
   report (it's fast and doesn't re-run research).
5. `deep_research_list` shows recent jobs and their status.

## Data hygiene

Deep Research sends your query to Google **and** browses the public web. Do
not paste secrets, credentials, or proprietary source code into the query
unless the user explicitly wants it shared. The server runs a secret scan and
will refuse obvious credentials, but that is a backstop, not a guarantee — the
judgment is yours.

## After the report returns

- **Verify citations exist.** The tool reports `has_citations`; if a report is
  thin on sources, say so.
- **Flag uncertainty and conflicts.** Call out where sources disagree, where
  evidence is missing, or where figures are projections rather than facts.
- **Summarize for the user**, then point them to the full report and any chart
  files written to `deep-research-output/`.

## Limitations to remember

- It's a beta API; schemas can change.
- You **can** cancel a running job: `deep_research_cancel` stops a runaway
  task so no further work or cost accrues (compute already consumed before the
  cancel may still be billed).
- The report body comes back as markdown, not structured JSON — but citations
  **are** structured: completed reports return a `citations` array of source
  links parsed from the agent's annotations (web-page, file-search, and
  place/Maps citations alike), so `has_citations` reflects real sources, not
  just a guess.
- Max research time is 60 minutes.
