# Model Router for Pi Pocket

Quota-aware multi-model routing for [Pi Pocket](https://github.com/TannerMidd/pi-pocket): live quota visibility for your configured providers, real coding/agentic benchmarks from [Priors](https://mypriors.com) (MIT), and task-based model picks for both humans and subagents without breaking prompt caching.

![Model Router UI](assets/screenshot.png)

## Why Model Router

- **Balance quality and spend:** Uses real measured benchmark scores from [Priors](https://mypriors.com) (`adamholter/priors`, MIT) so strong open-weight or local models on capable hardware compete fairly with closed frontier models — without guessing capability from price or brittle model-name regexes.
- **Act before hitting 429s:** Pi Pocket normally learns about provider limits only after a request fails. Model Router surfaces live quota pressure early and routes around providers as they tighten.
- **Preserve prompt caching (KV-cache):** Putting dynamic stats in a system prompt breaks exact-prefix caching on every turn. Model Router keeps its system prompt section 100% static and fetches live quota only on demand.
- **Zero hardcoded providers or models:** Providers and models are discovered strictly from your Pi Pocket config (`auth.json`, `models.json`, `subagentModels`).

## Features

- **Dynamic provider discovery:** Discovers providers strictly from `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, and Pi Pocket's `subagentModels`.
- **Built-in quota adapters (active only for configured providers):**
  - **Anthropic:** OAuth `/api/oauth/usage` (consumer 5h/7d windows and Enterprise spend caps); API-key fallback via `provider-limits.json`.
  - **OpenAI Codex:** OAuth `/backend-api/wham/usage` (consumer rate-limit windows, Enterprise spend limits, and per-model availability blocks).
  - **Localhost OpenAI-compatible servers:** Any custom provider in `models.json` whose `baseUrl` points to `127.0.0.1` / `localhost` / `[::1]` is probed via `/health` (`$0` quota when local model/zero-cost is declared, `ok · quota n/a` for localhost proxies, `offline` when unreachable).
  - **Any other provider** (Google, OpenRouter, Vertex, Bedrock, etc.): `provider-limits.json` rate-limit gates (both account-wide and model-scoped) plus optional soft budgets.
  - **Pluggable custom quota adapters (`web.use`):** Private or internal proxy extensions can publish live quota via `web.provide({ collect })` and be wired in via Settings without modifying `model-router`.
- **Persistent Priors benchmark cache (`mypriors.com`, MIT):**
  - Queries `POST https://mypriors.com/api/tools/query_data` (public, zero auth) for coding/agentic scores (`FrontierCode 2.0`, `Terminal-Bench 4.1`, `AutomationBench`, `AA-LCR`), cost per task, and output speed.
  - Persists results in `~/.pi-pocket/x.model-router/benchmarks.json`. Fully measured models (`100%`) are cached permanently; Priors is only queried again when a new model appears, partial entries age past 7 days, you change `priorsIndex`, or you hit **Refresh**.
  - Supports any custom `mypriors.com/@handle` index via Settings, and falls back gracefully to authoritative metadata when offline or disabled.
- **Human + agent surfaces:**
  - **Rail page & ⌘K launcher:** Live **Provider Quota** cards + read-only **Model Recommendation Preview** across Task × Context × Subagent allowlist.
  - **Active-session status chip:** Tracks your current session's provider via `pocket.onConversation` + `GET session/:id`, showing that provider's status/quota under the message box (yellow at ≥70%, red at ≥90%, rate-limited, or offline).
  - **Slash commands:** `/router-quota [refresh]` and `/router-pick [task] [context_k] [subagent]`.
  - **Agent tools (Plan-mode safe, `readOnlyHint: true`):** `router_recommend_model` and `router_quota_status`.

## How It Works

### 1. Module Layout
Gallery-compliant drop-in (`pocketApi = 2`, zero external npm dependencies, zero subprocess calls):

```text
model-router.ts          # Server module: settings, routes, commands, tools, static prompt section
model-router/
├── core.ts              # Discovery, quota adapters, Priors cache, scoring matrix (never served to browser)
├── index.js             # Preact browser UI (rail page, launcher, active-session status chip)
└── styles.css           # Theme-aware styles using Pi Pocket CSS tokens
```

### 2. Scoring Algorithm

`recommendModels()` filters ineligible models, computes a `0–100` score from three `0–10` inputs (**Capability**, **Cost Efficiency**, **Speed**), applies quota and context adjustments, and clamps the final score to `[0, 100]`.

#### Step 1 — Hard Exclusions
Models are excluded (with reasons shown under **Excluded**) if:
- Not in `host.subagentModels()` when `for_subagent = true` (an empty allowlist returns an explicit note instead of recommending disallowed models, matching Pi Pocket's session-model rule).
- Matched by provider `blockedModels` or model-scoped `rateLimitedModels` from `provider-limits.json`.
- Provider is `offline`, `rate-limited`, or `unavailable`.
- **15% context headroom rule:** `contextTokens > floor(0.85 × contextWindow)` (leaves room for reasoning/output and matches Pi Pocket's compaction reserve).
- `require_thinking = true` and the model has no thinking levels after filtering out `"off"`.

#### Step 2 — Sub-Scores (`0–10`)

- **Capability (`cap`):**
  - *With Priors benchmark (`indexScore` normalized via `norm = clamp(indexScore / 70, 0, 1)`):*
    - Hard tasks (`architecture`, `code-review`): `3.5 + norm × 6.5`
    - Mid tasks (`triage`, `mechanical-edit`): `4.8 + norm × 5.0`
    - Routine tasks (`explore`, `summarize`): `6.0 + norm × 3.8`
  - *Offline / unmeasured fallback:* Derived from pricing tier (`local`, `economy`, `standard`, `flagship`), reasoning ceiling (`xhigh`/`max`), and `≥500k` context window.
- **Cost Efficiency (`costEff = clamp(10 - costScore, 0, 10)`):**
  `costScore` (`0` = free, `10` = most expensive) is picked from the first available signal:
  1. Verified `$0` local server or `$0` cost → `0` (`costEff = 10.0`)
  2. Token pricing (`blended = input $/1M + 0.25 × output $/1M`): `≤ $3.0` → `2.0` (`economy`), `≤ $8.5` → `5.0` (`standard`), `≤ $14.0` → `8.2`, `> $14.0` → `9.0` (`flagship`)
  3. Priors measured `Cost per task` (USD): `$0` → `0`, `≤ $0.01` → `2.0`, `≤ $0.065` → `5.0`, `≤ $0.12` → `7.8`, `> $0.12` → `9.0`
  4. Unknown cost → conservative `6.5` (`costEff = 3.5`)
  *(When Priors is enabled, these cost tiers affect only Cost Efficiency — Capability comes strictly from the Priors benchmark score.)*
- **Speed (`spd`):**
  - Verified local model → `9.0`
  - With Priors `Output speed` (`tps`) → `clamp(4.0 + (tps / 200) × 6.0, 4.0, 10.0)`
  - Fallback → `9.0` (`economy`), `7.8` (`standard`), `6.5` (`flagship`)

*(Any field above can be overridden per model in `~/.pi-pocket/model-router.json`.)*

#### Step 3 — Task Weights (`base = (cap × wCap + costEff × wCost + spd × wSpeed) × 10`)

| Task | Capability (`wCap`) | Cost Efficiency (`wCost`) | Speed (`wSpeed`) | Default Thinking |
| --- | ---: | ---: | ---: | --- |
| `architecture` | 88% | 8% | 4% | `high` |
| `code-review` | 84% | 10% | 6% | `high` |
| `triage` | 72% | 18% | 10% | `low` |
| `mechanical-edit` | 68% | 20% | 12% | `low` |
| `explore` | 58% | 27% | 15% | `low` |
| `summarize` | 52% | 32% | 16% | `low` |

*(Recommended thinking is chosen strictly from the model's supported non-`"off"` levels.)*

#### Step 4 — Bonuses, Quota Penalties & Tie-Breakers
- **1M context headroom:** `+6` when `contextTokens > 120k` and `contextWindow ≥ 1M`.
- **Preferred provider (`preferProviders` setting):** `+4` when that provider is not in `conserve` or `critical`.
- **Quota pressure penalties:**
  - `normal` (`< 70%`): `0`
  - `conserve` (`70–89%`): `-18` for expensive models (`costScore ≥ 6`), `-8` for cheaper models (`costScore < 6`)
  - `critical` (`≥ 90%`): `-45` for expensive models (`costScore ≥ 6`), `-30` for cheaper models (`costScore < 6`)
  - `auth-expired`: `-5` (cached OAuth token expired; refreshes automatically on next turn)
- **Final score & sorting:** Clamped to `[0, 100]` (rounded to 1 decimal). Ties break by larger `contextWindow`, then alphabetically by `provider/modelId`.

### 3. Security & Gallery Disclosure
- Zero subprocesses, zero Keychain access, and all credentials stay server-side; OAuth refresh tokens are never rotated.
- HTTP fetches use `redirect: "error"` and a 256 KiB body cap; external adapter payloads and `~/.pi-pocket/model-router.json` overrides are strictly schema-validated; external strings are fenced with `host.text.quoted()` before entering Pi's context.
- Background quota polling (90s) starts **off** by default — network requests run only when you open the router page, run a command/tool, or opt into polling in **Settings**.
- **Outside files & hosts used:** reads `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, `~/.pi-pocket/provider-limits.json`, and optional `~/.pi-pocket/model-router.json`; caches benchmarks inside its own data folder (`~/.pi-pocket/x.model-router/benchmarks.json`) only on owner page/command actions (never from read-only tools). Contacts `api.anthropic.com` (Anthropic OAuth), `chatgpt.com` (OpenAI Codex OAuth), localhost `/health` endpoints for localhost providers in `models.json`, and `mypriors.com` (zero-auth public MIT benchmark API; sends uncached model IDs and optional `priorsIndex` handle, opt-in via Settings).

## Install

Copy `model-router.ts` and `model-router/` into `~/.pi-pocket/extensions/`, then enable **model-router** in Pi Pocket under **Menu → Extensions → Installed**.

### Settings (Menu → Extensions → Installed → model-router)
- **Background quota polling (90s):** Off by default. Enable to refresh the bottom status chip on tab load and every 90s.
- **Use Priors benchmarks (`mypriors.com`):** Off by default (G12 opt-in). Enable to fetch and permanently cache coding/agentic scores from `mypriors.com`.
- **Custom Priors index (optional):** Any `mypriors.com` handle (e.g. `@handle` or `@handle/coding`). Blank uses the default coding/agentic mix.
- **Preferred providers:** Comma-separated list (e.g. `local,anthropic`) to favor when quota is healthy.
- **Quota adapter modules (optional):** Comma-separated names of separate drop-in extensions that expose `{ collect }` via `web.provide`.

## Tests

```bash
node --test tests/model-router.test.ts
node --check model-router/index.js
```

## Credits & License

- Benchmark data powered by [Priors](https://mypriors.com) ([`adamholter/priors`](https://github.com/adamholter/priors), MIT License).
- Extension code: [MIT](LICENSE).
