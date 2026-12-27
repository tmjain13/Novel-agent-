import { D1DatabaseLike } from '../identity/identityTypes.ts';
import { OAuthStorage, sha256Hex } from './oauthStorage.ts';
import {
  AccessTokenRecord,
  AuditMetadataRecord,
  AuthorizationCodeRecord,
  ConsentAuditRecord,
  McpClientGrantRecord,
  OAuthAuthTransactionRecord,
  OAuthClientRecord,
  PendingLocalExecutionRequest,
  RefreshFamilyRecord,
} from './oauthTypes.ts';

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Durable, strongly consistent Cloudflare D1 implementation of OAuthStorage.
 * - Uses parameterized prepared statements (`.bind(...)`) exclusively.
 * - Stores SHA-256 token/code/CSRF hashes only (zero plaintext secrets).
 * - Uses conditional SQL updates checking `meta.changes === 1` for atomic
 *   single-use authorization code consumption and CSRF verification.
 * - Persists used refresh token hashes so reuse detection works across Worker isolates.
 */
export class D1OAuthStorage implements OAuthStorage {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async saveClient(client: OAuthClientRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_clients (
          client_id, client_name, client_uri, redirect_uris_json, grant_types_json,
          scopes_json, token_endpoint_auth_method, client_kind, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          client_name = excluded.client_name,
          client_uri = excluded.client_uri,
          redirect_uris_json = excluded.redirect_uris_json,
          grant_types_json = excluded.grant_types_json,
          scopes_json = excluded.scopes_json,
          revoked_at = excluded.revoked_at`
      )
      .bind(
        client.clientId,
        client.clientName,
        client.clientUri,
        JSON.stringify(client.redirectUris),
        JSON.stringify(client.grantTypes),
        JSON.stringify(client.scopes),
        client.tokenEndpointAuthMethod,
        client.clientKind,
        client.createdAt,
        client.revokedAt
      )
      .run();
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT client_id, client_name, client_uri, redirect_uris_json, grant_types_json,
                scopes_json, token_endpoint_auth_method, client_kind, created_at, revoked_at
         FROM oauth_clients
         WHERE client_id = ? AND revoked_at IS NULL`
      )
      .bind(clientId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      clientId: String(row.client_id),
      clientName: String(row.client_name),
      clientUri: row.client_uri ? String(row.client_uri) : null,
      redirectUris: parseStringArray(row.redirect_uris_json),
      grantTypes: parseStringArray(row.grant_types_json),
      scopes: parseStringArray(row.scopes_json),
      tokenEndpointAuthMethod: String(row.token_endpoint_auth_method) as OAuthClientRecord['tokenEndpointAuthMethod'],
      clientKind: String(row.client_kind) as OAuthClientRecord['clientKind'],
      createdAt: Number(row.created_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    };
  }

  async saveAuthCode(code: AuthorizationCodeRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_authorization_codes (
          code_hash, client_id, user_id, redirect_uri, code_challenge, code_challenge_method,
          scope, resource_audience, nonce, family_id, created_at, expires_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        code.codeHash,
        code.clientId,
        code.userId,
        code.redirectUri,
        code.codeChallenge,
        code.codeChallengeMethod,
        code.scopes.join(' '),
        code.resourceAudience,
        code.nonce,
        code.familyId,
        code.createdAt,
        code.expiresAt,
        code.consumedAt
      )
      .run();
  }

  async getAuthCode(codeHash: string): Promise<AuthorizationCodeRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT code_hash, client_id, user_id, redirect_uri, code_challenge, code_challenge_method,
                scope, resource_audience, nonce, family_id, created_at, expires_at, consumed_at
         FROM oauth_authorization_codes WHERE code_hash = ?`
      )
      .bind(codeHash)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      codeHash: String(row.code_hash),
      clientId: String(row.client_id),
      userId: String(row.user_id),
      redirectUri: String(row.redirect_uri),
      codeChallenge: String(row.code_challenge),
      codeChallengeMethod: 'S256',
      scopes: String(row.scope ?? '').split(/\s+/).filter(Boolean),
      resourceAudience: String(row.resource_audience),
      nonce: row.nonce ? String(row.nonce) : null,
      familyId: String(row.family_id),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
    };
  }

  /** Atomic single-use consumption across concurrent Worker requests. */
  async markAuthCodeConsumed(codeHash: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        'UPDATE oauth_authorization_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?'
      )
      .bind(now, codeHash, now)
      .run();
    if (res.meta && typeof res.meta.changes === 'number') {
      return res.meta.changes === 1;
    }
    const after = await this.getAuthCode(codeHash);
    return Boolean(after && after.consumedAt === now);
  }

  async saveAccessToken(record: AccessTokenRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_access_tokens (
          token_hash, family_id, user_id, client_id, scope, resource_audience, created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        record.tokenHash,
        record.familyId,
        record.userId,
        record.clientId,
        record.scopes.join(' '),
        record.resourceAudience,
        record.createdAt,
        record.expiresAt,
        record.revokedAt
      )
      .run();
  }

  async getAccessToken(tokenHash: string): Promise<AccessTokenRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT token_hash, family_id, user_id, client_id, scope, resource_audience, created_at, expires_at, revoked_at
         FROM oauth_access_tokens WHERE token_hash = ?`
      )
      .bind(tokenHash)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      tokenHash: String(row.token_hash),
      familyId: String(row.family_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      scopes: String(row.scope ?? '').split(/\s+/).filter(Boolean),
      resourceAudience: String(row.resource_audience),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    };
  }

  async revokeAccessToken(tokenHash: string, now: number): Promise<void> {
    await this.db
      .prepare('UPDATE oauth_access_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .bind(now, tokenHash)
      .run();
  }

  async saveRefreshFamily(family: RefreshFamilyRecord): Promise<void> {
    const stmts = [
      this.db
        .prepare(
          `INSERT INTO refresh_token_families (
            family_id, user_id, client_id, scope, resource_audience, active_refresh_hash,
            active_access_hash, encrypted_refresh_meta, created_at, expires_at, revoked_at, revoked_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(family_id) DO UPDATE SET
            active_refresh_hash = excluded.active_refresh_hash,
            active_access_hash = excluded.active_access_hash,
            encrypted_refresh_meta = COALESCE(excluded.encrypted_refresh_meta, refresh_token_families.encrypted_refresh_meta),
            revoked_at = excluded.revoked_at,
            revoked_reason = excluded.revoked_reason`
        )
        .bind(
          family.familyId,
          family.userId,
          family.clientId,
          family.scopes.join(' '),
          family.resourceAudience,
          family.activeRefreshHash,
          family.activeAccessHash,
          family.encryptedRefreshMeta ?? null,
          family.createdAt,
          family.expiresAt,
          family.revokedAt,
          family.revokedReason
        ),
      ...family.usedRefreshHashes.map((usedHash) =>
        this.db
          .prepare('INSERT OR IGNORE INTO used_refresh_hashes (refresh_hash, family_id, used_at) VALUES (?, ?, ?)')
          .bind(usedHash, family.familyId, family.createdAt)
      ),
    ];
    await this.db.batch(stmts);
  }

  private async hydrateFamily(row: Record<string, unknown>): Promise<RefreshFamilyRecord> {
    const familyId = String(row.family_id);
    const { results } = await this.db
      .prepare('SELECT refresh_hash FROM used_refresh_hashes WHERE family_id = ?')
      .bind(familyId)
      .all<Record<string, unknown>>();
    return {
      familyId,
      userId: String(row.user_id),
      clientId: String(row.client_id),
      scopes: String(row.scope ?? '').split(/\s+/).filter(Boolean),
      resourceAudience: String(row.resource_audience),
      activeRefreshHash: String(row.active_refresh_hash),
      activeAccessHash: String(row.active_access_hash),
      encryptedRefreshMeta: row.encrypted_refresh_meta ? String(row.encrypted_refresh_meta) : undefined,
      usedRefreshHashes: results.map((r) => String(r.refresh_hash)),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      revokedReason: row.revoked_reason ? String(row.revoked_reason) : null,
    };
  }

  async getRefreshFamily(familyId: string): Promise<RefreshFamilyRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT family_id, user_id, client_id, scope, resource_audience, active_refresh_hash,
                active_access_hash, encrypted_refresh_meta, created_at, expires_at, revoked_at, revoked_reason
         FROM refresh_token_families WHERE family_id = ?`
      )
      .bind(familyId)
      .first<Record<string, unknown>>();
    return row ? this.hydrateFamily(row) : null;
  }

  async findRefreshFamilyByHash(refreshHash: string): Promise<RefreshFamilyRecord | null> {
    const active = await this.db
      .prepare(
        `SELECT family_id, user_id, client_id, scope, resource_audience, active_refresh_hash,
                active_access_hash, encrypted_refresh_meta, created_at, expires_at, revoked_at, revoked_reason
         FROM refresh_token_families WHERE active_refresh_hash = ?`
      )
      .bind(refreshHash)
      .first<Record<string, unknown>>();
    if (active) return this.hydrateFamily(active);

    const used = await this.db
      .prepare('SELECT family_id FROM used_refresh_hashes WHERE refresh_hash = ?')
      .bind(refreshHash)
      .first<Record<string, unknown>>();
    if (!used) return null;
    return this.getRefreshFamily(String(used.family_id));
  }

  /**
   * Atomically records a durable tombstone AND revokes the family + all its access tokens
   * inside one D1 batch transaction so no partial revocation or late auth-code commit can survive.
   */
  async revokeRefreshFamily(familyId: string, reason: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          'INSERT INTO revoked_families (family_id, reason, revoked_at) VALUES (?, ?, ?) ON CONFLICT(family_id) DO NOTHING'
        )
        .bind(familyId, reason, now),
      this.db
        .prepare(
          'UPDATE refresh_token_families SET revoked_at = ?, revoked_reason = ? WHERE family_id = ? AND revoked_at IS NULL'
        )
        .bind(now, reason, familyId),
      this.db
        .prepare('UPDATE oauth_access_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL')
        .bind(now, familyId),
    ]);
  }

  async isFamilyRevoked(familyId: string): Promise<boolean> {
    const tomb = await this.db
      .prepare('SELECT family_id FROM revoked_families WHERE family_id = ?')
      .bind(familyId)
      .first<Record<string, unknown>>();
    if (tomb) return true;
    const fam = await this.db
      .prepare('SELECT revoked_at FROM refresh_token_families WHERE family_id = ?')
      .bind(familyId)
      .first<Record<string, unknown>>();
    return Boolean(fam && fam.revoked_at != null);
  }

  /**
   * Atomically commits the initial family, access token, and client grant ONLY if
   * no `revoked_families` tombstone exists (eliminating the auth-code race revocation gap).
   */
  async commitAuthCodeGrantAtomically(input: {
    accessToken: AccessTokenRecord;
    family: RefreshFamilyRecord;
    grant: McpClientGrantRecord;
  }): Promise<boolean> {
    const { accessToken, family, grant } = input;
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO refresh_token_families (
            family_id, user_id, client_id, scope, resource_audience, active_refresh_hash,
            active_access_hash, encrypted_refresh_meta, created_at, expires_at, revoked_at, revoked_reason
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL
          WHERE NOT EXISTS (SELECT 1 FROM revoked_families WHERE family_id = ?)`
        )
        .bind(
          family.familyId,
          family.userId,
          family.clientId,
          family.scopes.join(' '),
          family.resourceAudience,
          family.activeRefreshHash,
          family.activeAccessHash,
          family.encryptedRefreshMeta ?? null,
          family.createdAt,
          family.expiresAt,
          family.familyId
        ),
      this.db
        .prepare(
          `INSERT INTO oauth_access_tokens (
            token_hash, family_id, user_id, client_id, scope, resource_audience, created_at, expires_at, revoked_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE NOT EXISTS (SELECT 1 FROM revoked_families WHERE family_id = ?)`
        )
        .bind(
          accessToken.tokenHash,
          accessToken.familyId,
          accessToken.userId,
          accessToken.clientId,
          accessToken.scopes.join(' '),
          accessToken.resourceAudience,
          accessToken.createdAt,
          accessToken.expiresAt,
          family.familyId
        ),
      this.db
        .prepare(
          `INSERT INTO mcp_client_grants (
            grant_id, user_id, client_id, client_name, scopes_json, resource_audience,
            granted_at, expires_at, last_used_at, revoked_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE NOT EXISTS (SELECT 1 FROM revoked_families WHERE family_id = ?)`
        )
        .bind(
          grant.grantId,
          grant.userId,
          grant.clientId,
          grant.clientName,
          JSON.stringify(grant.scopes),
          grant.resourceAudience,
          grant.grantedAt,
          grant.expiresAt,
          grant.lastUsedAt,
          family.familyId
        ),
    ]);
    return (results[0]?.meta?.changes ?? 0) === 1;
  }

  /**
   * Atomically transitions active_refresh_hash -> newRefreshHash in one D1 batch transaction.
   * Only the single request presenting the current unrevoked, unexpired active_refresh_hash succeeds.
   */
  async rotateRefreshTokenAtomically(input: {
    familyId: string;
    clientId: string;
    expectedActiveRefreshHash: string;
    newAccessToken: AccessTokenRecord;
    newRefreshHash: string;
    now: number;
  }): Promise<{ rotated: boolean; family: RefreshFamilyRecord | null }> {
    const { familyId, clientId, expectedActiveRefreshHash, newAccessToken, newRefreshHash, now } = input;
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE refresh_token_families
           SET active_refresh_hash = ?, active_access_hash = ?
           WHERE family_id = ?
             AND client_id = ?
             AND active_refresh_hash = ?
             AND revoked_at IS NULL
             AND expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM revoked_families WHERE family_id = ?)`
        )
        .bind(newRefreshHash, newAccessToken.tokenHash, familyId, clientId, expectedActiveRefreshHash, now, familyId),
      this.db
        .prepare(
          `UPDATE oauth_access_tokens
           SET revoked_at = ?
           WHERE family_id = ?
             AND revoked_at IS NULL
             AND EXISTS (
               SELECT 1 FROM refresh_token_families
               WHERE family_id = ? AND active_refresh_hash = ? AND revoked_at IS NULL
             )`
        )
        .bind(now, familyId, familyId, newRefreshHash),
      this.db
        .prepare(
          `INSERT INTO oauth_access_tokens (
            token_hash, family_id, user_id, client_id, scope, resource_audience, created_at, expires_at, revoked_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE EXISTS (
            SELECT 1 FROM refresh_token_families
            WHERE family_id = ? AND active_refresh_hash = ? AND revoked_at IS NULL
          )`
        )
        .bind(
          newAccessToken.tokenHash,
          newAccessToken.familyId,
          newAccessToken.userId,
          newAccessToken.clientId,
          newAccessToken.scopes.join(' '),
          newAccessToken.resourceAudience,
          newAccessToken.createdAt,
          newAccessToken.expiresAt,
          familyId,
          newRefreshHash
        ),
      this.db
        .prepare(
          `INSERT OR IGNORE INTO used_refresh_hashes (refresh_hash, family_id, used_at)
           SELECT ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM refresh_token_families
             WHERE family_id = ? AND active_refresh_hash = ? AND revoked_at IS NULL
           )`
        )
        .bind(expectedActiveRefreshHash, familyId, now, familyId, newRefreshHash),
    ]);
    const rotated = (results[0]?.meta?.changes ?? 0) === 1;
    const family = await this.getRefreshFamily(familyId);
    return { rotated, family };
  }

  async saveCsrfToken(token: string, userId: string, expiresAt: number): Promise<void> {
    const tokenHash = await sha256Hex(token);
    await this.db
      .prepare('INSERT INTO oauth_csrf_tokens (token_hash, user_id, expires_at, consumed_at) VALUES (?, ?, ?, NULL)')
      .bind(tokenHash, userId, expiresAt)
      .run();
  }

  async consumeCsrfToken(token: string, userId: string, now: number): Promise<boolean> {
    const tokenHash = await sha256Hex(token);
    const res = await this.db
      .prepare(
        'UPDATE oauth_csrf_tokens SET consumed_at = ? WHERE token_hash = ? AND user_id = ? AND consumed_at IS NULL AND expires_at > ?'
      )
      .bind(now, tokenHash, userId, now)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async saveAuthTransaction(tx: OAuthAuthTransactionRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_auth_transactions (
          tx_hash, client_id, redirect_uri, code_challenge, code_challenge_method,
          scope, state, resource_audience, nonce, user_id, created_at, expires_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        tx.txHash,
        tx.clientId,
        tx.redirectUri,
        tx.codeChallenge,
        tx.codeChallengeMethod,
        tx.scopes.join(' '),
        tx.state,
        tx.resourceAudience,
        tx.nonce,
        tx.userId,
        tx.createdAt,
        tx.expiresAt,
        tx.consumedAt
      )
      .run();
  }

  async getAuthTransaction(txHash: string): Promise<OAuthAuthTransactionRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT tx_hash, client_id, redirect_uri, code_challenge, code_challenge_method,
                scope, state, resource_audience, nonce, user_id, created_at, expires_at, consumed_at
         FROM oauth_auth_transactions WHERE tx_hash = ?`
      )
      .bind(txHash)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      txHash: String(row.tx_hash),
      clientId: String(row.client_id),
      redirectUri: String(row.redirect_uri),
      codeChallenge: String(row.code_challenge),
      codeChallengeMethod: 'S256',
      scopes: String(row.scope ?? '').split(/\s+/).filter(Boolean),
      state: String(row.state),
      resourceAudience: String(row.resource_audience),
      nonce: row.nonce ? String(row.nonce) : null,
      userId: row.user_id ? String(row.user_id) : null,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
    };
  }

  async bindAuthTransactionUser(txHash: string, userId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE oauth_auth_transactions
         SET user_id = ?
         WHERE tx_hash = ?
           AND consumed_at IS NULL
           AND expires_at > ?
           AND (user_id IS NULL OR user_id = ?)`
      )
      .bind(userId, txHash, now, userId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async consumeAuthTransaction(txHash: string, userId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE oauth_auth_transactions
         SET user_id = ?, consumed_at = ?
         WHERE tx_hash = ?
           AND consumed_at IS NULL
           AND expires_at > ?
           AND (user_id IS NULL OR user_id = ?)`
      )
      .bind(userId, now, txHash, now, userId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async saveGrant(grant: McpClientGrantRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO mcp_client_grants (
          grant_id, user_id, client_id, client_name, scopes_json, resource_audience,
          granted_at, expires_at, last_used_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        grant.grantId,
        grant.userId,
        grant.clientId,
        grant.clientName,
        JSON.stringify(grant.scopes),
        grant.resourceAudience,
        grant.grantedAt,
        grant.expiresAt,
        grant.lastUsedAt,
        grant.revokedAt
      )
      .run();
  }

  async listGrantsForUser(userId: string): Promise<McpClientGrantRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT grant_id, user_id, client_id, client_name, scopes_json, resource_audience,
                granted_at, expires_at, last_used_at, revoked_at
         FROM mcp_client_grants WHERE user_id = ? ORDER BY granted_at DESC`
      )
      .bind(userId)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      grantId: String(row.grant_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      clientName: String(row.client_name),
      scopes: parseStringArray(row.scopes_json),
      resourceAudience: String(row.resource_audience),
      grantedAt: Number(row.granted_at),
      expiresAt: Number(row.expires_at),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    }));
  }

  async revokeGrant(userId: string, grantId: string, now: number): Promise<McpClientGrantRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT grant_id, user_id, client_id, client_name, scopes_json, resource_audience,
                granted_at, expires_at, last_used_at, revoked_at
         FROM mcp_client_grants WHERE grant_id = ? AND user_id = ?`
      )
      .bind(grantId, userId)
      .first<Record<string, unknown>>();
    if (!row) return null;

    const clientId = String(row.client_id);
    const { results: families } = await this.db
      .prepare('SELECT family_id FROM refresh_token_families WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL')
      .bind(userId, clientId)
      .all<Record<string, unknown>>();
    const stmts = [
      this.db
        .prepare('UPDATE mcp_client_grants SET revoked_at = ? WHERE grant_id = ? AND user_id = ?')
        .bind(now, grantId, userId),
    ];
    for (const f of families) {
      const fid = String(f.family_id);
      stmts.push(
        this.db
          .prepare(
            'INSERT INTO revoked_families (family_id, reason, revoked_at) VALUES (?, ?, ?) ON CONFLICT(family_id) DO NOTHING'
          )
          .bind(fid, 'grant_revoked', now),
        this.db
          .prepare(
            'UPDATE refresh_token_families SET revoked_at = ?, revoked_reason = ? WHERE family_id = ? AND revoked_at IS NULL'
          )
          .bind(now, 'grant_revoked', fid),
        this.db
          .prepare('UPDATE oauth_access_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL')
          .bind(now, fid)
      );
    }
    await this.db.batch(stmts);

    return {
      grantId: String(row.grant_id),
      userId: String(row.user_id),
      clientId,
      clientName: String(row.client_name),
      scopes: parseStringArray(row.scopes_json),
      resourceAudience: String(row.resource_audience),
      grantedAt: Number(row.granted_at),
      expiresAt: Number(row.expires_at),
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      revokedAt: now,
    };
  }

  async saveConsent(consent: ConsentAuditRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO consent_records (
          consent_id, user_id, client_id, scopes_json, decision, consent_version, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        consent.consentId,
        consent.userId,
        consent.clientId,
        JSON.stringify(consent.scopes),
        consent.decision,
        consent.consentVersion,
        consent.createdAt,
        consent.expiresAt
      )
      .run();
  }

  async recordAudit(entry: AuditMetadataRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_metadata (
          audit_id, request_id, user_id, client_id, layer, action, outcome, reason_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        entry.auditId,
        entry.requestId,
        entry.userId,
        entry.clientId,
        entry.layer,
        entry.action,
        entry.outcome,
        entry.reasonCode,
        entry.createdAt
      )
      .run();
  }

  async listAuditForUser(userId: string): Promise<AuditMetadataRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT audit_id, request_id, user_id, client_id, layer, action, outcome, reason_code, created_at
         FROM audit_metadata WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`
      )
      .bind(userId)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      auditId: String(row.audit_id),
      requestId: String(row.request_id),
      userId: row.user_id ? String(row.user_id) : null,
      clientId: row.client_id ? String(row.client_id) : null,
      layer: String(row.layer) as AuditMetadataRecord['layer'],
      action: String(row.action),
      outcome: String(row.outcome),
      reasonCode: row.reason_code ? String(row.reason_code) : null,
      createdAt: Number(row.created_at),
    }));
  }

  async savePendingLocalRequest(req: PendingLocalExecutionRequest): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO pending_local_requests (
          request_id, user_id, client_id, capability_id, reason, status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        req.requestId,
        req.userId,
        req.clientId,
        req.capabilityId,
        req.reason,
        req.status,
        req.createdAt,
        req.expiresAt
      )
      .run();
  }

  async listPendingLocalRequests(userId: string): Promise<PendingLocalExecutionRequest[]> {
    const { results } = await this.db
      .prepare(
        `SELECT request_id, user_id, client_id, capability_id, reason, status, created_at, expires_at
         FROM pending_local_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
      )
      .bind(userId)
      .all<Record<string, unknown>>();
    return results.map((row) => ({
      requestId: String(row.request_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      capabilityId: String(row.capability_id),
      reason: String(row.reason),
      status: String(row.status) as PendingLocalExecutionRequest['status'],
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }));
  }

  async updatePendingLocalRequestStatus(
    userId: string,
    requestId: string,
    status: PendingLocalExecutionRequest['status']
  ): Promise<PendingLocalExecutionRequest | null> {
    await this.db
      .prepare('UPDATE pending_local_requests SET status = ? WHERE request_id = ? AND user_id = ?')
      .bind(status, requestId, userId)
      .run();
    const row = await this.db
      .prepare(
        `SELECT request_id, user_id, client_id, capability_id, reason, status, created_at, expires_at
         FROM pending_local_requests WHERE request_id = ? AND user_id = ?`
      )
      .bind(requestId, userId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      capabilityId: String(row.capability_id),
      reason: String(row.reason),
      status: String(row.status) as PendingLocalExecutionRequest['status'],
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  async saveOidcNonce(nonce: string, expiresAt: number): Promise<void> {
    const nonceHash = await sha256Hex(nonce);
    await this.db
      .prepare('INSERT INTO oidc_nonces (nonce_hash, expires_at, consumed_at) VALUES (?, ?, NULL)')
      .bind(nonceHash, expiresAt)
      .run();
  }

  async consumeOidcNonce(nonce: string, now: number): Promise<boolean> {
    const nonceHash = await sha256Hex(nonce);
    const res = await this.db
      .prepare('UPDATE oidc_nonces SET consumed_at = ? WHERE nonce_hash = ? AND consumed_at IS NULL AND expires_at > ?')
      .bind(now, nonceHash, now)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async markIdTokenUsed(idTokenHash: string, expiresAt: number): Promise<boolean> {
    const res = await this.db
      .prepare('INSERT OR IGNORE INTO used_id_tokens (token_hash, expires_at) VALUES (?, ?)')
      .bind(idTokenHash, expiresAt)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async createBrowserSession(input: {
    sessionId: string;
    tokenHash: string;
    userId: string;
    provider: string;
    createdAt: number;
    expiresAt: number;
    rotatedFrom?: string | null;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_sessions (
          session_id, token_hash, user_id, client_id, provider, layer, status, rotated_from,
          created_at, last_seen_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, NULL, ?, 'user_auth', 'active', ?, ?, ?, ?, NULL)`
      )
      .bind(
        input.sessionId,
        input.tokenHash,
        input.userId,
        input.provider,
        input.rotatedFrom ?? null,
        input.createdAt,
        input.createdAt,
        input.expiresAt
      )
      .run();
  }

  async getActiveBrowserSessionByTokenHash(
    tokenHash: string,
    now: number
  ): Promise<{ sessionId: string; userId: string; provider: string; expiresAt: number } | null> {
    const row = await this.db
      .prepare(
        `SELECT s.session_id, s.user_id, s.provider, s.expires_at
         FROM oauth_sessions s
         INNER JOIN users u ON u.user_id = s.user_id
         WHERE s.token_hash = ?
           AND s.layer = 'user_auth'
           AND s.status = 'active'
           AND s.revoked_at IS NULL
           AND s.expires_at > ?
           AND s.provider IS NOT NULL
           AND s.provider != 'guest'
           AND u.status = 'active'
           AND u.revoked_at IS NULL`
      )
      .bind(tokenHash, now)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      sessionId: String(row.session_id),
      userId: String(row.user_id),
      provider: String(row.provider),
      expiresAt: Number(row.expires_at),
    };
  }

  async revokeBrowserSessionByTokenHash(tokenHash: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE oauth_sessions
         SET status = 'revoked', revoked_at = ?
         WHERE token_hash = ? AND revoked_at IS NULL`
      )
      .bind(now, tokenHash)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async revokeBrowserSessionById(sessionId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE oauth_sessions
         SET status = 'revoked', revoked_at = ?
         WHERE session_id = ? AND revoked_at IS NULL`
      )
      .bind(now, sessionId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async checkRateLimit(key: string, maxRequests: number, windowMs: number, now: number): Promise<boolean> {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const row = await this.db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, window_start, request_count)
         VALUES (?, ?, 1)
         ON CONFLICT(bucket_key, window_start) DO UPDATE SET request_count = request_count + 1
         RETURNING request_count`
      )
      .bind(key, windowStart)
      .first<Record<string, unknown>>();
    return Number(row?.request_count ?? 1) <= maxRequests;
  }
}
