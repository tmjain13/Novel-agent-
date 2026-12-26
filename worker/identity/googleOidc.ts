import { IdentityError } from './identityStore.ts';
import { VerifiedExternalIdentity } from './identityTypes.ts';

const GOOGLE_OIDC_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const GOOGLE_OIDC_JWK_URL = 'https://www.googleapis.com/oauth2/v3/certs';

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
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

/**
 * Verifies a Google OIDC ID token using Web Crypto RS256 JWKS verification.
 * Validates: issuer, audience, subject, signature, expiration, nonce, and email_verified.
 * Never requests Google Drive scopes during basic sign-in.
 */
export async function verifyGoogleOidcIdToken(input: {
  idToken: string;
  expectedClientId: string;
  expectedNonce?: string;
  nowSeconds?: number;
  fetchJwks?: () => Promise<Array<JsonWebKey & { kid?: string }>>;
}): Promise<VerifiedExternalIdentity> {
  if (!input.idToken || typeof input.idToken !== 'string') {
    throw new IdentityError('INVALID_ID_TOKEN', 'Missing Google ID token.', 401);
  }
  if (!input.expectedClientId || !input.expectedClientId.trim()) {
    throw new IdentityError('GOOGLE_OAUTH_NOT_CONFIGURED', 'Google OAuth Client ID is not configured.', 503);
  }
  const parts = input.idToken.split('.');
  if (parts.length !== 3) {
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

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new IdentityError('INVALID_ID_TOKEN_ALG', 'Only RS256 tokens with a valid key ID are accepted.', 401);
  }

  const keys = input.fetchJwks
    ? await input.fetchJwks()
    : (((await (await fetch(GOOGLE_OIDC_JWK_URL)).json()) as { keys?: Array<JsonWebKey & { kid?: string }> }).keys ?? []);

  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw new IdentityError('UNKNOWN_SIGNING_KEY', 'Google signing key not found for token kid.', 401);
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sigBytes = base64UrlToUint8(parts[2]);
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

  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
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
