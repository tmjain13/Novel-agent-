# MCP & A2A Security Architecture — Novel Agent

## 1. Remote MCP Server (`worker/mcpWorker.ts`)

- **Transport**: Streamable HTTP (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) enforcing `Mcp-Session-Id` bound to `{ sessionId, userId, clientId, familyId, scopes, authorizedProjects }`.
- **Fail-Closed State (`MCP_KV`)**: Production execution fails closed with HTTP `503 kv_not_configured` if `env.MCP_KV` is unbound (overrideable solely via `ALLOW_IN_MEMORY_KV_FOR_TESTS === 'true'` in unit tests).
- **BYOS Remote Storage Access**: Because a remote Cloudflare Worker cannot read a closed browser's IndexedDB, the Worker reads `X-BYOS-Drive-Token` transiently per HTTP request (`L1303`) and **never persists Google Drive tokens inside KV**. Missing `X-BYOS-Drive-Token` fails cleanly with `NO_REMOTE_STORAGE_BOUND`.
- **Default Read-Only Remote Policy**: `ENABLE_REMOTE_WRITES` defaults to `"false"` (`wrangler.jsonc:17`). When `"false"`, `write_chapter_content` returns an error (`L1377`).
- **Out-of-Band SHA-256 Approved Remote Writes**: Even when `ENABLE_REMOTE_WRITES="true"` and `mcp:write` scope is granted, `write_chapter_content` ignores client-supplied `{ approved: true }` flags. Unapproved calls generate an `approvalId` storing SHA-256 `contentHash` (`ownerUserId`, `projectId`, `chapterId`, `expectedUpdatedAt`) and require the human owner to approve via Firebase-authenticated `POST /api/approvals/:approvalId/approve` (listed at `GET /api/approvals`, rejected via `POST /api/approvals/:approvalId/reject`). Replaying with altered content fails `contentHash` verification; each `approvalId` is single-use and saves a `ChapterRevision` snapshot on write.

## 2. In-Browser Local Bridge (`src/services/mcp/localBridge.ts`)

- Exposed on `window.novelAgentConnector` (loaded eagerly in `src/App.tsx`).
- **Capabilities & Constraints**: Only active while the browser tab is open; cannot be reached by external cloud AI assistants (local browser runtime only).
- **Request-Hash Bound Write Approvals**: `hashMCPToolRequest` (`L77`) computes canonical SHA-256 digests of `{ toolName, projectId, args }`. Pending write approvals (`PendingWriteApproval`, `L29`) store `requestHash` and verify constant-time digest equality before execution, preventing tampered payload replay under an old approval token/ID.
- **Project Creation Gate**: `create_project` requires wildcard `'*'` project authorization (`L294`).
- **Storage Migration Compatibility**: Reads/migrates `novel_agent_mcp_*` and legacy `ai_novel_studio_mcp_*` settings while enforcing fresh session tokens.

## 3. MCP Connector Tool Engine (`src/services/mcp/mcpConnector.ts`)

- **Schema Validation**: Validates required fields, string types, and project authorization before dispatching tools.
- **Deterministic Continuity Execution**: Continuity/consistency tools (`analyze_character_consistency`, `check_timeline_conflicts`, `analyze_chapter_continuity`) run real deterministic checks via `runDeterministicContinuityScan` (`src/utils/continuityScanner.ts`) instead of mock stubs.
- **Honest Non-Implemented AI Drafting Boundary**: `create_draft`, `revise_draft`, and `prepare_chapter_outline` return explicit `NOT_IMPLEMENTED` errors (`L463`) because Novel Agent never executes LLM prose generation via background/MCP stubs without the user's session-RAM BYOK provider inside the interactive workspace.
- **Project Initialization**: `create_project` initializes full project + `StoryBible` via `StorageService.createProjectBundle` (`L573`).

## 4. External MCP Client (`src/services/mcp/mcpClient.ts`) & Settings UI

- Uses `clientInfo: { name: 'Novel Agent', version: '1.0.0' }`.
- Enforces `jsonrpc === '2.0'` response envelope checks, `initialize` + `notifications/initialized`, `Mcp-Session-Id` propagation, SSE/JSON response parsing, `AbortController` timeouts, and best-effort `DELETE /mcp` cleanup on `disconnect()`.
- External MCP bearer credentials are held in session memory only (never stored in `localStorage` or `IndexedDB`).
- `SettingsTab.tsx` requires explicit user checkbox confirmation before invoking any external MCP tool where `readOnlyHint !== true`.

## 5. A2A Agent Card (`src/services/mcp/a2aAdapter.ts`)

- Exposes `novel-agent-v1` / `Novel Agent Literary Agent` Agent Card metadata with `supportsTaskExecution: false`, explicitly documenting that discovery is metadata-only and does not run an autonomous A2A task server.
