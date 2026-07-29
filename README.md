# gemini-deep-research-mcp

An MCP server that exposes Google's **Gemini Deep Research agent** to **Claude
Code** as a deliberate *escalation tier* — not a replacement for normal search.

Claude Code stays the primary coding agent. When a task needs genuine
multi-source synthesis (competitive landscapes, due diligence, architecture
research with citations), Claude calls Deep Research as a background
subcontractor and synthesizes the result.

See [`DESIGN.md`](./DESIGN.md) for the architecture and the reasoning behind
every decision.

---

## What you get

```
gemini-deep-research-mcp/
├── src/                          # the MCP server (TypeScript)
│   ├── index.ts                  #   tool registration + transport
│   ├── gemini.ts                 #   isolated Interactions API wrapper
│   ├── constants.ts              #   model strings, costs, timings (patch point)
│   ├── poll.ts                   #   interaction status -> caller payload
│   ├── safety.ts                 #   secret-scan exfiltration guard
│   ├── format.ts                 #   report extraction + charts-to-disk
│   └── store.ts                  #   local job registry
├── test/                         # node:test unit suite (npm test)
└── claude-code/                  # copy these into your repo's .claude/
    ├── skills/deep-research/SKILL.md   # routing policy (the "brain")
    └── commands/                       # /deep-research, /dr-plan, /dr-status
```

## Tools exposed

| Tool | Purpose |
| --- | --- |
| `deep_research_start` | Start a research run (or a plan). Returns an id immediately. |
| `deep_research_refine_plan` | Iterate on a proposed plan. |
| `deep_research_approve_plan` | Approve a plan → start the real run. |
| `deep_research_poll` | Bounded wait for results (never hangs). |
| `deep_research_followup` | Ask about a finished report (synchronous). |
| `deep_research_list` | List recent jobs. |
| `deep_research_cancel` | Stop a still-running job (calls `interactions.cancel`). |

---

## Prerequisites

- **Node.js 18+**
- A **Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey)
- ⚠️ **A paid tier.** Deep Research is not available on the free tier.

## Install & build

```bash
git clone <this-repo> gemini-deep-research-mcp
cd gemini-deep-research-mcp
npm install
npm run build        # compiles to dist/
npm test             # unit suite (node:test), no API key or network needed
```

Set your key:

```bash
export GEMINI_API_KEY="..."   # or put it in your shell profile / secret manager
```

The server reads `GEMINI_API_KEY` first and falls back to `GOOGLE_API_KEY` (the
`@google/genai` SDK's conventional variable), so either one works.

Smoke-test that the server starts (Ctrl-C to exit):

```bash
node dist/index.js
# [gemini-deep-research] server started (stdio).
```

## Register with Claude Code

Create `.mcp.json` in your project root (see `.mcp.json.example`). Project
scope means the whole team shares it, and `${GEMINI_API_KEY}` keeps the secret
out of source control:

```json
{
  "mcpServers": {
    "gemini-deep-research": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/gemini-deep-research-mcp/dist/index.js"],
      "env": { "GEMINI_API_KEY": "${GEMINI_API_KEY}" }
    }
  }
}
```

Open Claude Code and run `/mcp` to approve the project-scoped server. Confirm
the seven `deep_research_*` tools appear.

To make the server available in every project instead of one repo, register it
at user scope (this writes to `~/.claude.json`, so no `.mcp.json` is needed):

```bash
claude mcp add -s user gemini-deep-research \
  -e GEMINI_API_KEY="$GEMINI_API_KEY" \
  -- node /absolute/path/to/gemini-deep-research-mcp/dist/index.js
```

## Deploy the skill and commands

Copy the Claude Code assets into the repo where you'll use them:

```bash
cp -r claude-code/skills/deep-research   /path/to/your/repo/.claude/skills/
cp    claude-code/commands/*.md          /path/to/your/repo/.claude/commands/
```

The **skill** teaches Claude *when* to escalate and how to drive the async
tools safely. The **commands** (`/deep-research`, `/dr-plan`, `/dr-status`)
are manual triggers.

---

## Usage

Just ask Claude Code naturally:

> "Compare the top managed Postgres providers for a multi-region SaaS, with
> sources."

The skill should route this to `deep_research_start` (fast), tell you it's
running, and poll on a later turn. Or force it explicitly:

```
/deep-research compare managed Postgres providers for multi-region SaaS, with sources
/dr-plan      survey the vector-database landscape for on-prem RAG
/dr-status    <interaction_id>
```

Generated charts (if any) are written to `./deep-research-output/`.

## Cost & safety notes

- **Cost**: ~$1–3 per fast task, ~$3–7 per max task. `level: "max"` requires
  `confirm_high_cost: true`.
- **Cancel a runaway job**: `deep_research_cancel` calls `interactions.cancel`
  to stop a still-running task so no further work (or cost) accrues. Compute
  already consumed before the cancel may still be billed.
- **What a completed poll returns**: the markdown report plus a `citations`
  array (structured source links pulled from the agent's text annotations,
  covering web-page, file-search, and place/Maps citations — each normalized to
  a url/title pair), a `has_citations` flag, `chart_files` — local paths to any
  inline (base64) charts written to disk — and `chart_urls` — links to any chart
  images the agent returned by URL instead of inline.
- **Exfiltration**: the query is sent to Google and the agent browses the web.
  The server refuses obvious secrets; don't rely on that alone.
- **Beta**: this uses the `@google/genai` v2 SDK and its Interactions API, which
  is in public beta; if a call breaks after a Google update, the fix is almost
  always in `src/constants.ts` or `src/gemini.ts`.

## License

MIT (or your preference).
