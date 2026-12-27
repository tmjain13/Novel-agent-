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

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomOpaqueToken(prefix: string, byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return prefix + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Envelope-style AES-256-GCM encryption for persistent refresh-token metadata at rest.
 * Key must be supplied via Worker secret (`TOKEN_ENCRYPTION_KEY`) — never hardcoded.
 */
export async function encryptBlobAesGcm(plaintext: string, base64Key: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(base64Key), (c) => c.charCodeAt(0));
  if (keyBytes.byteLength !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (256-bit key).');
  }
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  const pack = (buf: Uint8Array) => btoa(String.fromCharCode(...buf));
  return `v1.${pack(iv)}.${pack(new Uint8Array(cipher))}`;
}

export async function decryptBlobAesGcm(envelope: string, base64Key: string): Promise<string> {
  const [ver, ivB64, ctB64] = envelope.split('.');
  if (ver !== 'v1' || !ivB64 || !ctB64) throw new Error('Invalid encrypted blob envelope.');
  const keyBytes = Uint8Array.from(atob(base64Key), (c) => c.charCodeAt(0));
  if (keyBytes.byteLength !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (256-bit key).');
  }
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const ct = Uint8Array.from(atob(ctB64), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(plain);
}

export interface OAuthStorage {
  saveClient(client: OAuthClientRecord): Promise<void>;
  getClient(clientId: string): Promise<OAuthClientRecord | null>;
  saveAuthCode(code: AuthorizationCodeRecord): Promise<void>;
  getAuthCode(codeHash: string): Promise<AuthorizationCodeRecord | null>;
  markAuthCodeConsumed(codeHash: string, now: number): Promise<boolean>;
  saveAccessToken(record: AccessTokenRecord): Promise<void>;
  getAccessToken(tokenHash: string): Promise<AccessTokenRecord | null>;
  revokeAccessToken(tokenHash: string, now: number): Promise<void>;
  saveRefreshFamily(family: RefreshFamilyRecord): Promise<void>;
  getRefreshFamily(familyId: string): Promise<RefreshFamilyRecord | null>;
  findRefreshFamilyByHash(refreshHash: string): Promise<RefreshFamilyRecord | null>;
  revokeRefreshFamily(familyId: string, reason: string, now: number): Promise<void>;
  saveCsrfToken(token: string, userId: string, expiresAt: number): Promise<void>;
  consumeCsrfToken(token: string, userId: string, now: number): Promise<boolean>;
  saveAuthTransaction(tx: OAuthAuthTransactionRecord): Promise<void>;
  getAuthTransaction(txHash: string): Promise<OAuthAuthTransactionRecord | null>;
  bindAuthTransactionUser(txHash: string, userId: string, now: number): Promise<boolean>;
  consumeAuthTransaction(txHash: string, userId: string, now: number): Promise<boolean>;
  saveGrant(grant: McpClientGrantRecord): Promise<void>;
  listGrantsForUser(userId: string): Promise<McpClientGrantRecord[]>;
  revokeGrant(userId: string, grantId: string, now: number): Promise<McpClientGrantRecord | null>;
  saveConsent(consent: ConsentAuditRecord): Promise<void>;
  recordAudit(entry: AuditMetadataRecord): Promise<void>;
  listAuditForUser(userId: string): Promise<AuditMetadataRecord[]>;
  savePendingLocalRequest(req: PendingLocalExecutionRequest): Promise<void>;
  listPendingLocalRequests(userId: string): Promise<PendingLocalExecutionRequest[]>;
  updatePendingLocalRequestStatus(
    userId: string,
    requestId: string,
    status: PendingLocalExecutionRequest['status']
  ): Promise<PendingLocalExecutionRequest | null>;
  commitAuthCodeGrantAtomically(input: {
    accessToken: AccessTokenRecord;
    family: RefreshFamilyRecord;
    grant: McpClientGrantRecord;
  }): Promise<boolean>;
  rotateRefreshTokenAtomically(input: {
    familyId: string;
    clientId: string;
    expectedActiveRefreshHash: string;
    newAccessToken: AccessTokenRecord;
    newRefreshHash: string;
    now: number;
  }): Promise<{ rotated: boolean; family: RefreshFamilyRecord | null }>;
  isFamilyRevoked(familyId: string): Promise<boolean>;
  saveOidcNonce(nonce: string, expiresAt: number): Promise<void>;
  consumeOidcNonce(nonce: string, now: number): Promise<boolean>;
  markIdTokenUsed(idTokenHash: string, expiresAt: number): Promise<boolean>;
  createBrowserSession(input: {
    sessionId: string;
    tokenHash: string;
    userId: string;
    provider: string;
    createdAt: number;
    expiresAt: number;
    rotatedFrom?: string | null;
  }): Promise<void>;
  getActiveBrowserSessionByTokenHash(
    tokenHash: string,
    now: number
  ): Promise<{ sessionId: string; userId: string; provider: string; expiresAt: number } | null>;
  revokeBrowserSessionByTokenHash(tokenHash: string, now: number): Promise<boolean>;
  revokeBrowserSessionById(sessionId: string, now: number): Promise<boolean>;
  checkRateLimit(key: string, maxRequests: number, windowMs: number, now: number): Promise<boolean>;
}

/**
 * In-memory OAuth 2.1 storage for local tests and dry-run verification.
 * Stores token hashes only — never plaintext bearer or refresh tokens.
 */
export class InMemoryOAuthStorage implements OAuthStorage {
  private readonly clients = new Map<string, OAuthClientRecord>();
  private readonly authCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private readonly families = new Map<string, RefreshFamilyRecord>();
  private readonly refreshHashToFamily = new Map<string, string>();
  private readonly csrf = new Map<string, { userId: string; expiresAt: number }>();
  private readonly authTransactions = new Map<string, OAuthAuthTransactionRecord>();
  private readonly grants = new Map<string, McpClientGrantRecord>();
  private readonly consents: ConsentAuditRecord[] = [];
  private readonly audits: AuditMetadataRecord[] = [];
  private readonly pendingLocal = new Map<string, PendingLocalExecutionRequest>();
  private readonly revokedFamilies = new Map<string, { reason: string; revokedAt: number }>();
  private readonly oidcNonces = new Map<string, { expiresAt: number; consumedAt: number | null }>();
  private readonly usedIdTokens = new Map<string, number>();
  private readonly browserSessions = new Map<
    string,
    { sessionId: string; tokenHash: string; userId: string; provider: string; expiresAt: number; revokedAt: number | null; status: string }
  >();
  private readonly rateWindows = new Map<string, number[]>();

  async saveClient(client: OAuthClientRecord): Promise<void> {
    this.clients.set(client.clientId, { ...client, redirectUris: [...client.redirectUris], grantTypes: [...client.grantTypes], scopes: [...client.scopes] });
  }
  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    const c = this.clients.get(clientId);
    return c && c.revokedAt === null ? { ...c, redirectUris: [...c.redirectUris], grantTypes: [...c.grantTypes], scopes: [...c.scopes] } : null;
  }

  async saveAuthCode(code: AuthorizationCodeRecord): Promise<void> {
    this.authCodes.set(code.codeHash, { ...code, scopes: [...code.scopes] });
  }
  async getAuthCode(codeHash: string): Promise<AuthorizationCodeRecord | null> {
    const r = this.authCodes.get(codeHash);
    return r ? { ...r, scopes: [...r.scopes] } : null;
  }
  async markAuthCodeConsumed(codeHash: string, now: number): Promise<boolean> {
    const r = this.authCodes.get(codeHash);
    if (!r || r.consumedAt !== null) return false;
    r.consumedAt = now;
    return true;
  }

  async saveAccessToken(record: AccessTokenRecord): Promise<void> {
    this.accessTokens.set(record.tokenHash, { ...record, scopes: [...record.scopes] });
  }
  async getAccessToken(tokenHash: string): Promise<AccessTokenRecord | null> {
    const r = this.accessTokens.get(tokenHash);
    return r ? { ...r, scopes: [...r.scopes] } : null;
  }
  async revokeAccessToken(tokenHash: string, now: number): Promise<void> {
    const r = this.accessTokens.get(tokenHash);
    if (r) r.revokedAt = now;
  }

  async saveRefreshFamily(family: RefreshFamilyRecord): Promise<void> {
    this.families.set(family.familyId, {
      ...family,
      scopes: [...family.scopes],
      usedRefreshHashes: [...family.usedRefreshHashes],
    });
    this.refreshHashToFamily.set(family.activeRefreshHash, family.familyId);
    for (const used of family.usedRefreshHashes) {
      this.refreshHashToFamily.set(used, family.familyId);
    }
  }
  async getRefreshFamily(familyId: string): Promise<RefreshFamilyRecord | null> {
    const f = this.families.get(familyId);
    return f ? { ...f, scopes: [...f.scopes], usedRefreshHashes: [...f.usedRefreshHashes] } : null;
  }
  async findRefreshFamilyByHash(refreshHash: string): Promise<RefreshFamilyRecord | null> {
    const fid = this.refreshHashToFamily.get(refreshHash);
    if (!fid) return null;
    return this.getRefreshFamily(fid);
  }
  async revokeRefreshFamily(familyId: string, reason: string, now: number): Promise<void> {
    if (!this.revokedFamilies.has(familyId)) {
      this.revokedFamilies.set(familyId, { reason, revokedAt: now });
    }
    const f = this.families.get(familyId);
    if (f && f.revokedAt === null) {
      f.revokedAt = now;
      f.revokedReason = reason;
    }
    if (f) {
      const at = this.accessTokens.get(f.activeAccessHash);
      if (at && at.revokedAt === null) at.revokedAt = now;
    }
    for (const t of this.accessTokens.values()) {
      if (t.familyId === familyId && t.revokedAt === null) {
        t.revokedAt = now;
      }
    }
  }
  async isFamilyRevoked(familyId: string): Promise<boolean> {
    if (this.revokedFamilies.has(familyId)) return true;
    const f = this.families.get(familyId);
    return Boolean(f && f.revokedAt !== null);
  }
  async commitAuthCodeGrantAtomically(input: {
    accessToken: AccessTokenRecord;
    family: RefreshFamilyRecord;
    grant: McpClientGrantRecord;
  }): Promise<boolean> {
    if (this.revokedFamilies.has(input.family.familyId)) {
      return false;
    }
    await this.saveAccessToken(input.accessToken);
    await this.saveRefreshFamily(input.family);
    await this.saveGrant(input.grant);
    return true;
  }
  async rotateRefreshTokenAtomically(input: {
    familyId: string;
    clientId: string;
    expectedActiveRefreshHash: string;
    newAccessToken: AccessTokenRecord;
    newRefreshHash: string;
    now: number;
  }): Promise<{ rotated: boolean; family: RefreshFamilyRecord | null }> {
    const f = this.families.get(input.familyId);
    if (
      !f ||
      this.revokedFamilies.has(input.familyId) ||
      f.revokedAt !== null ||
      f.expiresAt <= input.now ||
      f.clientId !== input.clientId ||
      f.activeRefreshHash !== input.expectedActiveRefreshHash
    ) {
      return { rotated: false, family: f ? { ...f, scopes: [...f.scopes], usedRefreshHashes: [...f.usedRefreshHashes] } : null };
    }
    await this.revokeAccessToken(f.activeAccessHash, input.now);
    await this.saveAccessToken(input.newAccessToken);
    f.usedRefreshHashes.push(input.expectedActiveRefreshHash);
    f.activeRefreshHash = input.newRefreshHash;
    f.activeAccessHash = input.newAccessToken.tokenHash;
    this.refreshHashToFamily.set(input.newRefreshHash, f.familyId);
    this.refreshHashToFamily.set(input.expectedActiveRefreshHash, f.familyId);
    return { rotated: true, family: { ...f, scopes: [...f.scopes], usedRefreshHashes: [...f.usedRefreshHashes] } };
  }

  async saveCsrfToken(token: string, userId: string, expiresAt: number): Promise<void> {
    this.csrf.set(token, { userId, expiresAt });
  }
  async consumeCsrfToken(token: string, userId: string, now: number): Promise<boolean> {
    const entry = this.csrf.get(token);
    if (!entry) return false;
    this.csrf.delete(token);
    return entry.userId === userId && entry.expiresAt > now;
  }

  async saveAuthTransaction(tx: OAuthAuthTransactionRecord): Promise<void> {
    this.authTransactions.set(tx.txHash, { ...tx, scopes: [...tx.scopes] });
  }
  async getAuthTransaction(txHash: string): Promise<OAuthAuthTransactionRecord | null> {
    const tx = this.authTransactions.get(txHash);
    return tx ? { ...tx, scopes: [...tx.scopes] } : null;
  }
  async bindAuthTransactionUser(txHash: string, userId: string, now: number): Promise<boolean> {
    const tx = this.authTransactions.get(txHash);
    if (!tx || tx.consumedAt !== null || tx.expiresAt <= now) return false;
    if (tx.userId !== null && tx.userId !== userId) return false;
    tx.userId = userId;
    return true;
  }
  async consumeAuthTransaction(txHash: string, userId: string, now: number): Promise<boolean> {
    const tx = this.authTransactions.get(txHash);
    if (!tx || tx.consumedAt !== null || tx.expiresAt <= now) return false;
    if (tx.userId !== null && tx.userId !== userId) return false;
    tx.userId = userId;
    tx.consumedAt = now;
    return true;
  }

  async saveGrant(grant: McpClientGrantRecord): Promise<void> {
    this.grants.set(grant.grantId, { ...grant, scopes: [...grant.scopes] });
  }
  async listGrantsForUser(userId: string): Promise<McpClientGrantRecord[]> {
    return Array.from(this.grants.values())
      .filter((g) => g.userId === userId)
      .map((g) => ({ ...g, scopes: [...g.scopes] }));
  }
  async revokeGrant(userId: string, grantId: string, now: number): Promise<McpClientGrantRecord | null> {
    const g = this.grants.get(grantId);
    if (!g || g.userId !== userId) return null;
    g.revokedAt = now;
    for (const f of this.families.values()) {
      if (f.userId === userId && f.clientId === g.clientId && f.revokedAt === null) {
        await this.revokeRefreshFamily(f.familyId, 'grant_revoked', now);
      }
    }
    return { ...g, scopes: [...g.scopes] };
  }

  async saveConsent(consent: ConsentAuditRecord): Promise<void> {
    this.consents.push({ ...consent, scopes: [...consent.scopes] });
  }
  async recordAudit(entry: AuditMetadataRecord): Promise<void> {
    this.audits.push({ ...entry });
    if (this.audits.length > 500) this.audits.splice(0, this.audits.length - 500);
  }
  async listAuditForUser(userId: string): Promise<AuditMetadataRecord[]> {
    return this.audits.filter((a) => a.userId === userId).map((a) => ({ ...a }));
  }

  async savePendingLocalRequest(req: PendingLocalExecutionRequest): Promise<void> {
    this.pendingLocal.set(req.requestId, { ...req });
  }
  async listPendingLocalRequests(userId: string): Promise<PendingLocalExecutionRequest[]> {
    return Array.from(this.pendingLocal.values())
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r }));
  }
  async updatePendingLocalRequestStatus(
    userId: string,
    requestId: string,
    status: PendingLocalExecutionRequest['status']
  ): Promise<PendingLocalExecutionRequest | null> {
    const r = this.pendingLocal.get(requestId);
    if (!r || r.userId !== userId) return null;
    r.status = status;
    return { ...r };
  }

  async saveOidcNonce(nonce: string, expiresAt: number): Promise<void> {
    const hash = await sha256Hex(nonce);
    this.oidcNonces.set(hash, { expiresAt, consumedAt: null });
  }
  async consumeOidcNonce(nonce: string, now: number): Promise<boolean> {
    const hash = await sha256Hex(nonce);
    const entry = this.oidcNonces.get(hash);
    if (!entry || entry.consumedAt !== null || entry.expiresAt <= now) return false;
    entry.consumedAt = now;
    return true;
  }
  async markIdTokenUsed(idTokenHash: string, expiresAt: number): Promise<boolean> {
    if (this.usedIdTokens.has(idTokenHash)) return false;
    this.usedIdTokens.set(idTokenHash, expiresAt);
    return true;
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
    this.browserSessions.set(input.tokenHash, {
      sessionId: input.sessionId,
      tokenHash: input.tokenHash,
      userId: input.userId,
      provider: input.provider,
      expiresAt: input.expiresAt,
      revokedAt: null,
      status: 'active',
    });
  }
  async getActiveBrowserSessionByTokenHash(
    tokenHash: string,
    now: number
  ): Promise<{ sessionId: string; userId: string; provider: string; expiresAt: number } | null> {
    const s = this.browserSessions.get(tokenHash);
    if (!s || s.status !== 'active' || s.revokedAt !== null || s.expiresAt <= now) return null;
    return { sessionId: s.sessionId, userId: s.userId, provider: s.provider, expiresAt: s.expiresAt };
  }
  async revokeBrowserSessionByTokenHash(tokenHash: string, now: number): Promise<boolean> {
    const s = this.browserSessions.get(tokenHash);
    if (!s || s.revokedAt !== null) return false;
    s.revokedAt = now;
    s.status = 'revoked';
    return true;
  }
  async revokeBrowserSessionById(sessionId: string, now: number): Promise<boolean> {
    for (const s of this.browserSessions.values()) {
      if (s.sessionId === sessionId && s.revokedAt === null) {
        s.revokedAt = now;
        s.status = 'revoked';
        return true;
      }
    }
    return false;
  }

  async checkRateLimit(key: string, maxRequests: number, windowMs: number, now: number): Promise<boolean> {
    const cutoff = now - windowMs;
    const list = (this.rateWindows.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= maxRequests) {
      this.rateWindows.set(key, list);
      return false;
    }
    list.push(now);
    this.rateWindows.set(key, list);
    return true;
  }
}
