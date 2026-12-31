# Novel Agent — Night Shift Architecture & Handover Guide

**Branch:** `feat/night-shift-autonomous-execution` (isolated from `release/novel-agent-rc1` `88299c95871eb2c38365dea84ba8d5228d540989`)  
**Policy Lock:** `ENABLE_REMOTE_WRITES=false`  
**Protected Files (0 bytes changed):** `worker/mcpWorker.ts`, `wrangler.jsonc`, `package.json`, `bun.lock`

---

## 1. Architecture Pipeline

```text
USER REQUEST
  -> TASK NORMALIZATION & PROMPT-INJECTION FENCING (toolSanitizer + redactSensitiveSecrets)
  -> TASK PLANNING (provider readiness check — never fakes remote connection)
  -> RISK CLASSIFICATION (Low / Medium / High / Critical)
  -> PERMISSION VALIDATION (OBSERVE | ASSISTED_DEVELOPMENT | AUTONOMOUS_DEVELOPMENT | CUSTOM_POLICY)
  -> BUDGET VALIDATION ($0.00 default spend, tokens, steps, runtime, retries, concurrency)
  -> EXECUTION QUEUE (IndexedDB v1 locally; D1 migration prepared for remote)
  -> BACKGROUND AGENT ADAPTER (Gemini Interactions API server proxy / Mode B Local Companion)
  -> CHECKPOINT (Context Guardian + secret-redacted Smart Handoff)
  -> INDEPENDENT VERIFICATION (protected files, GitHub SHA check, tests/build)
  -> BOUNDED RECOVERY / PAUSE (backoff + jitter; never auto-retries destructive ops)
  -> MORNING REPORT (Markdown & JSON export)
```

---

## 2. Official Google Gemini Research Findings

| Product | Unattended Overnight? | Official API / Notes |
| --- | --- | --- |
| **Google AI Studio Build** | **NO** | Interactive app builder; NOT a persistent background execution runtime after browser closure. |
| **Gemini API Interactions (`ai.interactions.create`)** | **YES (via server proxy)** | Supports `background: true` (**requires `store: true`**; 1-day free / 55-day paid retention), returns `interaction.id` immediately, poll via `GET /v1beta/interactions/{id}`, cancel via `POST /v1beta/interactions/{id}/cancel`. Lifecycle: `in_progress`, `requires_action`, `completed`, `failed`, `cancelled`. |
| **Gemini Managed Agents (`antigravity-preview-09-2026`, `deep-research-*`)** | **YES (paid API key, server-side)** | Sandboxed Linux environment with `ai.environments` / `ai.environments.files.download` and write-only `ai.credentials`. Requires `@google/genai >= 2.25.0` and billing-enabled API key. |
| **Gemini Batch API** | **Async bulk only (~24h)** | Inline (<20MB) or JSONL bulk jobs with 50% discount; NOT an interactive coding/verification loop. |
| **Gemini CLI** | **Local machine only** | Requires host computer awake; not a browser PWA service. |

**Important:** Exact billed USD cost is NOT returned by the Gemini Interactions API. Reports always label USD costs as **`estimated`** or **`unknown`** unless exact billing data is explicitly supplied.

---

## 3. Two Execution Modes

- **Mode A — Remote Background Execution (Preferred for overnight):**
  - Browser submits task to a user-configured HTTPS backend/Worker proxy (never exposing raw `GEMINI_API_KEY` to the browser).
  - **Cloudflare Workers Limitation:** Standard Workers have finite CPU/wall time and cannot keep an HTTP handler alive for hours or execute shell/Playwright commands. Pair Workers with **Cron Triggers / Queues + D1 (`migrations/0002_night_shift.sql`)** to submit `background: true` interactions and poll status at bounded intervals, using an isolated sandbox runtime (such as Gemini Managed Agents) for code execution.
- **Mode B — Local Companion (Optional Desktop):**
  - Runs on Windows/macOS/Linux (`127.0.0.1:47821`) only while the computer stays powered on.
  - Pauses honestly when the computer sleeps or shuts down.
  - **Android PWA caveat:** Android cannot run the desktop companion or control the phone OS directly.

---

## 4. Credential Persistence Strategy (Security Trade-Offs)

Existing BYOK keys stay **RAM-only** in the browser. For overnight runs surviving browser closure:

1. **Recommended:** **Server-side / provider-managed credentials** (`process.env.GEMINI_API_KEY` on backend Worker/server + write-only `ai.credentials.create()` for GitHub/API egress). Secrets never enter browser storage or agent sandboxes.
2. **Short-lived delegated tokens:** OAuth2 refreshable credentials stored server-side only.
3. **Never permitted:** Raw API keys in `localStorage`, `sessionStorage`, `IndexedDB`, prompts, logs, commits, or Morning Reports.

---

## 5. Reused Existing Modules (Zero Duplication)

- `src/services/agent/schemaValidator.ts` — strict JSON Schema validation for tool calls
- `src/services/agent/toolSanitizer.ts` — prompt-injection & untrusted output fencing
- `src/services/agent/agentAuditLog.ts` — redacted append-only audit log
- `src/services/agent/executionVerifiers.ts` — independent GitHub commit/blob SHA verification
- `src/services/guardian/contextGuardian.ts` — secret redaction & context usage snapshots
- `src/services/guardian/smartHandoff.ts` — secret-redacted checkpoint handoff generation

---

## 6. Database Migration (`migrations/0002_night_shift.sql`)

Status: **Prepared locally only — NOT applied remotely.**

To apply to an isolated staging D1 instance once authorized by the owner:

```bash
npx wrangler d1 execute novel-agent-staging --remote --file=migrations/0002_night_shift.sql
```

Tables: `night_shift_tasks`, `night_shift_schedules`, `night_shift_executions`, `night_shift_checkpoints`, `night_shift_approvals`, `night_shift_usage`, `night_shift_artifacts`, `night_shift_audit_events`.

---

## 7. Expected Running Costs

- **Local-first PWA / IndexedDB / Morning Reports:** `$0/month`.
- **Cloudflare Workers + D1 + Cron Triggers (light personal usage):** Fits within Cloudflare free-tier quotas (verify account limits before enabling).
- **Gemini API / Managed Agents:** Pay-as-you-go on the **user's own** billing-enabled key (Night Shift defaults to **`$0.00` max spend per task** until raised manually). No shared owner key is ever used.

---

## 8. Steps to Run Your First Overnight Task (Owner Action Required)

1. Review and approve `feat/night-shift-autonomous-execution`.
2. Deploy or configure an isolated HTTPS backend proxy implementing `/api/night-shift/gemini/{health,interactions,cancel,result,usage}` with `GEMINI_API_KEY` stored in server secrets (never client env).
3. Apply `migrations/0002_night_shift.sql` to staging D1 when ready for cross-device/overnight remote persistence.
4. Keep `ENABLE_REMOTE_WRITES=false` for your first overnight task and select permission profile **`OBSERVE`**.
5. Schedule the task for tonight, close the browser, and inspect the verified **Morning Report** (Markdown/JSON) in the morning.

---

## 9. Rollback

```bash
git checkout release/novel-agent-rc1
```
