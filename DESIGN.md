# Design: Gemini Deep Research as a Claude Code escalation tier

This document explains *what* the system is and, more importantly, *why* each
decision was made. The code is the realization; this is the reasoning.

---

## 1. Goal and mental model

Claude Code already has good in-loop web search: fast, keeps repo context warm,
ideal for "find the docs," "check this API," "compare a handful of sources
while I code." It is the wrong tool for work that needs an analyst to read a
hundred pages and synthesize a cited report — that's slow, expensive, and would
freeze the coding session.

So Deep Research is **not** wired in as an always-on capability Claude reaches
for freely. It is an **escalation subcontractor**:

```
Normal Claude Code search
   └─ if the task needs multi-source synthesis with citations
Gemini Deep Research (fast)
   └─ if the user explicitly wants exhaustive / due-diligence depth
Gemini Deep Research (max)
```

Everything below serves that mental model. The biggest risks we design against
are (a) turning every lookup into a slow, costly research job, (b) hanging the
conversation on a 20-minute background task, (c) leaking secrets to a
web-browsing agent, and (d) the underlying API being beta and changing.

---

## 2. Topology — three layers, and where state lives

```
┌──────────────────────────── Claude Code ────────────────────────────┐
│                                                                      │
│  SKILL.md  ──────────────►  routing policy ("when" + "how to drive") │
│  /commands ──────────────►  manual triggers                          │
│        │                                                             │
│        ▼  (MCP tool calls)                                           │
│  ┌──────────────── gemini-deep-research MCP server ──────────────┐   │
│  │  index.ts   tool surface, bounded polling, cost gate          │   │
│  │  poll.ts    interaction status -> caller payload (pure)       │   │
│  │  safety.ts  secret-scan firewall (outbound)                   │   │
│  │  gemini.ts  the ONLY code that touches the Gemini API/shape   │   │
│  │  format.ts  steps[]/output_text -> markdown + charts to disk  │   │
│  │  store.ts   local job index (convenience only)                │   │
│  └───────────────────────────┬───────────────────────────────────┘   │
└──────────────────────────────┼───────────────────────────────────────┘
                               ▼ (HTTPS, Interactions API)
                  Gemini Deep Research agent  ◄── holds the real
                  (server-side interaction state)   task state
```

The single most important architectural fact: **Gemini holds the real state.**
Every `create` call uses `store: true`, so the interaction (its plan, progress,
and outputs) lives on Google's side and is addressed by an `interaction_id`.

Our local `store.ts` is therefore *not* a source of truth. It's a convenience
index so `deep_research_list` and `/dr-status` can show recent jobs and
remember which tier each used across Claude Code restarts. Delete it and
nothing breaks; you only lose local history. This keeps the server effectively
stateless and crash-safe — an id is enough to resume.

---

## 3. The async problem (the crux decision)

A research task runs **5–20 minutes, up to a 60-minute hard cap**, and the
streaming connection itself expires around the 10-minute mark. An MCP tool
call, by contrast, is expected to return in seconds; clients generally abandon
a tool call that runs past ~300 seconds. These two facts are in direct tension,
and resolving it correctly is what makes the integration usable.

Three options were considered:

| Approach | Verdict |
| --- | --- |
| **Block in one tool call** until the report is ready | ✗ Hangs the session, hits the client timeout, wastes compute. |
| **Stream** the result through a single tool response | ✗ MCP tool results are atomic; "streaming" still means buffering until done = blocking. Live SSE from Gemini while also serving stdio JSON-RPC is fragile. |
| **Start + bounded poll** | ✓ Chosen. |

The chosen shape:

1. `deep_research_start` calls the API with `background: true` and returns the
   `interaction_id` **immediately**.
2. Claude tells the user it's running and moves on.
3. `deep_research_poll` does a **bounded** internal loop — it checks status
   every 8s for at most `wait_seconds` (default 60, hard-capped at 280) — then
   returns either the finished report or a "still running, call again" status.

This gives the best of both: a single poll call feels responsive and never
trips the client timeout, while Claude can drive the loop across turns for as
long as the task actually needs. The skill explicitly instructs Claude to poll
on *later* turns and to offer to "check back" rather than sit in a tight loop.

A subtle consequence: because state is server-side, polling is idempotent and
survives a dropped connection or a Claude Code restart — you just call
`deep_research_poll` with the same id again.

---

## 4. Tool surface — small but complete

Seven tools, each mapping to exactly one documented capability. Nothing invented.

| Tool | Maps to | Why it's separate |
| --- | --- | --- |
| `deep_research_start` | `interactions.create(agent, background, store)` | The entry point; also handles planning mode via `collaborative_planning`. |
| `deep_research_refine_plan` | `create(..., previous_interaction_id, collaborative_planning: true)` | Planning is multi-turn; refinement is its own verb. |
| `deep_research_approve_plan` | `create(..., previous_interaction_id, collaborative_planning: false)` | Approval is the moment cost is committed — distinct, and re-gated on cost. |
| `deep_research_poll` | `interactions.get(id)` | The bounded-wait engine (Section 3). |
| `deep_research_followup` | `create(model, previous_interaction_id)` | Follow-ups run against a **plain model, not the agent**, and return synchronously — a genuinely different call. |
| `deep_research_list` | local store | Operational visibility; no API call. |
| `deep_research_cancel` | `interactions.cancel(id)` | Stops a still-running background job so no further work or cost accrues. |

**Reversal — a cancel tool now ships.** An earlier draft deliberately omitted
cancel on the belief that the beta API exposed no cancel endpoint, reasoning
that a fake "cancel" which only forgot the job locally (while Google kept
running and billing it) would be misleading. That premise was wrong: the
Interactions API **does** expose `interactions.cancel(id)`, which stops a
background interaction server-side. Withholding the tool was therefore
withholding a real cost-control lever, so `deep_research_cancel` now wraps it.
The honest caveat stays in the response: compute already consumed before the
cancel may still be billed, but no further work accrues afterward.

---

## 5. Data flows

**A. Simple cited report (the common path)**

```
user: "compare managed Postgres providers, with sources"
  skill routes -> deep_research_start{ query, level:"fast" }
    -> { interaction_id, status:"in_progress", est_cost:"$1–3" }
  Claude: "started, runs a few minutes"   [turn ends]
  ...later...
  deep_research_poll{ id, wait_seconds:60 }
    -> in_progress (returned after ~60s)
  deep_research_poll{ id, wait_seconds:120 }
    -> { status:"completed", report_markdown, chart_files, has_citations:true }
  Claude verifies citations, flags conflicts, summarizes.
```

**B. Collaborative planning (broad/ambiguous question)**

```
/dr-plan survey the vector-DB landscape for on-prem RAG
  deep_research_start{ collaborative_planning:true } -> id1
  poll id1 -> PLAN (not a report)
  show plan to user
  deep_research_refine_plan{ prev:id1, "focus on self-hosting + licensing" } -> id2
  poll id2 -> refined plan
  user approves
  deep_research_approve_plan{ prev:id2 } -> id3   (real run starts here)
  poll id3 -> final report
```

Note the level is carried automatically: `resolveLevel()` looks up the prior
job's tier from the local store so refinement/approval stay on the same model.

**C. Grounded in the user's own files**

```
deep_research_start{ query, file_search_store:"fileSearchStores/my-docs" }
  -> tools = [google_search, url_context, code_execution, file_search]
```

The default tool set (search + url + code execution) is left implicit; we only
send an explicit `tools` array when we need to *add* file search or pin url
context, matching the API's "omit for defaults" behavior.

---

## 6. Module responsibilities — the firewall pattern

The API is in public beta and Google says schemas may change. The defense is
strict isolation:

- **`gemini.ts` is the only file that imports the SDK or reads a raw response
  field.** Everything else speaks our own `NormalizedInteraction` type. This is
  exactly the seam where the v1→v2 API change landed. The original guide read
  the report out of a flat `outputs[-1].text`; the current (v2) shape instead
  carries `steps: Array<Step>`, with the report living in the `model_output`
  steps' content parts. `normalize()` was rewritten to flatten those
  `model_output` content parts into our stable `outputs[]` and now keeps a
  **legacy `outputs[]` fallback** so an older-shaped response still parses. The
  SDK also adds a convenience `output_text`, but `format.ts` does **not** trust
  it as the report source: the SDK builds `output_text` by scanning the final
  output backwards and stopping at the first interleaved image, so a chart in
  the middle of the report would truncate everything before it. `format.ts`
  therefore assembles the report from **all** `model_output` text parts and uses
  `output_text` only as a length-checked fallback. Because all of this is
  contained to one function, when a field moves you patch `normalize()` and no
  caller changes — which is the whole point of the firewall.
- **`constants.ts` holds every volatile literal** — the `...-04-2026` model
  strings, the follow-up model, cost bands, timeouts. A preview-date bump is a
  one-line edit here.
- `safety.ts`, `format.ts`, `store.ts` are pure and independently testable.
- **`poll.ts` maps an interaction status to what the caller sees.** It is a pure
  function of (interaction, elapsed, outputDir), so every status branch
  (completed report, plan awaiting approval, still running, failed, cancelled,
  incomplete / budget-exceeded) is unit tested without a live API call.
  `index.ts` keeps the bounded polling loop and the side effects (store writes,
  MCP framing); `poll.ts` owns only the mapping.
- `index.ts` is orchestration only: validate input, gate cost, scan for
  secrets, call `gemini.ts`, shape the response.

If the beta API breaks you tomorrow, the blast radius is two files.

---

## 7. Guardrails

| Risk | Control | Where |
| --- | --- | --- |
| **Cost creep** | `level:"max"` is refused without `confirm_high_cost:true`; estimated cost is surfaced on every start/approve; the skill makes Claude state the cost before max runs. | `index.ts`, `SKILL.md` |
| **Secret exfiltration** | Outbound query/instruction is scanned for high-confidence credential formats (AWS/GitHub/Google/Slack/Stripe/PEM keys, inline secret assignments) and refused unless `allow_sensitive:true`; the error names categories, never values. | `safety.ts` |
| **Prompt injection from the web** | The completion payload always carries a `verify` reminder; the skill instructs Claude to confirm citations and flag conflicts before trusting claims. | `index.ts`, `SKILL.md` |
| **Hanging the session** | Bounded poll (Section 3). | `index.ts` |
| **Protocol corruption** | A stdio MCP server uses stdout for JSON-RPC, so **all** logging goes to stderr (`console.error`). A single stray `console.log` would break the transport. | everywhere |
| **API churn** | Firewall pattern (Section 6). | `gemini.ts`, `constants.ts` |

The cost gate is intentionally *belt and suspenders*: enforced both in the tool
(hard refusal) and in the skill (Claude shouldn't pass `max` without the user
asking for it). Defense in depth, because the failure mode is real money.

---

## 8. Failure modes

- **No / wrong API key** → `gemini.ts` throws a clear message on first use; the
  server still boots and logs a warning at startup (so `/mcp` shows it healthy
  but calls fail loudly rather than silently).
- **Task fails server-side** → `poll` returns an MCP error result with the
  failure detail pulled from the output text (the v2 Interaction exposes no
  top-level error field); the local store marks the job `failed`.
- **Poll window elapses** → returns `in_progress` with `elapsed_seconds` and a
  next-step hint; never an error. Claude decides whether to poll again.
- **Connection drop / Claude Code restart mid-task** → harmless. The id still
  addresses live server-side state; re-poll to resume.
- **Local store unwritable** → logged to stderr and ignored; core flows
  continue (the registry is best-effort).
- **Generated images** → written to `deep-research-output/` as files (the
  terminal can't render base64); paths are returned in `chart_files`.

---

## 9. Limitations and deliberate non-goals

- **No structured/JSON report body** — Deep Research returns the report as
  markdown text, not as a parseable JSON document, so we don't promise a clean
  structured report object.
- **Citations are structured, with a prose backstop** — citations now come
  through as real, parsed source links from the text-part `annotations` the
  agent attaches (URL / file / place citations), surfaced as a `citations`
  array. `has_citations` is therefore backed by those real annotations first,
  and falls back to a prose heuristic (does the text mention sources /
  references) only when annotations are absent — it is no longer a pure guess.
- **Secret scanning is heuristic** — it catches credential *formats*, not a
  proprietary algorithm pasted as prose. The routing skill is the primary
  control.
- **Live progress is coarse** — `poll` reports status + elapsed time, not a
  running thought-summary feed (see Future work).
- **Single-process / local** — the MCP server runs as a Claude Code subprocess
  on your machine, with whatever credentials you give it.

These limitations and capabilities were verified against `@google/genai` 2.7.0.

---

## 10. Future work

- **Streaming progress tail.** The API supports `stream: true` with
  `thinking_summaries: "auto"`, emitting `thought_summary` / `text` / `image`
  deltas plus reconnection via `last_event_id`. A `deep_research_progress` tool
  could surface "currently researching X (step 3 of ~8)" between polls. Left
  out of v1 because holding a long-lived SSE stream alongside stdio JSON-RPC is
  fragile and the bounded-poll model is sufficient.
- **Deep Research's own MCP tools.** The agent can itself call remote MCP
  servers; a future version could let Claude pass through an `mcp_server` tool
  so the research run queries the user's internal systems (with the
  exfiltration caveats sharpened).
- **Budget ledger.** Persist per-task cost estimates in the store and warn when
  cumulative spend crosses a threshold.
