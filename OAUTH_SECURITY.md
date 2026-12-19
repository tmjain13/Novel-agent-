# OAuth 2.1 & Token Security — Novel Agent Remote MCP

**Implementation**: [`worker/mcpWorker.ts`](./worker/mcpWorker.ts), [`wrangler.jsonc`](./wrangler.jsonc)

## 1. Protected Resource Metadata & Discovery

- `GET /.well-known/oauth-protected-resource` advertises `authorization_servers`, `scopes_supported` (`["mcp:read", "mcp:write"]`), and `bearer_methods_supported: ["header"]`.
- `GET /.well-known/oauth-authorization-server` publishes OAuth 2.1 endpoints (`/oauth/authorize`, `/oauth/token`, `/oauth/revoke`), `code_challenge_methods_supported: ["S256"]`, and `grant_types_supported: ["authorization_code", "refresh_token"]`.

## 2. Fail-Closed Consent & Identity Verification (`/oauth/authorize`)

- **`GET /oauth/authorize`**:
  - Validates `client_id`, `redirect_uri`, `code_challenge`, and `code_challenge_method=S256`.
  - **Never issues an authorization code** or triggers automatic redirects.
  - Returns `401` JSON for JSON clients or CSP-hardened consent instructions HTML (`frame-ancestors 'none'`).
- **`POST /oauth/authorize`**:
  - Requires `Authorization: Bearer <firebase_id_token>`.
  - Verifies signature (RS256 via Google Secure Token JWKs), expiration, issuer (`https://securetoken.google.com/<FIREBASE_PROJECT_ID>`), and audience (`<FIREBASE_PROJECT_ID>`) via `verifyFirebaseIdToken` (`worker/mcpWorker.ts:336`).
  - Rejects client-supplied `user_id` spoofing (`403` when `body.user_id !== verifiedUser.uid`).
  - Rejects `drive_access_token` in authorize payload (`400`; Drive tokens must be sent transiently via `X-BYOS-Drive-Token` per request).

## 3. Redirect URI, Scope & Project Authorization Controls

- **Redirect URI validation**: Requires `https:` URLs (or exact loopback `http://localhost` / `http://127.0.0.1` / `http://[::1]`) and rejects fragments (`#`), `javascript:`, `data:`, and non-loopback `http:`.
- **PKCE**: Strictly `S256` (`code_challenge_method === 'S256'`, minimum length `43`). `plain` is rejected.
- **Least-privilege scopes**: Defaults to `mcp:read`. Requesting `mcp:write` without explicit `write_consent_granted === true` fails closed (`403`).
- **Explicit project selection**: Empty/missing `authorized_projects` is rejected (`400`). Wildcard `["*"]` is rejected (`403`) unless `wildcard_consent_granted === true`.

## 4. Token Exchange, Rotation, Reuse Detection & Revocation

- **Authorization Code (`/oauth/token`, `grant_type=authorization_code`)**:
  - Single-use short-lived code deleted immediately on redemption.
  - Verifies `code_verifier` against stored SHA-256 `code_challenge` and enforces exact `client_id` + `redirect_uri` match.
  - Creates a `TokenFamilyRecord` (`familyId`, `userId`, `clientId`, `scopes`, `authorizedProjects`, `revoked: false`) and issues opaque `access_token` + `refresh_token`.
- **Refresh Rotation & Reuse Detection (`grant_type=refresh_token`)**:
  - Every rotated refresh token hashes into `oauth_rt_used:<sha256>` in `MCP_KV`.
  - If an already-used refresh token is presented again, the Worker marks the entire `TokenFamilyRecord` as `revoked = true` and revokes every bound `mcp_sess:*` session belonging to that `familyId`.
- **RFC 7009 Revocation (`POST /oauth/revoke`)**:
  - Accepts both `application/x-www-form-urlencoded` and `application/json`.
  - Always revokes the targeted access/refresh token, marks its `TokenFamilyRecord` revoked, and cleans up bound MCP sessions.
- **CORS Allowlist**: Strict origin checking against `ALLOWED_ORIGINS` / `ALLOWED_ORIGIN` with `Vary: Origin` and `403` rejection for disallowed origins on `/mcp`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`, and `/api/approvals`.
