# AI Novel Studio — Authentication & Security

## 1. Token & Session Management
- Sessions are generated locally with cryptographically secure tokens (`mcp_token_...`).
- Tokens expire after 24 hours and can be instantly revoked in **Settings > Connector**.
- Scopes are strictly enforced (`read-only` blocks all write/update tools).

## 2. Prompt Injection & Data Safety
- All manuscript content is treated as untrusted data.
- Write operations return diff previews before applying updates to IndexedDB.
