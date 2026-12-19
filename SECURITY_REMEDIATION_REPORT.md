# Security Remediation Report — Novel Agent

**Product Name**: Novel Agent (rebranded from *AI Novel Studio*)
**Scope**: Client PWA (`src/`), Cloudflare Worker (`worker/mcpWorker.ts`, `wrangler.jsonc`), Cloudflare Pages Headers (`public/_headers`), Test Suites (`src/test/`)

## 1. Executive Remediation Summary

The security remediation transformed the prototype OAuth/MCP and Drive BYOS surfaces into fail-closed, cryptographically bound, least-privilege subsystems without altering the core local-first IndexedDB + 9-provider session-RAM-only BYOK model:

- **Cloudflare Worker Fail-Closed Storage**: `resolveKV(env)` (`worker/mcpWorker.ts:128`) refuses all runtime execution (`503 kv_not_configured`) if `MCP_KV` is unbound, unless `ALLOW_IN_MEMORY_KV_FOR_TESTS === 'true'` is explicitly set in local test environments.
- **Cryptographic Firebase Identity Binding**: `verifyFirebaseIdToken` (`worker/mcpWorker.ts:336`) validates RS256 signatures against Google Secure Token JWKs (`iss` and `aud` pinned to `env.FIREBASE_PROJECT_ID`), preventing unauthenticated consent or caller `user_id` spoofing (`POST /oauth/authorize`).
- **OAuth 2.1 + Refresh Family Protection**: Enforces `S256` PKCE, strict redirect URI scheme checks, explicit consent flags for `mcp:write` and `authorized_projects`, RFC 7009 revocation (`POST /oauth/revoke`), and refresh-token reuse detection (`oauth_rt_used:*`) that revokes the entire token family and any bound `mcp_sess:*` records.
- **Zero Drive Token Persistence in Worker**: `worker/mcpWorker.ts` rejects `drive_access_token` during `/oauth/authorize` (`400`) and reads an ephemeral `X-BYOS-Drive-Token` header per HTTP request (`L1303`) rather than storing Drive OAuth credentials in KV.
- **Out-of-Band Approved Remote Writes**: `ENABLE_REMOTE_WRITES` defaults to `"false"` (`wrangler.jsonc:17`, `worker/mcpWorker.ts:582`). When explicitly enabled, remote chapter writes bind an approval record to `userId`, `projectId`, `chapterId`, and SHA-256 `contentHash`, requiring out-of-band Firebase-authenticated `POST /api/approvals/:approvalId/approve` (`L1555`) before replay.
- **Local Bridge Request-Hash Binding**: `src/services/mcp/localBridge.ts` (`hashMCPToolRequest`, `L77`) and `src/services/mcp/remoteMcpServer.ts` bind pending approvals to canonical SHA-256 hashes of the exact tool request (`requestHash`), blocking argument tampering between approval and replay and restricting `create_project` to wildcard `*` scope (`L294`).
- **Drive BYOS & 12-Slice Sync Parity**: `src/services/storage/googleDriveAuth.ts` sends revocations in a `POST` body (`L89`), and `src/services/storage/storageAdapter.ts` escapes Drive query literals (`escapeDriveQueryLiteral`, `L134`), syncs all 12 project slices under `novel-agent-byos-v1` (with `ai-novel-studio-byos-v1` read compatibility), and guards pushes with `BYOS_CONFLICT` (`L263`).
- **Real Continuity Engine & CSP Headers**: Extracted `runDeterministicContinuityScan` into `src/utils/continuityScanner.ts`, removed fake continuity stubs in `src/services/mcp/mcpConnector.ts`, marked unimplemented AI drafting tools `NOT_IMPLEMENTED`, replaced `window.alert` in `SettingsTab.tsx`, gated non-read-only external MCP tool execution behind UI confirmation, and added strict `public/_headers`.

## 2. Modified & Created Security Files

| Artifact | Purpose | Key Verification Point |
| :--- | :--- | :--- |
| `worker/mcpWorker.ts` | Hardened OAuth 2.1 + Streamable HTTP MCP Worker | Fail-closed KV, Firebase RS256 verification, reuse detection, CORS allowlist, `X-BYOS-Drive-Token`, SHA-256 approval binding |
| `wrangler.jsonc` | Worker deployment config | Rebranded `novel-agent-mcp`, `ENABLE_REMOTE_WRITES="false"`, no placeholder KV IDs |
| `public/_headers` | Cloudflare Pages HTTP headers | Strict CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'`, `/sw.js` `no-store` |
| `src/services/storage/googleDriveAuth.ts` | Google Drive OAuth helper | RAM-only access token, POST form-urlencoded `/revoke` |
| `src/services/storage/storageAdapter.ts` | Google Drive BYOS adapter | Query escaping, 12-slice `novel-agent-byos-v1` bundle, `BYOS_CONFLICT` check |
| `src/services/mcp/localBridge.ts` | In-browser Local Bridge (`window.novelAgentConnector`) | `hashMCPToolRequest` approval binding, `create_project` wildcard guard, legacy key read fallback |
| `src/services/mcp/mcpConnector.ts` | Local MCP tool registry & executor | Schema validation, real `runDeterministicContinuityScan`, `NOT_IMPLEMENTED` drafts, `StoryBible` init on `create_project` |
| `src/services/mcp/remoteMcpServer.ts` | Client-side Remote MCP coordinator | Removed hardcoded `'local-user'`/`['*']` defaults, added `requestHash` approval verification |
| `src/services/mcp/mcpClient.ts` | External MCP Streamable HTTP client | Strict `jsonrpc: '2.0'` validation, `Novel Agent` identity, `DELETE /mcp` session teardown |
| `src/services/mcp/a2aAdapter.ts` | A2A discovery Agent Card adapter | `novel-agent-v1` identity + honest `supportsTaskExecution: false` flag |
| `src/utils/continuityScanner.ts` | Deterministic continuity scanner | Shared by `StoryIntelligenceTab.tsx` and `mcpConnector.ts` |
| `src/components/modules/SettingsTab.tsx` | Workspace settings, Drive sync, MCP & A2A UI | 12-slice Drive sync + conflict/Force Overwrite banner, external MCP write confirmation, inline feedback |
| `src/test/securityRemediation.test.ts` | Security regression suite (`S1`–`S8`) | Tests every security fix end-to-end |
| `src/test/novelStudio.test.ts` | Core + integration suite (`1`–`52`) | Updated for `Novel Agent` rebranding & SW v4 (`novel-agent-v4-*`) |

## 3. Regression & Build Verification

- `npx tsc --noEmit`: Passed (`0` errors).
- `npx vitest run`: `2` test files, `60` tests (`52` in `novelStudio.test.ts` + `8` in `securityRemediation.test.ts`), `60` passed, `0` failed, `0` skipped.
- `npm run build` (`vite build`): Passed; generates `dist/_headers` and build-hashed `dist/sw.js` (`novel-agent-v4-<hash>`).
