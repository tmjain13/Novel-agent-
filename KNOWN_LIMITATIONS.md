# Known Limitations & Honest Engineering Boundaries — Novel Agent

## 1. Testing & Verification Boundaries in This Environment

The automated suite (63 tests across `src/test/novelStudio.test.ts` and `src/test/securityRemediation.test.ts`) verifies TypeScript types, Vite bundling, IndexedDB rollback/atomic transactions (`fake-indexeddb`), WebCrypto RS256 JWT verification with JWK key-rotation cache refresh, deterministic security rules, and full OAuth/MCP Worker flows including `scripts/smoke-test-mcp.mjs` over a real local Node HTTP server (`ALLOW_IN_MEMORY_KV_FOR_TESTS=true` + mocked JWK endpoint). The following external integrations were **NOT TESTED LIVE** against production cloud infrastructure in this workspace:
- Real Cloudflare Workers runtime + live Cloudflare KV namespace (`MCP_KV`) deployment (`wrangler` CLI is not installed in the workspace)
- Live Google Secure Token JWK fetch (`VerifyFirebaseIdToken` RSA network lookup) over public internet inside Cloudflare Workers
- Live browser Google Identity Services OAuth popup + live Google Drive REST API (`drive.file`) upload/download/revocation
- End-to-end external client pairing with live ChatGPT, Claude Desktop, Cursor, or VS Code MCP hosts
- Physical Safari/iOS/Android devices and real multi-origin headless browser header evaluation
- Git push/pull sync against GitHub (`tmjain13/Novel-agent-` was queried read-only via REST API at commit `7d0324e0150e10ec3a18cde732e8ffb78da88f09`; no local `.git` repository exists in `/app/applet`)

## 2. Architectural & Product Constraints

1. **Remote MCP Cannot Read Closed-Browser IndexedDB**:
   - Primary project data resides locally in browser IndexedDB (`ai_novel_studio_db`). A remote Cloudflare Worker cannot inspect your device's IndexedDB when your browser is closed.
   - Remote MCP relies on Google Drive BYOS snapshots passed with a per-request `X-BYOS-Drive-Token` header. Without an active ephemeral Drive token, remote MCP returns `NO_REMOTE_STORAGE_BOUND`.
2. **Drive Token Rotation Limitation Across Long External MCP Sessions**:
   - Because Google Drive access tokens are never persisted in `MCP_KV` for security reasons, external MCP clients requiring Drive-backed reads/writes must receive fresh `X-BYOS-Drive-Token` headers (typically ~1 hour OAuth access token TTL) from the calling client/bridge.
3. **Remote Writes Disabled by Default (`ENABLE_REMOTE_WRITES="false"`)**:
   - By default, remote MCP operates read-only. Enabling writes requires deploying with `ENABLE_REMOTE_WRITES="true"`, explicit `mcp:write` consent, and an out-of-band Firebase-authenticated owner approval via `POST /api/approvals/:approvalId/approve`.
4. **No Background LLM Execution via MCP or A2A**:
   - `create_draft`, `revise_draft`, and `prepare_chapter_outline` return `NOT_IMPLEMENTED` in `mcpConnector.ts` rather than calling any shared backend API or mocking prose.
   - `a2aAdapter.ts` publishes A2A Agent Card metadata (`supportsTaskExecution: false`) and does not run an autonomous multi-agent execution daemon.
5. **Local Bridge Requires Open Tab**:
   - `window.novelAgentConnector` runs inside browser memory only and closes when the browser tab closes.
6. **CSP `style-src 'unsafe-inline'`**:
   - Kept intentionally in `public/_headers` to support Tailwind/component inline style attributes; `script-src` strictly disallows `'unsafe-inline'` and `'unsafe-eval'`.
