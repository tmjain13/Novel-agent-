import {
  disableGoogleAutoSelect,
  GisClientError,
  initializeGoogleIdentityClient,
  promptGoogleIdToken,
} from './googleIdentityClient';
import { defaultIdentityManager, IdentityManager } from './identityManager';
import { ClientIdentityProviderId, ClientUserIdentity } from './identityTypes';

export type AuthFlowState =
  | 'initializing'
  | 'local_guest'
  | 'unauthenticated'
  | 'authenticating'
  | 'authenticated'
  | 'session_expired'
  | 'service_unavailable'
  | 'configuration_missing'
  | 'error';

export type AuthErrorCode =
  | 'configuration_missing'
  | 'invalid_api_origin'
  | 'offline'
  | 'network_error'
  | 'timeout'
  | 'cancelled'
  | 'script_unavailable'
  | 'invalid_nonce'
  | 'id_token_replay'
  | 'authentication_required'
  | 'account_revoked'
  | 'forbidden'
  | 'rate_limited'
  | 'service_unavailable'
  | 'invalid_response'
  | 'origin_not_allowed'
  | 'already_in_progress'
  | 'unknown';

export class AuthServiceError extends Error {
  readonly code: AuthErrorCode;
  readonly httpStatus?: number;
  readonly retryable: boolean;

  constructor(code: AuthErrorCode, message: string, options?: { httpStatus?: number; retryable?: boolean }) {
    super(message);
    this.name = 'AuthServiceError';
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.retryable = options?.retryable ?? false;
  }
}

export interface AuthSessionSnapshot {
  authenticated: true;
  userId: string;
  displayName: string | null;
  emailVerified: boolean;
  provider: Exclude<ClientIdentityProviderId, 'guest'>;
  expiresAt: number;
  created?: boolean;
}

export interface AuthBroadcastEvent {
  type: 'signed_in' | 'logged_out' | 'session_expired' | 'session_rotated';
  at: number;
}

const AUTH_CHANNEL_NAME = 'novel_agent_auth_events';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

function readViteEnv(name: string): string {
  try {
    const env = (import.meta as { env?: Record<string, string | undefined> }).env;
    return typeof env?.[name] === 'string' ? env[name]!.trim() : '';
  } catch {
    return '';
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function getConfiguredGoogleClientId(override?: string): string {
  return (override ?? readViteEnv('VITE_GOOGLE_CLIENT_ID')).trim();
}

/**
 * Validates and normalizes the authentication backend origin.
 * Allows HTTPS origins or explicit loopback HTTP URLs (for local development/tests).
 * Never permits insecure remote HTTP, credentials, query strings, or hash fragments.
 */
export function normalizeAuthApiOrigin(rawOrigin?: string): string | null {
  const clean = (rawOrigin ?? '').trim();
  if (!clean) return null;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.origin;
  }
  return null;
}

export function getConfiguredAuthApiOrigin(override?: string): string | null {
  const raw = override ?? readViteEnv('VITE_AUTH_API_ORIGIN');
  return normalizeAuthApiOrigin(raw);
}

export interface CrossSiteCheckOptions {
  /**
   * Optional explicitly verified registrable custom domains (e.g., ["example.com"]) where
   * subdomains are known to be same-site. Never pass public suffixes (e.g., "workers.dev",
   * "pages.dev", "co.uk").
   */
  knownSameSiteDomains?: readonly string[];
}

function isIpv4OrIpv6Literal(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (h.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

function matchesDeclaredSameSiteDomain(hostname: string, domain: string): boolean {
  const cleanHost = hostname.toLowerCase().replace(/\.$/, '');
  const cleanDomain = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!cleanDomain || cleanDomain.includes('*') || !cleanDomain.includes('.')) {
    return false;
  }
  const labels = cleanDomain.split('.');
  if (labels.length < 2 || labels.some((l) => !l)) {
    return false;
  }
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

/**
 * Conservatively determines whether frontend and auth backend origins should be treated as
 * cross-site for `SameSite=Lax` cookie warnings.
 *
 * Security & accuracy invariants:
 * - Never relies on a homemade Public Suffix List or `.slice(-2)` heuristic.
 * - Enforces schemeful comparison (`http:` vs `https:` is always cross-site).
 * - Fails conservatively (`true` = cross-site warning shown) on invalid, unsupported, or
 *   uncertain origin pairs such as `a.workers.dev` vs `b.workers.dev`, `a.pages.dev` vs
 *   `b.pages.dev`, or `a.co.uk` vs `b.co.uk`.
 * - Only treats differing non-loopback hostnames as same-site when explicitly declared via
 *   `options.knownSameSiteDomains`.
 */
export function isCrossSiteOriginPair(
  frontendOrigin?: string | null,
  backendOrigin?: string | null,
  options?: CrossSiteCheckOptions
): boolean {
  if (!frontendOrigin || !backendOrigin) return true;
  try {
    const f = new URL(frontendOrigin);
    const b = new URL(backendOrigin);
    if ((f.protocol !== 'https:' && f.protocol !== 'http:') || (b.protocol !== 'https:' && b.protocol !== 'http:')) {
      return true;
    }
    if (!f.hostname || !b.hostname) {
      return true;
    }
    if (f.origin === b.origin) {
      return false;
    }
    // Schemeful same-site: HTTP and HTTPS are always cross-site.
    if (f.protocol !== b.protocol) {
      return true;
    }
    // Local development convenience only (same scheme). Production/staging never use loopback.
    if (isLoopbackHost(f.hostname) && isLoopbackHost(b.hostname)) {
      return false;
    }
    // Distinct IP literals are never same-site.
    if (isIpv4OrIpv6Literal(f.hostname) || isIpv4OrIpv6Literal(b.hostname)) {
      return true;
    }
    const declaredDomains = options?.knownSameSiteDomains;
    if (declaredDomains && declaredDomains.length > 0) {
      for (const domain of declaredDomains) {
        if (matchesDeclaredSameSiteDomain(f.hostname, domain) && matchesDeclaredSameSiteDomain(b.hostname, domain)) {
          return false;
        }
      }
    }
    // Without an authoritative PSL or explicit same-site custom domain, classify conservatively as cross-site.
    return true;
  } catch {
    return true;
  }
}

function redactTokenLikeText(raw: string): string {
  // Prevent accidental leakage of JWTs, opaque session tokens, or cookie values in errors.
  return raw
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]')
    .replace(/nvs_[A-Za-z0-9_-]+/g, '[redacted-session]')
    .replace(/novel_session=[^\s;]+/g, 'novel_session=[redacted]')
    .slice(0, 220);
}

export function handleAuthenticationError(err: unknown): AuthServiceError {
  if (err instanceof AuthServiceError) return err;
  if (err instanceof GisClientError) {
    return new AuthServiceError(err.code, redactTokenLikeText(err.message), {
      retryable: err.code === 'timeout' || err.code === 'script_unavailable',
    });
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return new AuthServiceError('cancelled', 'Authentication request was cancelled.', { retryable: true });
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new AuthServiceError('offline', 'You appear to be offline.', { retryable: true });
  }
  const msg = err instanceof Error ? err.message : String(err ?? 'Unknown authentication error');
  if (/abort|cancel/i.test(msg)) {
    return new AuthServiceError('cancelled', 'Authentication request was cancelled.', { retryable: true });
  }
  if (/timeout|timed out/i.test(msg)) {
    return new AuthServiceError('timeout', 'Authentication request timed out.', { retryable: true });
  }
  if (/failed to fetch|network|load failed/i.test(msg)) {
    return new AuthServiceError('network_error', 'Network error while contacting authentication server.', {
      retryable: true,
    });
  }
  return new AuthServiceError('unknown', redactTokenLikeText(msg), { retryable: false });
}

function mapHttpError(status: number, payload: Record<string, unknown> | null): AuthServiceError {
  const errCode = typeof payload?.error === 'string' ? payload.error : '';
  const safeMsg = redactTokenLikeText(
    typeof payload?.error_description === 'string'
      ? payload.error_description
      : typeof payload?.message === 'string'
      ? payload.message
      : `Authentication request failed (HTTP ${status}).`
  );

  if (status === 401) {
    if (errCode === 'invalid_nonce') {
      return new AuthServiceError('invalid_nonce', safeMsg, { httpStatus: 401, retryable: true });
    }
    if (errCode === 'id_token_replay') {
      return new AuthServiceError('id_token_replay', safeMsg, { httpStatus: 401, retryable: false });
    }
    if (errCode === 'account_revoked') {
      return new AuthServiceError('account_revoked', safeMsg, { httpStatus: 401, retryable: false });
    }
    return new AuthServiceError('authentication_required', safeMsg, { httpStatus: 401, retryable: false });
  }
  if (status === 403) {
    if (errCode === 'origin_not_allowed') {
      return new AuthServiceError('origin_not_allowed', safeMsg, { httpStatus: 403, retryable: false });
    }
    return new AuthServiceError('forbidden', safeMsg, { httpStatus: 403, retryable: false });
  }
  if (status === 429) {
    return new AuthServiceError('rate_limited', safeMsg, { httpStatus: 429, retryable: true });
  }
  if (status === 503) {
    if (errCode === 'google_oauth_not_configured') {
      return new AuthServiceError('configuration_missing', safeMsg, { httpStatus: 503, retryable: false });
    }
    return new AuthServiceError('service_unavailable', safeMsg, { httpStatus: 503, retryable: true });
  }
  if (status >= 500) {
    return new AuthServiceError('service_unavailable', safeMsg, { httpStatus: status, retryable: true });
  }
  return new AuthServiceError('unknown', safeMsg, { httpStatus: status, retryable: false });
}

function parseSessionSnapshot(payload: unknown): AuthSessionSnapshot | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  if (obj.authenticated !== true) return null;
  if (typeof obj.userId !== 'string' || !obj.userId.trim()) return null;
  if (typeof obj.provider !== 'string' || !obj.provider.trim() || obj.provider === 'guest') return null;
  if (typeof obj.expiresAt !== 'number' || !Number.isFinite(obj.expiresAt)) return null;
  const provider = obj.provider as Exclude<ClientIdentityProviderId, 'guest'>;
  if (provider !== 'google' && provider !== 'github' && provider !== 'oidc') return null;
  return {
    authenticated: true,
    userId: obj.userId.trim(),
    displayName: typeof obj.displayName === 'string' && obj.displayName.trim() ? obj.displayName.trim() : null,
    emailVerified: obj.emailVerified === true,
    provider,
    expiresAt: obj.expiresAt,
    created: typeof obj.created === 'boolean' ? obj.created : undefined,
  };
}

function snapshotToClientIdentity(snapshot: AuthSessionSnapshot): ClientUserIdentity {
  return {
    userId: snapshot.userId,
    provider: snapshot.provider,
    // Backend holds the immutable provider subject; never expose or fabricate it on client.
    providerSubject: snapshot.userId,
    displayName: snapshot.displayName ?? 'Verified User',
    email: null,
    emailVerified: snapshot.emailVerified,
    isGuest: false,
    remotePrivilegesAllowed: true,
    linkedProviders: [snapshot.provider],
    createdAt: Date.now(),
    sessionStatus: 'active',
  };
}

function broadcastAuthEvent(event: AuthBroadcastEvent): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
      ch.postMessage(event);
      ch.close();
    }
  } catch {
    // BroadcastChannel unavailable in restricted environments
  }
}

export function subscribeToAuthEvents(listener: (event: AuthBroadcastEvent) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') {
    return () => {};
  }
  try {
    const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
    const onMessage = (e: MessageEvent<unknown>) => {
      const data = e.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const obj = data as Record<string, unknown>;
      if (
        (obj.type === 'signed_in' ||
          obj.type === 'logged_out' ||
          obj.type === 'session_expired' ||
          obj.type === 'session_rotated') &&
        typeof obj.at === 'number'
      ) {
        listener({ type: obj.type, at: obj.at });
      }
    };
    ch.addEventListener('message', onMessage);
    return () => {
      ch.removeEventListener('message', onMessage);
      ch.close();
    };
  } catch {
    return () => {};
  }
}

export interface AuthServiceOptions {
  apiOrigin?: string;
  googleClientId?: string;
  fetchImpl?: typeof fetch;
  identityManager?: IdentityManager;
  timeoutMs?: number;
  acquireIdToken?: (params: { clientId: string; nonce: string; signal?: AbortSignal }) => Promise<string>;
}

/**
 * Frontend authentication client for Novel Agent Phase 5.5.
 *
 * Strictly cookie-based (`credentials: 'include'`):
 * - NEVER reads, stores, or logs HttpOnly session cookies.
 * - NEVER persists Google ID tokens in browser storage.
 * - NEVER trusts frontend-supplied user IDs or email addresses as identity proof.
 * - Keeps Google Sign-In strictly isolated from AI Host OAuth and Google Drive BYOS.
 */
export class AuthService {
  private readonly rawApiOrigin: string | undefined;
  private readonly rawGoogleClientId: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly identityManager: IdentityManager;
  private readonly timeoutMs: number;
  private readonly acquireIdTokenOverride?: AuthServiceOptions['acquireIdToken'];
  private inFlightAuth: Promise<AuthSessionSnapshot> | null = null;

  constructor(options?: AuthServiceOptions) {
    this.rawApiOrigin = options?.apiOrigin;
    this.rawGoogleClientId = options?.googleClientId;
    this.fetchImpl = options?.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.identityManager = options?.identityManager ?? defaultIdentityManager;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.acquireIdTokenOverride = options?.acquireIdToken;
  }

  getGoogleClientId(): string {
    return getConfiguredGoogleClientId(this.rawGoogleClientId);
  }

  getApiOrigin(): string | null {
    return getConfiguredAuthApiOrigin(this.rawApiOrigin);
  }

  isConfigured(): boolean {
    return Boolean(this.getGoogleClientId() && this.getApiOrigin());
  }

  hasInvalidApiOrigin(): boolean {
    const raw = (this.rawApiOrigin ?? readViteEnv('VITE_AUTH_API_ORIGIN')).trim();
    return raw.length > 0 && normalizeAuthApiOrigin(raw) === null;
  }

  getConfigurationStatus(): {
    googleClientConfigured: boolean;
    apiOriginConfigured: boolean;
    invalidApiOrigin: boolean;
    ready: boolean;
    crossSiteWarning: boolean;
  } {
    const googleClientConfigured = this.getGoogleClientId().length > 0;
    const apiOrigin = this.getApiOrigin();
    const invalidApiOrigin = this.hasInvalidApiOrigin();
    const frontendOrigin = typeof window !== 'undefined' ? window.location.origin : null;
    return {
      googleClientConfigured,
      apiOriginConfigured: Boolean(apiOrigin),
      invalidApiOrigin,
      ready: googleClientConfigured && Boolean(apiOrigin),
      crossSiteWarning: apiOrigin ? isCrossSiteOriginPair(frontendOrigin, apiOrigin) : false,
    };
  }

  private requireApiOrigin(): string {
    if (this.hasInvalidApiOrigin()) {
      throw new AuthServiceError(
        'invalid_api_origin',
        'Configured VITE_AUTH_API_ORIGIN must be HTTPS (or localhost/127.0.0.1 for local development).'
      );
    }
    const origin = this.getApiOrigin();
    if (!origin) {
      throw new AuthServiceError(
        'configuration_missing',
        'Authentication Worker URL (VITE_AUTH_API_ORIGIN) is not configured.'
      );
    }
    return origin;
  }

  private async fetchWithTimeout(
    path: string,
    init: RequestInit,
    externalSignal?: AbortSignal
  ): Promise<{ response: Response; json: Record<string, unknown> | null }> {
    const origin = this.requireApiOrigin();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new AuthServiceError('offline', 'You appear to be offline.', { retryable: true });
    }
    if (externalSignal?.aborted) {
      throw new AuthServiceError('cancelled', 'Authentication request was cancelled.', { retryable: true });
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(`${origin}${path}`, {
        ...init,
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
      });

      let json: Record<string, unknown> | null = null;
      const contentType = (response.headers.get('Content-Type') ?? '').toLowerCase();
      if (contentType.includes('application/json')) {
        try {
          const decoded = (await response.json()) as unknown;
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            json = decoded as Record<string, unknown>;
          }
        } catch {
          json = null;
        }
      }
      return { response, json };
    } catch (err) {
      if (timedOut) {
        throw new AuthServiceError('timeout', 'Authentication request timed out.', { retryable: true });
      }
      throw handleAuthenticationError(err);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async initializeGoogleIdentity(nonce: string, onCredential: (idToken: string) => void): Promise<void> {
    const clientId = this.getGoogleClientId();
    if (!clientId) {
      throw new AuthServiceError('configuration_missing', 'Google OAuth Client ID (VITE_GOOGLE_CLIENT_ID) is not configured.');
    }
    await initializeGoogleIdentityClient({
      clientId,
      nonce,
      onCredential,
      timeoutMs: this.timeoutMs,
    });
  }

  async requestNonce(signal?: AbortSignal): Promise<{ nonce: string; expiresInSeconds: number }> {
    const { response, json } = await this.fetchWithTimeout(
      '/v2/identity/nonce',
      { method: 'GET', headers: { Accept: 'application/json' } },
      signal
    );
    if (!response.ok) {
      throw mapHttpError(response.status, json);
    }
    const nonce = typeof json?.nonce === 'string' ? json.nonce.trim() : '';
    const expiresInSeconds =
      typeof json?.expiresInSeconds === 'number' && Number.isFinite(json.expiresInSeconds)
        ? json.expiresInSeconds
        : 300;
    if (!nonce) {
      throw new AuthServiceError('invalid_response', 'Server returned an invalid OIDC nonce.');
    }
    return { nonce, expiresInSeconds };
  }

  /**
   * Sends the short-lived Google ID token (in memory only) + server-issued nonce
   * to the Worker backend. Backend validates RS256 signature, issuer, audience,
   * expiration, nonce, and email_verified, then sets the HttpOnly session cookie.
   */
  async exchangeGoogleIdToken(
    input: { idToken: string; nonce: string },
    signal?: AbortSignal
  ): Promise<AuthSessionSnapshot> {
    const idToken = input.idToken.trim();
    const nonce = input.nonce.trim();
    if (!idToken || !nonce) {
      throw new AuthServiceError('invalid_response', 'Both Google ID token and nonce are required.');
    }
    const { response, json } = await this.fetchWithTimeout(
      '/v2/identity/google',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ idToken, nonce }),
      },
      signal
    );
    if (!response.ok) {
      throw mapHttpError(response.status, json);
    }
    const snapshot = parseSessionSnapshot(json);
    if (!snapshot) {
      throw new AuthServiceError('invalid_response', 'Server returned an invalid authentication session payload.');
    }
    return snapshot;
  }

  async getCurrentSession(signal?: AbortSignal): Promise<AuthSessionSnapshot | null> {
    const { response, json } = await this.fetchWithTimeout(
      '/v2/identity/session',
      { method: 'GET', headers: { Accept: 'application/json' } },
      signal
    );
    if (response.status === 401) {
      return null;
    }
    if (!response.ok) {
      throw mapHttpError(response.status, json);
    }
    const snapshot = parseSessionSnapshot(json);
    if (!snapshot) {
      throw new AuthServiceError('invalid_response', 'Server returned an invalid session status payload.');
    }
    return snapshot;
  }

  /**
   * Explicit user-initiated session rotation. Never called automatically on render/navigation.
   */
  async rotateSession(signal?: AbortSignal): Promise<{ rotated: true; userId: string; expiresAt: number }> {
    const { response, json } = await this.fetchWithTimeout(
      '/v2/identity/session/rotate',
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
      },
      signal
    );
    if (!response.ok) {
      throw mapHttpError(response.status, json);
    }
    if (
      json?.rotated !== true ||
      typeof json?.userId !== 'string' ||
      !json.userId.trim() ||
      typeof json?.expiresAt !== 'number' ||
      !Number.isFinite(json.expiresAt)
    ) {
      throw new AuthServiceError('invalid_response', 'Server returned an invalid session rotation payload.');
    }
    broadcastAuthEvent({ type: 'session_rotated', at: Date.now() });
    return { rotated: true, userId: json.userId.trim(), expiresAt: json.expiresAt };
  }

  /**
   * Revokes server-side session & clears HttpOnly cookie while preserving all local
   * IndexedDB novels, BYOK session keys, and unrelated service grants.
   */
  async logout(signal?: AbortSignal): Promise<{ serverRevoked: boolean }> {
    let serverRevoked = false;
    try {
      if (this.getApiOrigin()) {
        const { response } = await this.fetchWithTimeout(
          '/v2/identity/logout',
          { method: 'POST', headers: { Accept: 'application/json' } },
          signal
        );
        serverRevoked = response.ok;
      }
    } finally {
      disableGoogleAutoSelect();
      // Only resets Layer 1 user auth to Local Guest; never touches IndexedDB or BYOK keys.
      this.identityManager.logout();
      broadcastAuthEvent({ type: 'logged_out', at: Date.now() });
    }
    return { serverRevoked };
  }

  /**
   * Completes backend exchange + session verification after receiving a GIS button credential.
   */
  async completeGoogleCredentialExchange(params: {
    idToken: string;
    nonce: string;
    signal?: AbortSignal;
  }): Promise<AuthSessionSnapshot> {
    if (this.inFlightAuth) {
      throw new AuthServiceError('already_in_progress', 'A sign-in attempt is already in progress.');
    }

    const work = (async () => {
      await this.exchangeGoogleIdToken(
        { idToken: params.idToken, nonce: params.nonce },
        params.signal
      );
      const verifiedSession = await this.getCurrentSession(params.signal);
      if (!verifiedSession) {
        throw new AuthServiceError(
          'authentication_required',
          'Browser did not return the verified session cookie. Check HTTPS and same-site cookie settings.'
        );
      }
      const ttlMs = Math.max(1000, verifiedSession.expiresAt - Date.now());
      this.identityManager.setAuthenticatedUser(snapshotToClientIdentity(verifiedSession), null, ttlMs);
      broadcastAuthEvent({ type: 'signed_in', at: Date.now() });
      return verifiedSession;
    })();

    this.inFlightAuth = work;
    try {
      return await work;
    } finally {
      this.inFlightAuth = null;
    }
  }

  /**
   * Full nonce-based Google Sign-In flow:
   *   1. GET /v2/identity/nonce (single-use cryptographic nonce)
   *   2. Obtain Google ID token via official GIS prompt (or test injector)
   *   3. POST /v2/identity/google (backend RS256 verification + HttpOnly cookie)
   *   4. GET /v2/identity/session (verify browser session cookie established)
   *   5. Update Layer 1 IdentityManager (never stores any raw token in JS/storage)
   */
  async authenticateWithGoogle(options?: { signal?: AbortSignal }): Promise<AuthSessionSnapshot> {
    if (this.inFlightAuth) {
      throw new AuthServiceError('already_in_progress', 'A sign-in attempt is already in progress.');
    }
    const clientId = this.getGoogleClientId();
    if (!clientId) {
      throw new AuthServiceError('configuration_missing', 'VITE_GOOGLE_CLIENT_ID is not configured.');
    }
    this.requireApiOrigin();

    const work = (async () => {
      const { nonce } = await this.requestNonce(options?.signal);
      const acquire = this.acquireIdTokenOverride
        ? this.acquireIdTokenOverride
        : ({ clientId: cid, nonce: n, signal }: { clientId: string; nonce: string; signal?: AbortSignal }) =>
            promptGoogleIdToken({ clientId: cid, nonce: n, signal });

      // ID token lives strictly in this local variable for immediate exchange only.
      const idToken = await acquire({ clientId, nonce, signal: options?.signal });
      await this.exchangeGoogleIdToken({ idToken, nonce }, options?.signal);

      const verifiedSession = await this.getCurrentSession(options?.signal);
      if (!verifiedSession) {
        throw new AuthServiceError(
          'authentication_required',
          'Browser did not return the verified session cookie. Check HTTPS and same-site cookie settings.'
        );
      }
      const ttlMs = Math.max(1000, verifiedSession.expiresAt - Date.now());
      this.identityManager.setAuthenticatedUser(snapshotToClientIdentity(verifiedSession), null, ttlMs);
      broadcastAuthEvent({ type: 'signed_in', at: Date.now() });
      return verifiedSession;
    })();

    this.inFlightAuth = work;
    try {
      return await work;
    } finally {
      this.inFlightAuth = null;
    }
  }
}

export const defaultAuthService = new AuthService();
