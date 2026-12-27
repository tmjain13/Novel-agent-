import { IdentityError } from './identityStore.ts';
import { VerifiedExternalIdentity } from './identityTypes.ts';

const GOOGLE_OIDC_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
export const GOOGLE_OIDC_JWK_URL = 'https://www.googleapis.com/oauth2/v3/certs';

const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000;
const MIN_JWKS_TTL_MS = 30 * 1000;
const MAX_JWKS_TTL_MS = 60 * 60 * 1000;
const MAX_JWKS_KEYS = 20;
const MAX_UNKNOWN_KID_ENTRIES = 64;
const UNKNOWN_KID_RETRY_COOLDOWN_MS = 10 * 1000;

export type GoogleJwk = JsonWebKey & { kid?: string; use?: string; alg?: string };

export interface GoogleJwksFetchResult {
  keys: GoogleJwk[];
  cacheControl?: string | null;
}

function parseMaxAgeMs(cacheControl?: string | null): number {
  if (!cacheControl || typeof cacheControl !== 'string') {
    return DEFAULT_JWKS_TTL_MS;
  }
  const match = /(?:^|,)\s*max-age\s*=\s*(\d+)\s*(?:,|$)/i.exec(cacheControl);
  if (!match) {
    return DEFAULT_JWKS_TTL_MS;
  }
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return DEFAULT_JWKS_TTL_MS;
  }
  const ms = seconds * 1000;
  return Math.min(MAX_JWKS_TTL_MS, Math.max(MIN_JWKS_TTL_MS, ms));
}

function isValidGoogleRsaJwk(candidate: unknown): candidate is GoogleJwk {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return false;
  }
  const k = candidate as Record<string, unknown>;
  if (k.kty !== 'RSA') return false;
  if (typeof k.kid !== 'string' || k.kid.length === 0 || k.kid.length > 128) return false;
  if (typeof k.n !== 'string' || k.n.length < 128 || k.n.length > 2048) return false;
  if (typeof k.e !== 'string' || k.e.length === 0 || k.e.length > 32) return false;
  if (k.use !== undefined && k.use !== 'sig') return false;
  if (k.alg !== undefined && k.alg !== 'RS256') return false;
  return true;
}

function validateJwksPayload(rawKeys: unknown): GoogleJwk[] {
  if (!Array.isArray(rawKeys)) {
    throw new IdentityError('JWKS_INVALID_RESPONSE', 'Google JWKS response must contain a keys array.', 503);
  }
  const valid: GoogleJwk[] = [];
  for (const item of rawKeys.slice(0, MAX_JWKS_KEYS)) {
    if (isValidGoogleRsaJwk(item)) {
      valid.push({
        kty: 'RSA',
        kid: item.kid,
        n: item.n,
        e: item.e,
        ...(item.use ? { use: item.use } : {}),
        ...(item.alg ? { alg: item.alg } : {}),
      });
    }
  }
  if (valid.length === 0) {
    throw new IdentityError('JWKS_EMPTY', 'Google JWKS response contained no valid RS256 signing keys.', 503);
  }
  return valid;
}

/**
 * Bounded, single-flight Google OIDC JWKS cache.
 * - Always fetches strictly from the fixed trusted Google certs endpoint unless a test/caller
 *   explicitly injects a fetcher callback.
 * - Honors `Cache-Control: max-age` capped to [30s, 3600s] (default 300s).
 * - Deduplicates concurrent refreshes (single-flight).
 * - Supports one forced refresh on unknown `kid` with bounded cooldown per unknown `kid`
 *   to handle legitimate key rotation without allowing unknown-`kid` DoS refresh storms.
 * - Never logs raw JWKS payloads or ID tokens.
 */
export class GoogleJwksCache {
  private keys: GoogleJwk[] = [];
  private expiresAt = 0;
  private inFlight: Promise<GoogleJwk[]> | null = null;
  private readonly unknownKidAttempts = new Map<string, number>();

  async getKeys(options: {
    nowMs: number;
    forceRefresh?: boolean;
    fetcher?: () => Promise<GoogleJwksFetchResult | GoogleJwk[]>;
  }): Promise<GoogleJwk[]> {
    const { nowMs, forceRefresh = false, fetcher } = options;

    if (!forceRefresh && this.keys.length > 0 && nowMs < this.expiresAt) {
      return this.keys;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const load = (async (): Promise<GoogleJwk[]> => {
      let result: GoogleJwksFetchResult;
      if (fetcher) {
        const raw = await fetcher();
        result = Array.isArray(raw) ? { keys: raw, cacheControl: null } : raw;
      } else {
        let res: Response;
        try {
          // Fixed trusted Google JWKS endpoint — never derived from token header or request input.
          res = await fetch(GOOGLE_OIDC_JWK_URL, {
            method: 'GET',
            headers: { Accept: 'application/json' },
          });
        } catch {
          throw new IdentityError('JWKS_FETCH_FAILED', 'Unable to reach Google signing-key service.', 503);
        }
        if (!res.ok) {
          throw new IdentityError('JWKS_FETCH_FAILED', `Google signing-key service returned HTTP ${res.status}.`, 503);
        }
        let parsed: unknown;
        try {
          parsed = await res.json();
        } catch {
          throw new IdentityError('JWKS_INVALID_RESPONSE', 'Google signing-key response was not valid JSON.', 503);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new IdentityError('JWKS_INVALID_RESPONSE', 'Malformed Google signing-key payload.', 503);
        }
        result = {
          keys: (parsed as { keys?: unknown }).keys as GoogleJwk[],
          cacheControl: res.headers.get('Cache-Control'),
        };
      }

      const validatedKeys = validateJwksPayload(result.keys);
      const ttlMs = parseMaxAgeMs(result.cacheControl);
      this.keys = validatedKeys;
      this.expiresAt = nowMs + ttlMs;
      return validatedKeys;
    })();

    this.inFlight = load;
    try {
      return await load;
    } finally {
      this.inFlight = null;
    }
  }

  canRefreshForUnknownKid(kid: string, nowMs: number): boolean {
    const safeKid = kid.slice(0, 128);
    const prev = this.unknownKidAttempts.get(safeKid);
    if (prev !== undefined && nowMs - prev < UNKNOWN_KID_RETRY_COOLDOWN_MS) {
      return false;
    }
    if (this.unknownKidAttempts.size >= MAX_UNKNOWN_KID_ENTRIES) {
      for (const [k, ts] of this.unknownKidAttempts.entries()) {
        if (nowMs - ts >= UNKNOWN_KID_RETRY_COOLDOWN_MS) {
          this.unknownKidAttempts.delete(k);
        }
      }
      if (this.unknownKidAttempts.size >= MAX_UNKNOWN_KID_ENTRIES) {
        const oldest = this.unknownKidAttempts.keys().next().value;
        if (oldest !== undefined) this.unknownKidAttempts.delete(oldest);
      }
    }
    this.unknownKidAttempts.set(safeKid, nowMs);
    return true;
  }

  clearUnknownKidRecord(kid: string): void {
    this.unknownKidAttempts.delete(kid.slice(0, 128));
  }

  reset(): void {
    this.keys = [];
    this.expiresAt = 0;
    this.inFlight = null;
    this.unknownKidAttempts.clear();
  }
}

const defaultJwksCache = new GoogleJwksCache();

export function resetGoogleJwksCacheForTests(): void {
  defaultJwksCache.reset();
}

function base64UrlToUint8(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJsonSegment(seg: string): Record<string, unknown> {
  const bytes = base64UrlToUint8(seg);
  const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('JWT segment must be a JSON object');
  }
  return decoded as Record<string, unknown>;
}

/**
 * Verifies a Google OIDC ID token using Web Crypto RS256 JWKS verification.
 * Validates: issuer, audience, subject, signature, expiration, nonce, and email_verified.
 * Supports bounded JWKS caching and a single forced key-rotation refresh on unknown `kid`.
 * Never requests Google Drive scopes during basic sign-in.
 */
export async function verifyGoogleOidcIdToken(input: {
  idToken: string;
  expectedClientId: string;
  expectedNonce?: string;
  nowSeconds?: number;
  fetchJwks?: () => Promise<GoogleJwk[] | GoogleJwksFetchResult>;
  jwksCache?: GoogleJwksCache;
}): Promise<VerifiedExternalIdentity> {
  if (!input.idToken || typeof input.idToken !== 'string') {
    throw new IdentityError('INVALID_ID_TOKEN', 'Missing Google ID token.', 401);
  }
  if (!input.expectedClientId || !input.expectedClientId.trim()) {
    throw new IdentityError('GOOGLE_OAUTH_NOT_CONFIGURED', 'Google OAuth Client ID is not configured.', 503);
  }
  const parts = input.idToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new IdentityError('INVALID_ID_TOKEN', 'Malformed JWT structure.', 401);
  }

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJsonSegment(parts[0]);
    payload = decodeJsonSegment(parts[1]);
  } catch {
    throw new IdentityError('INVALID_ID_TOKEN', 'Invalid JWT encoding.', 401);
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 128) {
    throw new IdentityError('INVALID_ID_TOKEN_ALG', 'Only RS256 tokens with a valid key ID are accepted.', 401);
  }

  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const cache = input.jwksCache ?? defaultJwksCache;

  let jwk: GoogleJwk | undefined;
  // If caller injected a custom fetchJwks without an explicit jwksCache, use a per-call cache
  // when caller didn't opt into the shared cache — preserves test isolation across existing suites
  // while still exercising full JWKS validation & caching when a shared jwksCache or default fetch is used.
  const effectiveCache = input.fetchJwks && !input.jwksCache ? new GoogleJwksCache() : cache;

  let keys = await effectiveCache.getKeys({ nowMs, fetcher: input.fetchJwks });
  jwk = keys.find((k) => k.kid === header.kid);

  if (!jwk && effectiveCache.canRefreshForUnknownKid(header.kid, nowMs)) {
    // At most ONE forced refresh on unknown `kid` to support seamless Google key rotation.
    keys = await effectiveCache.getKeys({ nowMs, forceRefresh: true, fetcher: input.fetchJwks });
    jwk = keys.find((k) => k.kid === header.kid);
    if (jwk) {
      effectiveCache.clearUnknownKidRecord(header.kid);
    }
  }

  if (!jwk) {
    throw new IdentityError('UNKNOWN_SIGNING_KEY', 'Google signing key not found for token kid.', 401);
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
  } catch {
    throw new IdentityError('INVALID_SIGNING_KEY', 'Google signing key could not be imported.', 401);
  }

  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = base64UrlToUint8(parts[2]);
  } catch {
    throw new IdentityError('INVALID_ID_TOKEN', 'Malformed JWT signature encoding.', 401);
  }

  const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const validSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedBytes);
  if (!validSig) {
    throw new IdentityError('INVALID_SIGNATURE', 'Google ID token signature verification failed.', 401);
  }

  const iss = String(payload.iss ?? '');
  if (!GOOGLE_OIDC_ISSUERS.has(iss)) {
    throw new IdentityError('INVALID_ISSUER', `Untrusted token issuer "${iss}".`, 401);
  }
  const aud = payload.aud;
  const audMatches =
    aud === input.expectedClientId || (Array.isArray(aud) && aud.includes(input.expectedClientId));
  if (!audMatches) {
    throw new IdentityError('INVALID_AUDIENCE', 'Google ID token audience does not match configured client ID.', 401);
  }
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub) {
    throw new IdentityError('MISSING_SUBJECT', 'Google ID token is missing immutable subject claim (sub).', 401);
  }

  const exp = Number(payload.exp);
  const iat = Number(payload.iat ?? nowSec);
  if (!Number.isFinite(exp) || exp <= nowSec) {
    throw new IdentityError('TOKEN_EXPIRED', 'Google ID token has expired.', 401);
  }
  if (Number.isFinite(iat) && iat > nowSec + 60) {
    throw new IdentityError('TOKEN_NOT_YET_VALID', 'Google ID token issued-at claim is in the future.', 401);
  }

  if (input.expectedNonce !== undefined) {
    if (typeof payload.nonce !== 'string' || payload.nonce !== input.expectedNonce) {
      throw new IdentityError('NONCE_MISMATCH', 'Google ID token nonce validation failed.', 401);
    }
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const emailVerified = payload.email_verified === true;
  if (email && !emailVerified) {
    throw new IdentityError('UNVERIFIED_EMAIL', 'Google account email must be verified.', 403);
  }

  return {
    provider: 'google',
    providerSubject: sub,
    issuer: iss,
    audience: input.expectedClientId,
    email: emailVerified ? email : null,
    emailVerified,
    displayName: typeof payload.name === 'string' ? payload.name.trim().slice(0, 120) : null,
    nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
    issuedAt: iat * 1000,
    expiresAt: exp * 1000,
  };
}
