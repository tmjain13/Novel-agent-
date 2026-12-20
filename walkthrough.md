# Novel Agent — Security Walkthrough & Proof-of-Concept Verification

# Security Summary

**Reviewed Files**: 94 workspace files across `src/`, `worker/`, `public/`, `scripts/`, and configuration files (`wrangler.jsonc`, `vite.config.ts`, `metadata.json`, `firebase-applet-config.json`).
**Issues Resolved**: 16 safeguards implemented across Phase 1 and Phase 2 remediation.

### Safeguards Implemented & Verified
| Area | File | Safeguard Summary |
| :--- | :--- | :--- |
| Worker Storage Boundary | `worker/mcpWorker.ts` | Fails closed (`503 kv_not_configured`) when `MCP_KV` is absent and rejects `ALLOW_IN_MEMORY_KV_FOR_TESTS` on `.workers.dev` / `.pages.dev` hosts. |
| Firebase Auth & JWK Rotation | `worker/mcpWorker.ts` | Verifies RS256 Firebase ID tokens (`iss`, `aud`, `exp`, `iat`, `auth_time`, `sub`) against Google Secure Token JWKs with automatic cache refresh if a rotated `kid` is encountered; blocks `user_id` spoofing (`403`). |
| OAuth 2.1 PKCE & Reuse Guard | `worker/mcpWorker.ts`, `remoteMcpServer.ts` | Enforces `S256` PKCE, strict HTTPS/loopback `redirect_uri` rules, read-only default scope, explicit `authorized_projects`, RFC 7009 form/JSON revocation, and refresh-token reuse detection revoking the entire token family and MCP sessions. |
| Zero Persistent Drive Tokens | `worker/mcpWorker.ts`, `googleDriveAuth.ts` | Rejects `drive_access_token` at `/oauth/authorize`, reads ephemeral `X-BYOS-Drive-Token` headers per request only, keeps Drive tokens RAM-only, and sends revocations in `POST` body. |
| Out-of-Band Approved Remote Writes | `worker/mcpWorker.ts` | Keeps `ENABLE_REMOTE_WRITES="false"` by default; when enabled, enforces owner-bound SHA-256 `contentHash`, `expectedChapterUpdatedAt` conflict checks, single-use `POST /api/approvals/:id/approve`, and `ChapterRevision` snapshots. |
| Streamable HTTP MCP Protocol | `worker/mcpWorker.ts`, `mcpClient.ts` | Negotiates protocol version (`2025-06-18`, `2025-03-26`, `2024-11-05`), handles `notifications/*` with `202 Accepted`, returns `Allow` header on `405`, binds `Mcp-Session-Id` on all session replies, and scrubs token echoes from errors. |
| Drive BYOS 12-Slice Atomic Sync | `src/db/storage.ts`, `storageAdapter.ts`, `SettingsTab.tsx` | Escapes Drive query literals (`escapeDriveQueryLiteral`), enforces `BYOS_CONFLICT` checks, validates pulled bundles, and persists all 12 slices inside one atomic IndexedDB transaction (`StorageService.upsertProjectBundle`) to recover cleanly from partial write errors. |
| Local Bridge & Connector Hygiene | `localBridge.ts`, `mcpConnector.ts` | Binds write approvals to SHA-256 `requestHash`, claims approvals synchronously before async execution, gates `create_project` behind `*`, pins `id`/`novelId` in `update_character`, runs real deterministic continuity scans, and marks unimplemented LLM tools `NOT_IMPLEMENTED`. |
| CSP & RAM-Only BYOK | `public/_headers`, `providerRegistry.ts` | Enforces strict CSP (`script-src 'self'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`) while keeping all 9 AI provider keys strictly in session RAM. |
| Smart AI Connect & OpenRouter PKCE | `openRouterOAuth.ts`, `SmartConnectWizard.tsx`, `providerAdapters.ts`, `App.tsx` | Enforces HTTPS/loopback `redirect_uri` validation, `S256` PKCE, strict `sessionStorage` transaction integrity (charset, origin, 5-min TTL), synchronous consumption before token exchange, `cache: 'no-store'` / `referrerPolicy: 'no-referrer'` / `redirect: 'error'` exchange fetch, verifier/code/key redaction, control-character rejection, RAM-only returned key storage, and exact `URLSearchParams` callback matching. |

## PoC Verification

### 1. Atomic 12-Slice IndexedDB Rollback on Sync Failure (`src/db/storage.ts`)
- **Scenario**: Pull an updated 12-slice Drive BYOS bundle over an existing local project when the IndexedDB transaction aborts mid-commit.
- **Step-by-Step Trace**:
  1. `SettingsTab.tsx` invokes `StorageService.upsertProjectBundle(...)`.
  2. `upsertProjectBundle` clones into an isolated `nextCache` and opens a single `readwrite` IndexedDB transaction across all 12 stores.
  3. On `tx.onabort` or `tx.onerror`, the promise rejects before reaching `memoryCache = nextCache`.
- **Outcome**: **Handled Safely** — Neither IndexedDB nor `memoryCache` retains partial updates.

### 2. Unbound KV & Edge-Host Test Flag Rejection (`worker/mcpWorker.ts`)
- **Scenario**: Request hits `https://novel-agent-mcp.example.workers.dev/oauth/authorize` without `MCP_KV`, even if `ALLOW_IN_MEMORY_KV_FOR_TESTS="true"` was misconfigured.
- **Step-by-Step Trace**:
  1. `resolveKV(env, url.hostname)` detects `.workers.dev` and ignores `ALLOW_IN_MEMORY_KV_FOR_TESTS`.
  2. `kv` resolves to `null`, returning HTTP `503 kv_not_configured`.
- **Outcome**: **Handled Safely** — Production edge hosts never fall back to isolate-local maps.

### 3. Concurrent Write Conflict Between Remote Approval & Replay (`worker/mcpWorker.ts`)
- **Scenario**: An external client receives approval for `update_chapter`, the author updates that chapter on Drive before replay, and the client submits the old `approvalId`.
- **Step-by-Step Trace**:
  1. Approval stores `expectedChapterUpdatedAt` from the initial snapshot.
  2. On replay, `existing.updatedAt > appr.expectedChapterUpdatedAt` triggers at `worker/mcpWorker.ts`.
  3. Worker deletes the stale approval and returns JSON-RPC error `-32009` (`BYOS_CONFLICT`).
- **Outcome**: **Handled Safely** — Newer author prose is never silently overwritten.

### 4. Tampered OpenRouter PKCE Transaction & Exchange Error Echo (`src/services/ai/openRouterOAuth.ts`)
- **Scenario**: A tampered `sessionStorage` entry sets a 1-hour TTL or non-HTTPS `redirectUri`, or an HTTP 400 error body echoes back `code_verifier` and `code`.
- **Step-by-Step Trace**:
  1. `readPendingOpenRouterTransaction()` checks `providerId`, base64url charset/length bounds, HTTPS/loopback scheme, `smart_ai_oauth=openrouter` param, and `expiresAt - createdAt <= 5 minutes`. Invalid entries are wiped and rejected before any `fetch`.
  2. On a valid transaction, the exchange POST sets `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`, and `redirect: 'error'`, and passes any error text through `scrubOAuthSecrets(errText, [pending.codeVerifier, code])`.
  3. Returned keys are rejected if they contain whitespace/control characters and are written solely to session RAM via `StorageService.setProviderApiKey`.
- **Outcome**: **Handled Safely** — Note: because OpenRouter's PKCE flow does not guarantee echoing `state`, classic `state`-parameter CSRF protection is not claimed; PKCE `S256` verifier binding and single-use 5-minute `sessionStorage` correlation prevent code interception and reject uninitiated callbacks.
