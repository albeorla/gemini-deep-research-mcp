---
allowed-tools: mcp__gemini-deep-research__deep_research_poll, mcp__gemini-deep-research__deep_research_list
description: Check the status of Deep Research jobs (or a specific interaction id)
---

Check Deep Research status for: $ARGUMENTS

- If I gave an interaction id, poll it (use a short `wait_seconds`, e.g. 30) and
  report whether it's running, failed, or done. If done, summarize the report.
- If I gave nothing, list recent jobs with `deep_research_list` and show their
  status.
