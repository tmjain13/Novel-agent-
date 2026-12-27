-- Novel Agent Phase 5.3 — Cloudflare D1 Schema (Staging & Future Production Remote Identity + OAuth 2.1)
-- Notes:
--   * Zero plaintext secrets, access tokens, refresh tokens, or authorization codes are stored in D1.
--   * Only SHA-256 hashes and optional AES-256-GCM encrypted metadata envelopes are persisted.
--   * Never store manuscript contents or large documents in D1.
--   * Every query MUST use parameterized prepared statements (`.bind(...)`).
--   * Apply ONLY to isolated staging D1 (`novel-agent-staging`) via:
--       npx wrangler d1 execute novel-agent-staging --remote --file=worker/db/schema.sql

CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'deleted')),
  display_name TEXT,
  primary_email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS identity_links (
  link_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_subject TEXT NOT NULL,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  linked_at INTEGER NOT NULL,
  confirmed_by_user INTEGER NOT NULL DEFAULT 1,
  revoked_at INTEGER,
  UNIQUE(provider, provider_subject),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_identity_links_user ON identity_links(user_id);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  client_uri TEXT,
  redirect_uris_json TEXT NOT NULL,
  grant_types_json TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  client_kind TEXT NOT NULL DEFAULT 'dcr' CHECK (client_kind IN ('dcr', 'cimd', 'static')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oauth_clients_revoked ON oauth_clients(revoked_at);

CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  resource_audience TEXT NOT NULL,
  nonce TEXT,
  family_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id),
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_expiry ON oauth_authorization_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource_audience TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(user_id),
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id)
);
CREATE INDEX IF NOT EXISTS idx_access_tokens_family ON oauth_access_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_access_tokens_expiry ON oauth_access_tokens(expires_at);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  session_id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  user_id TEXT NOT NULL,
  client_id TEXT,
  provider TEXT,
  layer TEXT NOT NULL CHECK (layer IN ('user_auth', 'ai_host', 'service')),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')),
  rotated_from TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_user ON oauth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expiry ON oauth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_token_hash ON oauth_sessions(token_hash);

CREATE TABLE IF NOT EXISTS oidc_nonces (
  nonce_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_oidc_nonces_expiry ON oidc_nonces(expires_at);

CREATE TABLE IF NOT EXISTS used_id_tokens (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_used_id_tokens_expiry ON used_id_tokens(expires_at);

CREATE TABLE IF NOT EXISTS revoked_families (
  family_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  revoked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_token_families (
  family_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource_audience TEXT NOT NULL,
  active_refresh_hash TEXT NOT NULL,
  active_access_hash TEXT NOT NULL,
  encrypted_refresh_meta TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_reason TEXT,
  FOREIGN KEY (user_id) REFERENCES users(user_id),
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id)
);
CREATE INDEX IF NOT EXISTS idx_rt_families_user ON refresh_token_families(user_id);
CREATE INDEX IF NOT EXISTS idx_rt_families_client ON refresh_token_families(client_id);
CREATE INDEX IF NOT EXISTS idx_rt_families_active_hash ON refresh_token_families(active_refresh_hash);

CREATE TABLE IF NOT EXISTS used_refresh_hashes (
  refresh_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  used_at INTEGER NOT NULL,
  FOREIGN KEY (family_id) REFERENCES refresh_token_families(family_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_used_rt_family ON used_refresh_hashes(family_id);

CREATE TABLE IF NOT EXISTS oauth_csrf_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_csrf_expiry ON oauth_csrf_tokens(expires_at);

CREATE TABLE IF NOT EXISTS oauth_auth_transactions (
  tx_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  state TEXT NOT NULL,
  resource_audience TEXT NOT NULL,
  nonce TEXT,
  user_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id)
);
CREATE INDEX IF NOT EXISTS idx_auth_tx_expiry ON oauth_auth_transactions(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (bucket_key, window_start)
);

CREATE TABLE IF NOT EXISTS mcp_client_grants (
  grant_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  resource_audience TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(user_id),
  FOREIGN KEY (client_id) REFERENCES oauth_clients(client_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_user ON mcp_client_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_client ON mcp_client_grants(client_id);

CREATE TABLE IF NOT EXISTS service_connections (
  connection_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  auth_type TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  encrypted_credential_blob TEXT,
  status TEXT NOT NULL CHECK (status IN ('connected', 'disconnected', 'revoked', 'error')),
  connected_at INTEGER NOT NULL,
  last_verified_at INTEGER,
  revoked_at INTEGER,
  UNIQUE(user_id, service_id),
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);
CREATE INDEX IF NOT EXISTS idx_service_conn_user ON service_connections(user_id);

CREATE TABLE IF NOT EXISTS consent_records (
  consent_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'denied')),
  consent_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);
CREATE INDEX IF NOT EXISTS idx_consent_user ON consent_records(user_id);

CREATE TABLE IF NOT EXISTS revocation_records (
  revocation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  layer TEXT NOT NULL CHECK (layer IN ('user_auth', 'ai_host', 'service')),
  target_id TEXT NOT NULL,
  reason TEXT,
  revoked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revocation_target ON revocation_records(target_id);

CREATE TABLE IF NOT EXISTS pending_local_requests (
  request_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_local_user ON pending_local_requests(user_id, status);

CREATE TABLE IF NOT EXISTS audit_metadata (
  audit_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT,
  client_id TEXT,
  layer TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason_code TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_metadata(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_request ON audit_metadata(request_id);
