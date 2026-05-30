---
allowed-tools: mcp__gemini-deep-research__deep_research_start, mcp__gemini-deep-research__deep_research_poll, mcp__gemini-deep-research__deep_research_followup
description: Run Gemini Deep Research on a question (fast tier by default)
---

Run Gemini Deep Research for the following request:

$ARGUMENTS

Guidance:
- Use `level: "fast"` unless the request explicitly asks for exhaustive,
  max-depth, due-diligence, or comprehensive research (then use `level: "max"`
  with `confirm_high_cost: true`, and tell me the ~$3–7 cost first).
- The task runs in the background for several minutes. Start it, tell me the
  interaction id, then poll in a follow-up turn rather than blocking.
- When it completes, verify the report has citations, flag any uncertainty or
  source conflicts, and summarize the findings for me.
