# omp-antigravity

Local **Oh My Pi (OMP)** extension integrating the official, unmodified **Google Antigravity CLI (`agy`)** over the **Agent Client Protocol (ACP)** via stdio.

- Runs locally with zero runtime npm dependencies and no relay, proxy, or broker.
- Preserves Antigravity's native agent loop, system prompt, context management, native tools, permissions, and subscription authentication.
- Exposes real account-available Gemini, Orchestrator, and Claude models (including `agy/claude-opus-5-5` and `agy/claude-sonnet-5-5`) directly in OMP's normal model picker (`[agy agent]`), plus `/agy` session commands and bounded delegation tools integrated with OMP's Agent Hub (`ctx.startAgent`).
- Reports Antigravity's native quota (`Gemini Models` and `Claude and GPT models` separate shared pools and reset windows) via `agy usage --json`, kept strictly distinct from the `google-ai-ultra` third-party pilot allowance.

## Quick start & usage

### Select an Antigravity model in OMP

```text
/model agy/gemini-4-neon
/model agy/claude-opus-5-5
/model agy/claude-sonnet-5-5
```

Or from the CLI:

```bash
omp --model agy/gemini-4-neon --thinking low
omp --model agy/claude-opus-5-5 --thinking high
```

Each prompt sent while an `agy/*` model is active executes **one complete Antigravity turn** inside `agy acp`. Antigravity owns its internal tool calls and reasoning loop; OMP displays live tool activity, diffs, thinking chunks, and permission prompts without re-running tools or driving a replacement loop.

If you switch from a conventional OMP model (such as `air/*`, `openai-codex/*`, or `google-ai-ultra/*`) to `agy/*` mid-session, the extension automatically prepends a bounded, clearly labeled handoff block of the OMP messages since the last completed Antigravity turn (configurable via `handoffContext`, `maxHandoffChars`, and `maxHandoffMessages` in `antigravity.json`) and displays a short notice showing how many messages were included. During continuous `agy/*` turns nothing is prepended, keeping Antigravity's native prompt cache intact. Running `/agy new` skips the handoff once for a clean slate.

### Slash commands

| Command | Purpose |
| --- | --- |
| `/agy status` | Show ACP server version, tier, bound ACP session ID, mode, and active turns |
| `/agy models` | Refresh and list real account-available `agy/*` models and effort levels |
| `/agy mode [default\|plan\|accept-edits\|auto]` | Change ACP permission/execution mode (interactive picker if omitted) |
| `/agy steer <message>` | Send a live mid-turn steering message into the active Antigravity turn (typing directly in the editor while streaming also steers) |
| `/agy compact [focus]` | Trigger native Antigravity compaction inside the bound ACP session |
| `/agy approval [status\|on\|off\|model <spec\|reset>]` | Manage the OMP approval reviewer (uses the `Approval` role in `/model`, falling back to `@default`) |
| `/agy usage` | Show separate Gemini and Claude/GPT native Antigravity quota pools |
| `/agy new` / `/agy reset` | Close/detach the current Antigravity session so the next prompt starts fresh |
| `/agy stop` | Shut down the shared `agy acp` subprocess cleanly |
| `/agy sessions` | List saved Antigravity CLI sessions (`session/list`) |
| `/agy resume <id>` | Bind the current OMP session to a saved Antigravity CLI session |
| `/agy login` | Show the SSH-safe terminal login command (`agy acp --login`) |

### Delegation tools

From any normal OMP session, you can delegate scoped tasks to Antigravity without giving up OMP's native context:

- `antigravity_start` — Run a scoped prompt on the bound Antigravity ACP session by default (or pass `isolated: true` for a separate session; optional `model`, `effort`, `mode`, `cwd`, `name`, `wait`, `delegate`). Set `wait: false` to run asynchronously in OMP's Agent Hub as `agy-external`.
- `antigravity_prompt` — Send a follow-up prompt to the active bound ACP session (or a specific `sessionId`), retaining its native context.
- `antigravity_delegate_tasks` — Delegate a bounded list of independent tasks to native Antigravity subagents through the single bound ACP session (supports parallel/sequential hints and `wait: false`).
- `antigravity_status` — Inspect active/managed sessions (and optionally saved CLI sessions).
- `antigravity_cancel` — Cancel an in-flight turn (`session/cancel`) and optionally close the session.
- `antigravity_resume` — Resume a saved Antigravity CLI session by ID.
- `antigravity_usage` — Fetch native Antigravity quota (`agy usage --json`).

Default wire concurrency is **1 active turn** (`maxConcurrentTurns: 1`) with an in-order FIFO turn queue across the single bound session; nested Antigravity subprocesses are guarded via `OMP_ANTIGRAVITY_NESTED=1`.

### Authentication (including over SSH)

Credentials stay strictly inside the official `agy` CLI (`~/.gemini/antigravity-cli/`). This extension never reads, exports, stages, or forwards OAuth tokens, and strips ambient API keys (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.) from the spawned subprocess so it cannot silently fall back to metered billing.

If sign-in is needed over SSH without a browser:

```bash
agy acp --login
```

### Optional configuration

Create `~/.omp/agent/antigravity.json` (non-secret settings only; override path with `OMP_ANTIGRAVITY_CONFIG`):

```json
{
  "command": "agy",
  "processPerSession": true,
  "disableTelemetry": true,
  "sandbox": false,
  "defaultMode": "default",
  "maxConcurrentTurns": 1,
  "requestTimeoutMs": 30000,
  "turnTimeoutMs": 600000,
  "maxFrameBytes": 16777216,
  "allowDelegationFromSubagents": false,
  "handoffContext": true,
  "maxHandoffChars": 24000,
  "maxHandoffMessages": 20,
  "approvalAgentEnabled": true,
  "approvalRole": "approval",
  "approvalFallbackRole": "default",
  "approvalModel": "",
  "approvalTimeoutMs": 25000,
  "stripEnvVars": [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "OPENAI_API_KEY",
    "OPENAI_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_OAUTH_TOKEN"
  ],
  "mcpServers": []
}
```

Note: `--dangerously-skip-permissions` is automatically stripped if placed in `extraArgs`.

## Compliance & terms review (verified 2026-12-18)

Sources reviewed directly on **2026-12-18**:

- [Google Antigravity Additional Terms of Service](https://antigravity.google/terms/) (Section 6 and third-party model terms)
- [Google Antigravity FAQ](https://antigravity.google/docs/faq/) (`faq.md`)
- [Antigravity ACP CLI docs](https://antigravity.google/docs/cli/acp/) (`cli/acp.md`)
- [Antigravity IDE/client ACP guide](https://antigravity.google/docs/ide/extensions/acp/) (`ide/extensions/acp.md`)
- [Antigravity Models](https://antigravity.google/docs/models/) (`models.md`), [Plans](https://antigravity.google/docs/plans/) (`plans.md`), and [Effort command](https://antigravity.google/docs/cli/commands/effort/) (`cli/commands/effort.md`)
- [Google AI Ultra eligible coding agents pilot](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/)
- [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms) (referenced by Google Antigravity ToS for Anthropic models)

### Why this architecture is permitted

Google Antigravity's Terms of Service explicitly prohibit using Antigravity credentials outside the official runtime, modifying/bypassing the runtime, repurposing the harness as a raw model proxy for an external agent loop, and sharing/pooling/reselling entitlements. They explicitly **permit** running the unmodified Antigravity harness through its supported interfaces — including wrapping it with a third-party UI via ACP, calling it as a tool or subagent from another harness, using headless mode, and configuring it through supported extension mechanisms (MCP, skills, rules, hooks, plugins).

### Privacy, telemetry, and Claude-specific terms

- **Antigravity consumer accounts**: By default Google may use Interactions to improve products/models unless Telemetry is toggled off; even when off, baseline data is retained to provide the service, process feedback, and maintain safety. This extension passes `--disable-telemetry` by default (`disableTelemetry: true`) and does not modify `~/.gemini/antigravity-cli/settings.json`.
- **Anthropic models (`Claude Opus 5.5`, `Claude Sonnet 5.5`)**:
  - **Terms**: Selecting an Anthropic model inside Antigravity binds usage to [Anthropic's Commercial Terms](https://www.anthropic.com/legal/commercial-terms) in addition to Google Antigravity Terms.
  - **Training & retention**: Under Anthropic Commercial Terms, Customer Content is not used to train Anthropic models by default; standard commercial retention is up to **30 days** (no Zero Data Retention unless separately approved under an enterprise ZDR agreement; flagged safety outputs may be retained up to 2 years). Additionally, Antigravity ToS notes certain advanced third-party models (citing Anthropic Fable 5 and 5.1) require enabling telemetry and carry a 30-day safety retention period (ineligible for ZDR). In live testing on 2026-12-18, `claude-opus-5-5` succeeded with `--disable-telemetry`; do not assume ZDR.
  - **Eligibility**: Available on **Google AI Ultra**, **paid non-trial Google AI Pro**, and **Enterprise** (not Free, Google AI Plus, or Google AI Pro trials). On work/business accounts, third-party models require pay-as-you-go with prepaid credits and admin enablement.
- **Google AI Ultra third-party pilot (`google-ai-ultra`)**: Runs through **2027-01-09** for eligible personal Google AI Ultra subscribers (and paying family plan managers). Provides inference-only access to Gemini 4 models + Gemini 3.5 Flash-Lite directly inside OMP with a **separate monthly allowance** that does not draw from Antigravity, Gemini app, or AI Studio limits. Note that prompts/code in the pilot may be logged under unpaid-services terms.

## Decision table

| Route | Agent-loop ownership | Auth path | Quota pool | Risks / caveats | Recommendation |
| --- | --- | --- | --- | --- | --- |
| **Direct `google-ai-ultra` pilot** (built-in OMP) | OMP | Official built-in Google OAuth in OMP | Separate monthly bonus allowance (pilot ends **2027-01-09**) | Temporary pilot; Gemini only (no Claude); inference-only | **Keep active** (already configured in your OMP) as a complement |
| **Historical `antigravity-cli` in OMP** | Mixed / retired bridge | Previously staged | Native Antigravity | Retired 2026-11-27 after suspension reports; absent from OMP 19.8.2 | **Do not use** |
| **Local ACP adapter (`omp-antigravity`, this repo)** | Official `agy` subprocess | Official `agy` CLI OAuth (untouched) | Native Antigravity (separate Gemini & Claude 5h/weekly pools) | No automatic context transfer when switching from OMP models; interactive permission prompts required in `default` mode | **Primary durable integration (implemented)** |
| **Headless `agy -p` / `stream-json`** | Official `agy` subprocess | Official `agy` CLI OAuth | Native Antigravity | Less interactive permission/resume fidelity than ACP | **Fallback** for simple scripts |
| **Third-party `pi-antigravity` (0.17.0)** | Bridges all Pi coding tools back to Pi via loopback MCP | Official `agy` CLI OAuth | Native Antigravity | Pulls DOM/HTML deps (`turndown`, `domino`); replaces Antigravity's native coding tools with Pi's; no `ctx.startAgent` Hub delegation | **Not installed**; prefer minimal native-loop ACP adapter |
| **Antigravity Python SDK** | Embedded runtime binary | API key / GCP / local models | Metered / cloud | Does not use consumer subscription OAuth | **Not used** |

## Discovered models & quota pools (2026-12-18)

Observed live from `agy 1.6.0` on this host:

| OMP model ID | Name | Advertised efforts | Quota group |
| --- | --- | --- | --- |
| `agy/gemini-4-neon` | Gemini 4 Neon `[agy agent]` | `low`, `medium`, `high`, `xhigh` | Gemini Models |
| `agy/gemini-4-carbon` | Gemini 4 Carbon `[agy agent]` | `low`, `medium`, `high` | Gemini Models |
| `agy/gemini-4-hydrogen` | Gemini 4 Hydrogen `[agy agent]` | `low`, `medium`, `high`, `xhigh` | Gemini Models |
| `agy/gemini-pro-orchestrator-neon` | Orchestrator (Neon) `[agy agent]` | fixed (no `/effort`) | Gemini Models |
| `agy/gemini-pro-orchestrator` | Orchestrator (Carbon) `[agy agent]` | fixed (no `/effort`) | Gemini Models |
| `agy/claude-opus-5-5` | Claude Opus 5.5 `[agy agent]` | `low`, `medium`, `high` | Claude and GPT models |
| `agy/claude-sonnet-5-5` | Claude Sonnet 5.5 `[agy agent]` | `low`, `medium`, `high` | Claude and GPT models |

> **Note on `Max` reasoning level:** `omp-antigravity` supports `max` end-to-end (parsing `-max` variants and forwarding `thought_level: "max"` to ACP) whenever advertised by `agy`. On this account with `agy 1.6.0` on 2026-12-18, neither `claude-opus-5-5` nor `claude-sonnet-5-5` publishes a `max` variant (only `low`, `medium`, `high`), so `max` is **not** fabricated and requesting it fails cleanly with the supported list.

## Installation & rollback

Symlink `index.mjs` into your OMP extensions directory:

```bash
ln -s /path/to/omp-antigravity/index.mjs ~/.omp/agent/extensions/antigravity.js
```

No edits are made to `~/.omp/agent/config.yml`, `~/.omp/agent/models.yml`, `~/.omp/agent/.env`, `~/.omp/agent/agent.db`, or system binaries.

### Uninstall / rollback

```bash
rm -f ~/.omp/agent/extensions/antigravity.js
rm -f ~/.omp/agent/cache/agy-models.json
# Optional, only if you created custom config:
rm -f ~/.omp/agent/antigravity.json
```

Restart OMP (or run `/reload`).

## Tests & limitations

Run the deterministic mock test suite (36 tests, zero network calls):

```bash
npm test
```

### Verification matrix

- **Verified live** (`agy 1.6.0`, `omp 19.8.2`, disposable `/tmp` dir):
  - ACP `initialize`, `session/new`, `session/set_config_option`, `session/resume`, `session/close`.
  - Dynamic `thought_level` options on `claude-opus-5-5` and `claude-sonnet-5-5` (`low`, `medium`, `high`).
  - `agy/gemini-4-neon`: two sequential turns retaining context (`COBALT`), one safe read-only native tool call (`File hello.txt` -> `synthetic-token-42`) without double execution, distinct session isolation (`NONE`), and `session/resume`.
  - `agy/claude-opus-5-5`: live ACP session prompt (`CLAUDE_OPUS_OK`) with `--disable-telemetry`.
  - `omp` end-to-end `-p` runs for both `agy/gemini-4-neon` and `agy/claude-opus-5-5`.
  - `omp models agy` catalog listing and `agy usage --json` dual-pool parsing (`Gemini Models` + `Claude and GPT models`).
  - Existing providers (`air`, `google-ai-ultra`, `openai-codex`) remain intact.
- **Verified with mocks** (`npm test`):
  - Multi-turn context retention, session isolation, resume, close, and `-32002` session-not-found.
  - Model/effort/mode switching, Claude `max` variant parsing, and rejecting unsupported effort without silent substitution.
  - Thought chunks, tool call updates, diff formatting, interactive permission approval, and fail-closed rejection when non-interactive.
  - Ambient API key stripping (`GEMINI_API_KEY`) and `OMP_ANTIGRAVITY_NESTED=1` recursion guard.
  - Partial/split JSON frames, malformed JSON recovery, oversized frame rejection, unknown server RPC method (`-32601`).
  - In-flight cancellation (`session/cancel`) with stale-update fencing.
  - Error classification without retries: `auth_required` (`-32000`), `quota_exhausted`, `policy_suspended`, `timeout`, `process_exit` (with stderr token redaction).
  - Concurrency cap (`maxConcurrentTurns = 1`).
- **Not verified live (by design)**:
  - Actual account suspension, quota exhaustion, or interactive TUI tmux dialog click-through (tested via mocks to avoid harming the account).
  - Optional MCP bridge (not implemented in v1; Antigravity's native tools and CLI MCP servers are used directly, and `mcpServers` is exposed in `antigravity.json` for explicit allowlisted servers).
