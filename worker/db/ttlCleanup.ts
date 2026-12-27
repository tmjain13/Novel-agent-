import { D1DatabaseLike } from '../identity/identityTypes.ts';

export interface D1TtlCleanupOptions {
  /** Current timestamp in epoch milliseconds. Defaults to Date.now(). */
  now?: number;
  /** Maximum rows deleted per table per invocation. Clamped to [1, 1000]. Default 200. */
  batchSize?: number;
  /** Grace window after expiry before deleting expired rows (default 1 hour). */
  expiredGraceMs?: number;
  /** Retention window for already-revoked browser sessions (default 24 hours). */
  revokedSessionRetentionMs?: number;
  /** Retention window for fixed-window D1 rate-limit counters (default 24 hours). */
  rateLimitRetentionMs?: number;
}

export interface D1TtlCleanupResult {
  now: number;
  batchSize: number;
  deleted: {
    oidc_nonces: number;
    used_id_tokens: number;
    oauth_csrf_tokens: number;
    oauth_auth_transactions: number;
    oauth_authorization_codes: number;
    oauth_access_tokens: number;
    oauth_sessions: number;
    rate_limits: number;
  };
  totalDeleted: number;
  hasMoreLikely: boolean;
}

const DEFAULT_BATCH_SIZE = 200;
const MIN_BATCH_SIZE = 1;
const MAX_BATCH_SIZE = 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(Math.floor(val), max));
}

/**
 * Local-testable, bounded Cloudflare D1 TTL cleanup helper.
 *
 * NOTE: No Cloudflare Cron Trigger is provisioned in this repository. Invoke this helper
 * only from an explicitly approved future scheduled job or maintenance command.
 *
 * Safety invariants:
 * - Strictly parameterized SQL (`.bind(...)`) with bounded `LIMIT` per table.
 * - NEVER deletes:
 *     - `refresh_token_families`
 *     - `used_refresh_hashes` (required for refresh-token reuse detection)
 *     - `revoked_families` (durable race-condition revocation tombstones)
 *     - `oauth_sessions` rows that are active and unexpired
 *     - `oauth_access_tokens` rows that are unexpired
 *     - `users`, `identity_links`, `oauth_clients`, `mcp_client_grants`,
 *       `consent_records`, `revocation_records`, `audit_metadata`, `service_connections`.
 */
export async function runBoundedD1TtlCleanup(
  db: D1DatabaseLike,
  options: D1TtlCleanupOptions = {}
): Promise<D1TtlCleanupResult> {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? Math.floor(options.now) : Date.now();
  const batchSize = clampInt(options.batchSize, DEFAULT_BATCH_SIZE, MIN_BATCH_SIZE, MAX_BATCH_SIZE);
  const expiredGraceMs = Math.max(0, Math.floor(options.expiredGraceMs ?? ONE_HOUR_MS));
  const revokedSessionRetentionMs = Math.max(ONE_HOUR_MS, Math.floor(options.revokedSessionRetentionMs ?? ONE_DAY_MS));
  const rateLimitRetentionMs = Math.max(ONE_HOUR_MS, Math.floor(options.rateLimitRetentionMs ?? ONE_DAY_MS));

  const expiredCutoff = now - expiredGraceMs;
  const revokedSessionCutoff = now - revokedSessionRetentionMs;
  const rateLimitCutoff = now - rateLimitRetentionMs;

  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM oidc_nonces
         WHERE nonce_hash IN (
           SELECT nonce_hash FROM oidc_nonces
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM used_id_tokens
         WHERE token_hash IN (
           SELECT token_hash FROM used_id_tokens
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM oauth_csrf_tokens
         WHERE token_hash IN (
           SELECT token_hash FROM oauth_csrf_tokens
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM oauth_auth_transactions
         WHERE tx_hash IN (
           SELECT tx_hash FROM oauth_auth_transactions
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM oauth_authorization_codes
         WHERE code_hash IN (
           SELECT code_hash FROM oauth_authorization_codes
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM oauth_access_tokens
         WHERE token_hash IN (
           SELECT token_hash FROM oauth_access_tokens
           WHERE expires_at < ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM oauth_sessions
         WHERE session_id IN (
           SELECT session_id FROM oauth_sessions
           WHERE expires_at < ?
              OR (revoked_at IS NOT NULL AND revoked_at < ?)
           ORDER BY expires_at ASC
           LIMIT ?
         )`
      )
      .bind(expiredCutoff, revokedSessionCutoff, batchSize),
    db
      .prepare(
        `DELETE FROM rate_limits
         WHERE (bucket_key, window_start) IN (
           SELECT bucket_key, window_start FROM rate_limits
           WHERE window_start < ?
           ORDER BY window_start ASC
           LIMIT ?
         )`
      )
      .bind(rateLimitCutoff, batchSize),
  ]);

  const countAt = (idx: number) => Number(results[idx]?.meta?.changes ?? 0);
  const deleted = {
    oidc_nonces: countAt(0),
    used_id_tokens: countAt(1),
    oauth_csrf_tokens: countAt(2),
    oauth_auth_transactions: countAt(3),
    oauth_authorization_codes: countAt(4),
    oauth_access_tokens: countAt(5),
    oauth_sessions: countAt(6),
    rate_limits: countAt(7),
  };

  const values = Object.values(deleted);
  const totalDeleted = values.reduce((sum, n) => sum + n, 0);
  const hasMoreLikely = values.some((n) => n >= batchSize);

  return {
    now,
    batchSize,
    deleted,
    totalDeleted,
    hasMoreLikely,
  };
}
