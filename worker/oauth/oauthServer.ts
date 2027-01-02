import {
  constantTimeEqual,
  encryptBlobAesGcm,
  OAuthStorage,
  randomOpaqueToken,
  sha256Base64Url,
  sha256Hex,
} from './oauthStorage.ts';
import {
  GRANULAR_SCOPES,
  MUTATING_SCOPES,
  OAuth21Error,
  OAuthClientRecord,
  VALID_SCOPE_SET,
} from './oauthTypes.ts';

export const OAUTH_CONSENT_VERSION = 'phase5.2-v1';
const AUTH_TX_TTL_MS = 5 * 60 * 1000;
const AUTH_CODE_TTL_MS = 2 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SAFE_TX_ID_RE = /^nvtx_[A-Za-z0-9\-_]{16,128}$/;

export function validateRedirectUri(rawUri: string): string {
  if (!rawUri || typeof rawUri !== 'string' || rawUri.length > 512) {
    throw new OAuth21Error('invalid_redirect_uri', 'Redirect URI must be a valid URL string.');
  }
  if (rawUri.includes('*') || rawUri.includes('#')) {
    throw new OAuth21Error('invalid_redirect_uri', 'Wildcard or fragment redirect URIs are forbidden.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new OAuth21Error('invalid_redirect_uri', 'Malformed redirect URI.');
  }
  const proto = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  if (proto !== 'https:' && !(proto === 'http:' && isLoopback)) {
    throw new OAuth21Error('invalid_redirect_uri', 'Redirect URI must use HTTPS (or loopback HTTP for local development).');
  }
  if (parsed.username || parsed.password) {
    throw new OAuth21Error('invalid_redirect_uri', 'Redirect URI cannot contain embedded credentials.');
  }
  return parsed.toString();
}

export function parseAndValidateScopes(rawScope: string, clientAllowedScopes?: readonly string[]): string[] {
  const parts = (rawScope || '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new OAuth21Error('invalid_scope', 'At least one valid scope must be requested.');
  }
  const unique = Array.from(new Set(parts));
  for (const s of unique) {
    if (!VALID_SCOPE_SET.has(s)) {
      throw new OAuth21Error('invalid_scope', `Unsupported scope "${s}".`);
    }
    if (clientAllowedScopes && clientAllowedScopes.length > 0 && !clientAllowedScopes.includes(s)) {
      throw new OAuth21Error('invalid_scope', `Client is not authorized for scope "${s}".`, 403);
    }
  }
  return unique;
}

export interface ValidatedTokenContext {
  tokenHash: string;
  familyId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  resourceAudience: string;
  expiresAt: number;
}

/**
 * Cloudflare-native OAuth 2.1 Authorization Server.
 * - Authorization Code Flow + mandatory PKCE S256 (blocks downgrades).
 * - Dynamic Client Registration (RFC 7591) with strict redirect validation.
 * - Explicit user consent + CSRF token verification.
 * - Audience/resource binding (RFC 8707).
 * - Short-lived access tokens + rotating refresh tokens with reuse family revocation.
 * - Zero password grant, zero tokens in URLs, zero plaintext tokens stored.
 */
export class NovelOAuth21Server {
  private readonly storage: OAuthStorage;
  private readonly issuer: string;
  private readonly mcpResourceAudience: string;
  private readonly tokenEncryptionKey?: string;
  private readonly nowFn: () => number;

  constructor(options: {
    storage: OAuthStorage;
    issuer: string;
    mcpResourceAudience?: string;
    tokenEncryptionKey?: string;
    now?: () => number;
  }) {
    this.storage = options.storage;
    this.issuer = options.issuer.replace(/\/+$/, '');
    this.mcpResourceAudience = (options.mcpResourceAudience ?? `${this.issuer}/v2/mcp`).replace(/\/+$/, '');
    this.tokenEncryptionKey = options.tokenEncryptionKey;
    this.nowFn = options.now ?? (() => Date.now());
  }

  getProtectedResourceMetadata() {
    return {
      resource: this.mcpResourceAudience,
      authorization_servers: [this.issuer],
      scopes_supported: [...GRANULAR_SCOPES],
      bearer_methods_supported: ['header'],
    };
  }

  getAuthorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/v2/oauth/authorize`,
      token_endpoint: `${this.issuer}/v2/oauth/token`,
      registration_endpoint: `${this.issuer}/v2/oauth/register`,
      revocation_endpoint: `${this.issuer}/v2/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...GRANULAR_SCOPES],
      client_id_metadata_document_supported: false,
    };
  }

  /** RFC 7591 Dynamic Client Registration (public PKCE clients only). */
  async registerClient(input: {
    client_name?: string;
    client_uri?: string;
    redirect_uris?: string[];
    grant_types?: string[];
    scope?: string;
    token_endpoint_auth_method?: string;
  }): Promise<OAuthClientRecord> {
    const clientName = String(input.client_name ?? '').trim().slice(0, 120);
    if (!clientName) {
      throw new OAuth21Error('invalid_client_metadata', 'client_name is required.');
    }
    const rawRedirects = Array.isArray(input.redirect_uris) ? input.redirect_uris : [];
    if (rawRedirects.length === 0 || rawRedirects.length > 10) {
      throw new OAuth21Error('invalid_redirect_uri', 'Provide between 1 and 10 exact redirect_uris.');
    }
    const redirectUris = Array.from(new Set(rawRedirects.map((u) => validateRedirectUri(u))));

    const grantTypes = Array.isArray(input.grant_types) && input.grant_types.length > 0
      ? input.grant_types.map(String)
      : ['authorization_code', 'refresh_token'];
    for (const gt of grantTypes) {
      if (gt !== 'authorization_code' && gt !== 'refresh_token') {
        throw new OAuth21Error('invalid_client_metadata', `Unsupported or insecure grant_type "${gt}".`);
      }
    }

    if (
      input.token_endpoint_auth_method !== undefined &&
      input.token_endpoint_auth_method !== 'none'
    ) {
      throw new OAuth21Error(
        'invalid_client_metadata',
        'Only public PKCE clients (token_endpoint_auth_method="none") are supported.'
      );
    }

    const scopes = input.scope ? parseAndValidateScopes(input.scope) : ['profile:read', 'capabilities:discover', 'tasks:read'];
    let clientUri: string | null = null;
    if (input.client_uri) {
      let parsed: URL;
      try {
        parsed = new URL(input.client_uri);
      } catch {
        throw new OAuth21Error('invalid_client_metadata', 'Malformed client_uri.');
      }
      if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        throw new OAuth21Error('invalid_client_metadata', 'client_uri must use HTTPS.');
      }
      clientUri = parsed.origin;
    }

    const record: OAuthClientRecord = {
      clientId: randomOpaqueToken('nvc_cli_', 16),
      clientName,
      clientUri,
      redirectUris,
      grantTypes,
      scopes,
      tokenEndpointAuthMethod: 'none',
      clientKind: 'dcr',
      createdAt: this.nowFn(),
      revokedAt: null,
    };
    await this.storage.saveClient(record);
    return record;
  }

  async issueConsentCsrfToken(userId: string): Promise<string> {
    const token = randomOpaqueToken('csrf_', 18);
    await this.storage.saveCsrfToken(token, userId, this.nowFn() + 5 * 60 * 1000);
    return token;
  }

  private async validateAuthorizationParams(input: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    state: string;
    resource?: string;
    nonce?: string;
  }): Promise<{
    client: OAuthClientRecord;
    validatedRedirect: string;
    scopes: string[];
    audience: string;
    nonce: string | null;
  }> {
    if (input.responseType !== 'code') {
      throw new OAuth21Error('unsupported_response_type', 'Only response_type=code is supported.');
    }
    if (
      input.codeChallengeMethod !== 'S256' ||
      !input.codeChallenge ||
      input.codeChallenge.length < 43 ||
      input.codeChallenge.length > 128 ||
      !/^[A-Za-z0-9\-_]+$/.test(input.codeChallenge)
    ) {
      throw new OAuth21Error('invalid_request', 'PKCE with S256 code_challenge is mandatory.');
    }
    if (!input.state || input.state.length < 8 || input.state.length > 256) {
      throw new OAuth21Error('invalid_request', 'State parameter (8–256 chars) is required for CSRF protection.');
    }
    const client = await this.storage.getClient(input.clientId);
    if (!client) {
      throw new OAuth21Error('invalid_client', 'Unknown or revoked OAuth client.', 401);
    }
    const validatedRedirect = validateRedirectUri(input.redirectUri);
    if (!client.redirectUris.includes(validatedRedirect)) {
      throw new OAuth21Error('invalid_redirect_uri', 'redirect_uri does not exactly match registered client URI.');
    }
    const scopes = parseAndValidateScopes(input.scope, client.scopes);
    const audience = (input.resource ?? this.mcpResourceAudience).replace(/\/+$/, '');
    if (audience !== this.mcpResourceAudience) {
      throw new OAuth21Error('invalid_target', `Unsupported resource audience "${audience}".`);
    }
    const nonce = input.nonce ? input.nonce.slice(0, 256) : null;
    return { client, validatedRedirect, scopes, audience, nonce };
  }

  /**
   * Validates the full authorization request FIRST, then stores a short-lived, single-use
   * opaque transaction ID (SHA-256 hashed in storage) for safe login handoff.
   * Never creates a transaction for invalid/malformed/unregistered client requests.
   */
  async createLoginHandoffTransaction(input: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    state: string;
    resource?: string;
    nonce?: string;
  }): Promise<{
    txId: string;
    clientName: string;
    clientOrigin: string;
    scopes: string[];
    hasMutatingScopes: boolean;
    expiresAt: number;
    expiresInSeconds: number;
  }> {
    const validated = await this.validateAuthorizationParams(input);
    const now = this.nowFn();
    const txId = randomOpaqueToken('nvtx_', 24);
    const txHash = await sha256Hex(txId);
    const expiresAt = now + AUTH_TX_TTL_MS;

    await this.storage.saveAuthTransaction({
      txHash,
      clientId: validated.client.clientId,
      redirectUri: validated.validatedRedirect,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      scopes: validated.scopes,
      state: input.state,
      resourceAudience: validated.audience,
      nonce: validated.nonce,
      userId: null,
      createdAt: now,
      expiresAt,
      consumedAt: null,
    });

    return {
      txId,
      clientName: validated.client.clientName,
      clientOrigin: validated.client.clientUri ?? new URL(validated.validatedRedirect).origin,
      scopes: validated.scopes,
      hasMutatingScopes: validated.scopes.some((s) => MUTATING_SCOPES.has(s)),
      expiresAt,
      expiresInSeconds: Math.floor(AUTH_TX_TTL_MS / 1000),
    };
  }

  async getLoginHandoffPreview(txId: string): Promise<{
    clientName: string;
    clientOrigin: string;
    scopes: string[];
    hasMutatingScopes: boolean;
    expiresAt: number;
  }> {
    if (!txId || !SAFE_TX_ID_RE.test(txId)) {
      throw new OAuth21Error('invalid_request', 'Invalid authorization transaction identifier.', 400);
    }
    const txHash = await sha256Hex(txId);
    const tx = await this.storage.getAuthTransaction(txHash);
    const now = this.nowFn();
    if (!tx || tx.consumedAt !== null || tx.expiresAt <= now) {
      throw new OAuth21Error('invalid_request', 'Authorization transaction is invalid, expired, or already used.', 400);
    }
    const client = await this.storage.getClient(tx.clientId);
    if (!client) {
      throw new OAuth21Error('invalid_client', 'Unknown or revoked OAuth client.', 401);
    }
    return {
      clientName: client.clientName,
      clientOrigin: client.clientUri ?? new URL(tx.redirectUri).origin,
      scopes: [...tx.scopes],
      hasMutatingScopes: tx.scopes.some((s) => MUTATING_SCOPES.has(s)),
      expiresAt: tx.expiresAt,
    };
  }

  async resumeLoginHandoffTransaction(input: { txId: string; userId: string }) {
    if (!input.txId || !SAFE_TX_ID_RE.test(input.txId)) {
      throw new OAuth21Error('invalid_request', 'Invalid authorization transaction identifier.', 400);
    }
    const txHash = await sha256Hex(input.txId);
    const tx = await this.storage.getAuthTransaction(txHash);
    const now = this.nowFn();
    if (!tx || tx.consumedAt !== null || tx.expiresAt <= now) {
      throw new OAuth21Error('invalid_request', 'Authorization transaction is invalid, expired, or already used.', 400);
    }
    if (tx.userId !== null && tx.userId !== input.userId) {
      throw new OAuth21Error('access_denied', 'Authorization transaction belongs to a different user session.', 403);
    }
    const bound = await this.storage.bindAuthTransactionUser(txHash, input.userId, now);
    if (!bound) {
      throw new OAuth21Error('invalid_request', 'Authorization transaction could not be bound to this session.', 400);
    }
    const client = await this.storage.getClient(tx.clientId);
    if (!client || !client.redirectUris.includes(tx.redirectUri)) {
      throw new OAuth21Error('invalid_client', 'Client registration is no longer valid.', 401);
    }
    const csrfToken = await this.issueConsentCsrfToken(input.userId);
    return {
      oauthTx: input.txId,
      clientId: client.clientId,
      clientName: client.clientName,
      clientOrigin: client.clientUri ?? new URL(tx.redirectUri).origin,
      redirectUri: tx.redirectUri,
      codeChallenge: tx.codeChallenge,
      codeChallengeMethod: tx.codeChallengeMethod,
      scopes: [...tx.scopes],
      state: tx.state,
      nonce: tx.nonce ?? undefined,
      hasMutatingScopes: tx.scopes.some((s) => MUTATING_SCOPES.has(s)),
      resourceAudience: tx.resourceAudience,
      expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      consentVersion: OAUTH_CONSENT_VERSION,
      csrfToken,
    };
  }

  async prepareConsentScreen(input: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    state: string;
    resource?: string;
    nonce?: string;
    userId: string;
  }) {
    const { client, validatedRedirect, scopes, audience } = await this.validateAuthorizationParams(input);
    const csrfToken = await this.issueConsentCsrfToken(input.userId);
    return {
      clientId: client.clientId,
      clientName: client.clientName,
      clientOrigin: client.clientUri ?? new URL(validatedRedirect).origin,
      redirectUri: validatedRedirect,
      scopes,
      hasMutatingScopes: scopes.some((s) => MUTATING_SCOPES.has(s)),
      resourceAudience: audience,
      expiresInSeconds: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      consentVersion: OAUTH_CONSENT_VERSION,
      csrfToken,
    };
  }

  async approveAuthorization(input: {
    userId: string;
    userConfirmed: boolean;
    csrfToken: string;
    oauthTx?: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    state: string;
    resource?: string;
    nonce?: string;
  }): Promise<{ redirectUrl: string; code: string; state: string; expiresAt: number }> {
    const now = this.nowFn();
    const csrfValid = await this.storage.consumeCsrfToken(input.csrfToken, input.userId, now);
    if (!csrfValid) {
      throw new OAuth21Error('invalid_csrf', 'Invalid or expired CSRF token on consent submission.', 403);
    }

    let effClientId = input.clientId;
    let effRedirectUri = input.redirectUri;
    let effCodeChallenge = input.codeChallenge;
    let effCodeChallengeMethod = input.codeChallengeMethod;
    let effScope = input.scope;
    let effState = input.state;
    let effResource = input.resource;
    let effNonce = input.nonce;

    if (input.oauthTx) {
      if (!SAFE_TX_ID_RE.test(input.oauthTx)) {
        throw new OAuth21Error('invalid_request', 'Invalid authorization transaction identifier.', 400);
      }
      const txHash = await sha256Hex(input.oauthTx);
      const tx = await this.storage.getAuthTransaction(txHash);
      if (!tx || tx.consumedAt !== null || tx.expiresAt <= now) {
        throw new OAuth21Error('invalid_request', 'Authorization transaction is invalid, expired, or already used.', 400);
      }
      if (tx.userId === null) {
        throw new OAuth21Error(
          'invalid_request',
          'Authorization transaction must be reviewed on the consent screen before submission.',
          400
        );
      }
      if (tx.userId !== input.userId) {
        throw new OAuth21Error('access_denied', 'Authorization transaction belongs to a different user session.', 403);
      }
      // Reject any client-side parameter tampering (widened OR narrowed scopes) during login handoff.
      const submittedScopes = Array.from(new Set(input.scope ? input.scope.split(/\s+/).filter(Boolean) : []));
      const scopeTampered =
        submittedScopes.length > 0 &&
        (submittedScopes.length !== tx.scopes.length || submittedScopes.some((s) => !tx.scopes.includes(s)));
      if (
        (input.clientId && input.clientId !== tx.clientId) ||
        (input.redirectUri && validateRedirectUri(input.redirectUri) !== tx.redirectUri) ||
        (input.codeChallenge && input.codeChallenge !== tx.codeChallenge) ||
        (input.codeChallengeMethod && input.codeChallengeMethod !== tx.codeChallengeMethod) ||
        (input.state && input.state !== tx.state) ||
        (input.resource && input.resource.replace(/\/+$/, '') !== tx.resourceAudience) ||
        scopeTampered
      ) {
        throw new OAuth21Error('invalid_request', 'Authorization parameters do not match the server-stored transaction.', 400);
      }
      const consumed = await this.storage.consumeAuthTransaction(txHash, input.userId, now);
      if (!consumed) {
        throw new OAuth21Error('invalid_request', 'Authorization transaction has already been consumed.', 400);
      }
      effClientId = tx.clientId;
      effRedirectUri = tx.redirectUri;
      effCodeChallenge = tx.codeChallenge;
      effCodeChallengeMethod = tx.codeChallengeMethod;
      effScope = tx.scopes.join(' ');
      effState = tx.state;
      effResource = tx.resourceAudience;
      effNonce = tx.nonce ?? undefined;
    }

    if (effCodeChallengeMethod !== 'S256' || !effCodeChallenge || effCodeChallenge.length < 43) {
      throw new OAuth21Error('invalid_request', 'PKCE S256 is mandatory.');
    }
    const client = await this.storage.getClient(effClientId);
    if (!client) {
      throw new OAuth21Error('invalid_client', 'Unknown or revoked OAuth client.', 401);
    }
    const validatedRedirect = validateRedirectUri(effRedirectUri);
    if (!client.redirectUris.includes(validatedRedirect)) {
      throw new OAuth21Error('invalid_redirect_uri', 'redirect_uri does not exactly match registered client URI.');
    }
    const scopes = parseAndValidateScopes(effScope, client.scopes);
    const audience = (effResource ?? this.mcpResourceAudience).replace(/\/+$/, '');
    if (audience !== this.mcpResourceAudience) {
      throw new OAuth21Error('invalid_target', 'Resource audience mismatch.');
    }

    await this.storage.saveConsent({
      consentId: randomOpaqueToken('cns_', 12),
      userId: input.userId,
      clientId: client.clientId,
      scopes,
      decision: input.userConfirmed ? 'approved' : 'denied',
      consentVersion: OAUTH_CONSENT_VERSION,
      createdAt: now,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });

    if (!input.userConfirmed) {
      throw new OAuth21Error('access_denied', 'User denied authorization consent.', 403);
    }

    const rawCode = randomOpaqueToken('nvc_code_', 24);
    const codeHash = await sha256Hex(rawCode);
    const familyId = randomOpaqueToken('fam_', 12);
    const expiresAt = now + AUTH_CODE_TTL_MS;

    await this.storage.saveAuthCode({
      codeHash,
      clientId: client.clientId,
      userId: input.userId,
      redirectUri: validatedRedirect,
      codeChallenge: effCodeChallenge,
      codeChallengeMethod: 'S256',
      scopes,
      resourceAudience: audience,
      nonce: effNonce ?? null,
      familyId,
      createdAt: now,
      expiresAt,
      consumedAt: null,
    });

    const url = new URL(validatedRedirect);
    url.searchParams.set('code', rawCode);
    url.searchParams.set('state', effState);
    return { redirectUrl: url.toString(), code: rawCode, state: effState, expiresAt };
  }

  async exchangeToken(input: {
    grant_type: string;
    code?: string;
    redirect_uri?: string;
    client_id?: string;
    code_verifier?: string;
    refresh_token?: string;
    resource?: string;
  }) {
    const now = this.nowFn();

    if (input.grant_type === 'password') {
      throw new OAuth21Error('unsupported_grant_type', 'Resource Owner Password grant is strictly prohibited.', 400);
    }

    if (input.grant_type === 'authorization_code') {
      if (!input.code || !input.redirect_uri || !input.client_id || !input.code_verifier) {
        throw new OAuth21Error('invalid_request', 'Missing required authorization_code parameters.');
      }
      const codeHash = await sha256Hex(input.code);
      const record = await this.storage.getAuthCode(codeHash);
      if (!record) {
        throw new OAuth21Error('invalid_grant', 'Authorization code not found.', 400);
      }
      if (record.consumedAt !== null) {
        // Authorization code replay -> revoke family immediately!
        await this.storage.revokeRefreshFamily(record.familyId, 'auth_code_replay', now);
        throw new OAuth21Error('invalid_grant', 'Authorization code already used (replay detected).', 400);
      }
      if (record.expiresAt <= now) {
        throw new OAuth21Error('invalid_grant', 'Authorization code has expired.', 400);
      }
      if (record.clientId !== input.client_id) {
        throw new OAuth21Error('invalid_grant', 'client_id does not match authorization code.', 400);
      }
      if (record.redirectUri !== validateRedirectUri(input.redirect_uri)) {
        throw new OAuth21Error('invalid_grant', 'redirect_uri mismatch.', 400);
      }
      if (input.resource && input.resource.replace(/\/+$/, '') !== record.resourceAudience) {
        throw new OAuth21Error('invalid_target', 'Requested resource audience does not match authorization.', 400);
      }
      const computedChallenge = await sha256Base64Url(input.code_verifier);
      if (!constantTimeEqual(computedChallenge, record.codeChallenge)) {
        throw new OAuth21Error('invalid_grant', 'PKCE code_verifier validation failed.', 400);
      }

      const client = await this.storage.getClient(record.clientId);
      if (!client) {
        throw new OAuth21Error('invalid_client', 'Unknown or revoked OAuth client.', 401);
      }

      const consumed = await this.storage.markAuthCodeConsumed(codeHash, now);
      if (!consumed) {
        await this.storage.revokeRefreshFamily(record.familyId, 'auth_code_race', now);
        throw new OAuth21Error('invalid_grant', 'Authorization code already consumed.', 400);
      }
      const accessToken = randomOpaqueToken('nvc_at_', 24);
      const refreshToken = randomOpaqueToken('nvc_rt_', 28);
      const accessHash = await sha256Hex(accessToken);
      const refreshHash = await sha256Hex(refreshToken);

      let encryptedRefreshMeta: string | undefined;
      if (this.tokenEncryptionKey) {
        try {
          encryptedRefreshMeta = await encryptBlobAesGcm(
            JSON.stringify({ userId: record.userId, clientId: record.clientId, familyId: record.familyId }),
            this.tokenEncryptionKey
          );
        } catch {
          throw new OAuth21Error('server_configuration_error', 'Server token encryption configuration is invalid.', 503);
        }
      }

      const committed = await this.storage.commitAuthCodeGrantAtomically({
        accessToken: {
          tokenHash: accessHash,
          familyId: record.familyId,
          userId: record.userId,
          clientId: record.clientId,
          scopes: record.scopes,
          resourceAudience: record.resourceAudience,
          createdAt: now,
          expiresAt: now + ACCESS_TOKEN_TTL_MS,
          revokedAt: null,
        },
        family: {
          familyId: record.familyId,
          userId: record.userId,
          clientId: record.clientId,
          scopes: record.scopes,
          resourceAudience: record.resourceAudience,
          activeAccessHash: accessHash,
          activeRefreshHash: refreshHash,
          usedRefreshHashes: [],
          encryptedRefreshMeta,
          createdAt: now,
          expiresAt: now + REFRESH_TOKEN_TTL_MS,
          revokedAt: null,
          revokedReason: null,
        },
        grant: {
          grantId: randomOpaqueToken('grt_', 12),
          userId: record.userId,
          clientId: record.clientId,
          clientName: client?.clientName ?? record.clientId,
          scopes: record.scopes,
          resourceAudience: record.resourceAudience,
          grantedAt: now,
          expiresAt: now + REFRESH_TOKEN_TTL_MS,
          lastUsedAt: now,
          revokedAt: null,
        },
      });
      if (!committed) {
        throw new OAuth21Error('invalid_grant', 'Authorization code race detected; token family revoked.', 400);
      }

      return {
        token_type: 'Bearer' as const,
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        scope: record.scopes.join(' '),
        resource: record.resourceAudience,
      };
    }

    if (input.grant_type === 'refresh_token') {
      if (!input.refresh_token || !input.client_id) {
        throw new OAuth21Error('invalid_request', 'refresh_token and client_id are required.');
      }
      const rtHash = await sha256Hex(input.refresh_token);
      const family = await this.storage.findRefreshFamilyByHash(rtHash);
      if (!family) {
        throw new OAuth21Error('invalid_grant', 'Unknown refresh token.', 401);
      }
      if (family.revokedAt !== null || family.expiresAt <= now) {
        throw new OAuth21Error('invalid_grant', 'Refresh token family has been revoked or expired.', 401);
      }
      if (family.clientId !== input.client_id) {
        throw new OAuth21Error('invalid_grant', 'Refresh token client mismatch.', 401);
      }
      // Reuse detection: if an already-rotated refresh token is presented, revoke the entire family!
      if (family.usedRefreshHashes.includes(rtHash) || family.activeRefreshHash !== rtHash) {
        await this.storage.revokeRefreshFamily(family.familyId, 'refresh_token_reuse_detected', now);
        throw new OAuth21Error('invalid_grant', 'Refresh token reuse detected; token family revoked.', 401);
      }

      const client = await this.storage.getClient(family.clientId);
      if (!client) {
        await this.storage.revokeRefreshFamily(family.familyId, 'client_revoked', now);
        throw new OAuth21Error('invalid_client', 'Unknown or revoked OAuth client.', 401);
      }

      // Atomically rotate active_refresh_hash inside D1 batch transaction
      const newAccess = randomOpaqueToken('nvc_at_', 24);
      const newRefresh = randomOpaqueToken('nvc_rt_', 28);
      const newAccessHash = await sha256Hex(newAccess);
      const newRefreshHash = await sha256Hex(newRefresh);

      const { rotated } = await this.storage.rotateRefreshTokenAtomically({
        familyId: family.familyId,
        clientId: input.client_id,
        expectedActiveRefreshHash: rtHash,
        newAccessToken: {
          tokenHash: newAccessHash,
          familyId: family.familyId,
          userId: family.userId,
          clientId: family.clientId,
          scopes: family.scopes,
          resourceAudience: family.resourceAudience,
          createdAt: now,
          expiresAt: now + ACCESS_TOKEN_TTL_MS,
          revokedAt: null,
        },
        newRefreshHash,
        now,
      });
      if (!rotated) {
        // Another concurrent request rotated or revoked this family first — revoke entire family immediately!
        await this.storage.revokeRefreshFamily(family.familyId, 'refresh_token_concurrent_reuse', now);
        throw new OAuth21Error('invalid_grant', 'Concurrent refresh token reuse detected; token family revoked.', 401);
      }

      return {
        token_type: 'Bearer' as const,
        access_token: newAccess,
        refresh_token: newRefresh,
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        scope: family.scopes.join(' '),
        resource: family.resourceAudience,
      };
    }

    throw new OAuth21Error('unsupported_grant_type', `Unsupported grant_type "${input.grant_type}".`);
  }

  async validateAccessToken(
    rawToken: string,
    expectedAudience?: string,
    requiredScope?: string
  ): Promise<ValidatedTokenContext> {
    if (!rawToken || !rawToken.trim()) {
      throw new OAuth21Error('invalid_token', 'Missing Bearer access token.', 401);
    }
    const now = this.nowFn();
    const tokenHash = await sha256Hex(rawToken.trim());
    const record = await this.storage.getAccessToken(tokenHash);
    if (!record) {
      throw new OAuth21Error('invalid_token', 'Access token not found.', 401);
    }
    if (record.revokedAt !== null) {
      throw new OAuth21Error('invalid_token', 'Access token has been revoked.', 401);
    }
    if (record.expiresAt <= now) {
      throw new OAuth21Error('invalid_token', 'Access token has expired.', 401);
    }
    if (await this.storage.isFamilyRevoked(record.familyId)) {
      throw new OAuth21Error('invalid_token', 'Token family has been revoked.', 401);
    }
    const family = await this.storage.getRefreshFamily(record.familyId);
    if (!family || family.revokedAt !== null) {
      throw new OAuth21Error('invalid_token', 'Token family has been revoked.', 401);
    }
    const aud = (expectedAudience ?? this.mcpResourceAudience).replace(/\/+$/, '');
    if (record.resourceAudience !== aud) {
      throw new OAuth21Error('invalid_audience', 'Access token audience mismatch.', 403);
    }
    if (requiredScope && !record.scopes.includes(requiredScope)) {
      throw new OAuth21Error('insufficient_scope', `Missing required scope "${requiredScope}".`, 403);
    }
    return {
      tokenHash: record.tokenHash,
      familyId: record.familyId,
      userId: record.userId,
      clientId: record.clientId,
      scopes: [...record.scopes],
      resourceAudience: record.resourceAudience,
      expiresAt: record.expiresAt,
    };
  }

  async revokeToken(rawToken: string): Promise<{ revoked: boolean }> {
    const now = this.nowFn();
    const hash = await sha256Hex(rawToken || '');
    const at = await this.storage.getAccessToken(hash);
    if (at) {
      await this.storage.revokeRefreshFamily(at.familyId, 'token_revoked', now);
      return { revoked: true };
    }
    const fam = await this.storage.findRefreshFamilyByHash(hash);
    if (fam) {
      await this.storage.revokeRefreshFamily(fam.familyId, 'refresh_revoked', now);
      return { revoked: true };
    }
    return { revoked: false };
  }
}
