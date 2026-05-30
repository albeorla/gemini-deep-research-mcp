---
allowed-tools: mcp__gemini-deep-research__deep_research_start, mcp__gemini-deep-research__deep_research_refine_plan, mcp__gemini-deep-research__deep_research_approve_plan, mcp__gemini-deep-research__deep_research_poll
description: Plan a Deep Research task collaboratively before running it
---

Plan a Gemini Deep Research task for the following request, but do NOT run the
full research yet:

$ARGUMENTS

Steps:
1. Start with `collaborative_planning: true` so the agent returns a research
   plan instead of executing.
2. Poll for the plan and show it to me.
3. Let me refine it (`deep_research_refine_plan`) until I'm happy.
4. Only once I approve, call `deep_research_approve_plan` to start the actual
   research run, then poll for the report.
