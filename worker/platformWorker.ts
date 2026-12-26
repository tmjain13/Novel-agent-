import { verifyGoogleOidcIdToken } from './identity/googleOidc.ts';
import { IdentityError, IdentityStore, InMemoryIdentityStore } from './identity/identityStore.ts';
import { RemoteMcpPlatformServer } from './mcp/remoteMcpPlatform.ts';
import { NovelOAuth21Server, validateRedirectUri } from './oauth/oauthServer.ts';
import { InMemoryOAuthStorage, OAuthStorage, randomOpaqueToken, sha256Hex } from './oauth/oauthStorage.ts';
import { OAuth21Error } from './oauth/oauthTypes.ts';

export const SESSION_COOKIE_NAME = 'novel_session';
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
const OIDC_NONCE_TTL_MS = 5 * 60 * 1000;

/**
 * Request body size limits (bytes):
 * - OAuth & Identity endpoints (16 KB): accommodates redirect URI lists (max 10),
 *   PKCE parameters, CSRF tokens, and RS256 Google ID tokens (~1.5–4 KB) while
 *   blocking oversized payload memory abuse.
 * - MCP JSON-RPC endpoint (256 KB): ample for structured tool calls while preventing
 *   unbounded request buffering on Cloudflare Workers.
 */
export const MAX_OAUTH_BODY_BYTES = 16 * 1024;
export const MAX_MCP_BODY_BYTES = 256 * 1024;

export interface PlatformWorkerEnv {
  ISSUER_ORIGIN?: string;
  ALLOWED_ORIGINS?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  ENABLE_REMOTE_WRITES?: string;
  IDENTITY_STORE?: IdentityStore;
  OAUTH_STORAGE?: OAuthStorage;
  /**
   * Optional server-verified session resolver (e.g., stagingEntry.ts D1 cookie validator
   * or integration test harness). Never trust client-supplied user_id query/body fields.
   */
  RESOLVE_AUTHENTICATED_USER?: (request: Request) => Promise<string | null>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

function getCorsOrigin(request: Request, env: PlatformWorkerEnv): string | null {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  const allowList = (env.ALLOWED_ORIGINS ?? 'https://novaka.pages.dev')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => s && s !== '*');
  const norm = origin.trim().replace(/\/+$/, '');
  return allowList.includes(norm) ? norm : null;
}

function isDisallowedCrossOriginPost(request: Request, requestOrigin: string, corsOrigin: string | null): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  const norm = origin.trim().replace(/\/+$/, '');
  if (norm === requestOrigin.replace(/\/+$/, '')) return false;
  return corsOrigin === null;
}

function getClientRateKey(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP') ?? request.headers.get('X-Forwarded-For')?.split(',')[0] ?? 'local';
  return ip.trim().slice(0, 64) || 'local';
}

function applyCors(headers: Record<string, string>, corsOrigin: string | null): void {
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-CSRF-Token, X-Request-Id';
  }
}

function jsonResponse(
  status: number,
  body: unknown,
  corsOrigin: string | null,
  extraHeaders?: Record<string, string>
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  applyCors(headers, corsOrigin);
  return new Response(JSON.stringify(body), { status, headers });
}

function methodNotAllowed(allow: string, corsOrigin: string | null): Response {
  return jsonResponse(
    405,
    { error: 'method_not_allowed', error_description: `Method not allowed. Allowed: ${allow}` },
    corsOrigin,
    { Allow: allow }
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function parseCookieValue(request: Request, cookieName: string): string | null {
  const raw = request.headers.get('Cookie');
  if (!raw || raw.length > 4096) return null;
  const parts = raw.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === cookieName) {
      const val = part.slice(idx + 1).trim();
      if (!val || val.length > 256 || !/^[A-Za-z0-9\-_]+$/.test(val)) return null;
      return val;
    }
  }
  return null;
}

function buildSessionCookieHeader(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

function renderUnauthenticatedAuthorizeHtml(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sign In Required — Novel Agent</title>
</head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:2rem auto;padding:1.25rem;line-height:1.5;color:#1f2937;">
  <h1 style="font-size:1.25rem;margin-bottom:0.5rem;">Sign In Required</h1>
  <p>You must sign in with a verified Novel Agent session before authorizing an external AI client.</p>
  <p>Request a nonce from <code>GET /v2/identity/nonce</code> and complete Google OIDC sign-in via <code>POST /v2/identity/google</code> to establish your browser session cookie, then retry authorization.</p>
</body>
</html>`;
  return new Response(html, {
    status: 401,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...SECURITY_HEADERS,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

function renderConsentHtml(params: {
  clientName: string;
  clientOrigin: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  scopes: string[];
  state: string;
  resourceAudience: string;
  nonce?: string;
  hasMutatingScopes: boolean;
  expiresInSeconds: number;
  csrfToken: string;
}): Response {
  const scopeItems = params.scopes
    .map((s) => `<li><code>${escapeHtml(s)}</code></li>`)
    .join('');
  const mutatingWarning = params.hasMutatingScopes
    ? `<p style="color:#8b2020;font-weight:600;">Warning: This client is requesting write or execution scopes.</p>`
    : `<p style="color:#2b593f;">Read-only access requested.</p>`;
  const nonceInput = params.nonce
    ? `<input type="hidden" name="nonce" value="${escapeHtml(params.nonce)}" />`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize ${escapeHtml(params.clientName)} — Novel Agent</title>
</head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:2rem auto;padding:1.25rem;line-height:1.5;color:#1f2937;">
  <h1 style="font-size:1.35rem;margin-bottom:0.5rem;">Authorize AI Client</h1>
  <p><strong>${escapeHtml(params.clientName)}</strong> (${escapeHtml(params.clientOrigin)}) wants to access your Novel Agent account.</p>
  <p>Redirect destination: <code>${escapeHtml(params.redirectUri)}</code></p>
  <p>Resource audience: <code>${escapeHtml(params.resourceAudience)}</code></p>
  <p>Access token lifetime: ${escapeHtml(String(params.expiresInSeconds))} seconds</p>
  ${mutatingWarning}
  <ul>${scopeItems}</ul>
  <form method="POST" action="/v2/oauth/authorize" style="display:flex;gap:0.75rem;margin-top:1.25rem;">
    <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
    <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="resource" value="${escapeHtml(params.resourceAudience)}" />
    ${nonceInput}
    <button type="submit" name="decision" value="approve" style="padding:0.6rem 1.2rem;background:#1f2937;color:#fff;border:0;border-radius:6px;cursor:pointer;">Approve</button>
    <button type="submit" name="decision" value="deny" style="padding:0.6rem 1.2rem;background:#e5e7eb;color:#111827;border:0;border-radius:6px;cursor:pointer;">Deny</button>
  </form>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...SECURITY_HEADERS,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'",
    },
  });
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const cl = request.headers.get('Content-Length');
  if (cl) {
    const parsed = Number(cl);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new OAuth21Error('payload_too_large', `Request body exceeds maximum allowed size (${maxBytes} bytes).`, 413);
    }
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new OAuth21Error('payload_too_large', `Request body exceeds maximum allowed size (${maxBytes} bytes).`, 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function parseJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = (request.headers.get('Content-Type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new OAuth21Error('unsupported_media_type', 'Expected Content-Type: application/json.', 415);
  }
  const raw = await readBoundedText(request, maxBytes);
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new OAuth21Error('invalid_request', 'Request body must be a JSON object.', 400);
    }
    return body as Record<string, unknown>;
  } catch (err) {
    if (err instanceof OAuth21Error) throw err;
    throw new OAuth21Error('invalid_request', 'Malformed JSON request body.', 400);
  }
}

async function parseRequestParams(
  request: Request,
  maxBytes: number
): Promise<{ params: Record<string, unknown>; isForm: boolean }> {
  const contentType = (request.headers.get('Content-Type') ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const raw = await readBoundedText(request, maxBytes);
    const usp = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of usp.entries()) {
      out[k] = v;
    }
    return { params: out, isForm: true };
  }
  if (contentType.includes('application/json')) {
    const params = await parseJsonBody(request, maxBytes);
    return { params, isForm: false };
  }
  throw new OAuth21Error(
    'unsupported_media_type',
    'Expected Content-Type: application/json or application/x-www-form-urlencoded.',
    415
  );
}

export async function resolveBrowserSessionFromCookie(
  request: Request,
  oauthStorage: OAuthStorage,
  now = Date.now()
): Promise<{ sessionId: string; userId: string; provider: string; expiresAt: number } | null> {
  const rawToken = parseCookieValue(request, SESSION_COOKIE_NAME);
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  return oauthStorage.getActiveBrowserSessionByTokenHash(tokenHash, now);
}

async function resolveAuthenticatedUserId(
  request: Request,
  env: PlatformWorkerEnv,
  oauthStorage: OAuthStorage
): Promise<string | null> {
  if (env.RESOLVE_AUTHENTICATED_USER) {
    const resolved = await env.RESOLVE_AUTHENTICATED_USER(request);
    if (resolved && resolved.trim()) return resolved.trim();
  }
  const session = await resolveBrowserSessionFromCookie(request, oauthStorage);
  return session?.userId ?? null;
}

/**
 * Unified Phase 5.4 Cloudflare-native HTTP router for:
 *   - /.well-known/oauth-protected-resource (RFC 9728)
 *   - /.well-known/oauth-authorization-server (RFC 8414)
 *   - GET  /v2/identity/nonce (single-use server-issued OIDC nonce)
 *   - POST /v2/identity/google (RS256 OIDC + replay check + HttpOnly session cookie)
 *   - GET  /v2/identity/session (validate current browser session)
 *   - POST /v2/identity/session/rotate (rotate browser session token)
 *   - POST /v2/identity/logout (server-side session revocation + cookie clear)
 *   - POST /v2/oauth/register (RFC 7591 DCR; rate-limited)
 *   - GET/POST /v2/oauth/authorize (Consent + CSRF + PKCE S256 via browser session cookie)
 *   - POST /v2/oauth/token (Atomic Auth Code + Refresh Rotation; JSON or form-urlencoded)
 *   - POST /v2/oauth/revoke (RFC 7009; JSON or form-urlencoded)
 *   - POST /v2/mcp (Streamable HTTP JSON-RPC; 202 for notifications/initialized)
 *
 * Remote writes remain hard-disabled unless ENABLE_REMOTE_WRITES === 'true'.
 * Kept strictly separate from legacy worker/mcpWorker.ts.
 */
export function createPlatformWorkerHandler(defaults?: {
  identityStore?: IdentityStore;
  oauthStorage?: OAuthStorage;
  fetchJwks?: () => Promise<Array<JsonWebKey & { kid?: string }>>;
}) {
  const sharedIdentity = defaults?.identityStore ?? new InMemoryIdentityStore();
  const sharedOAuth = defaults?.oauthStorage ?? new InMemoryOAuthStorage();

  return async function handleRequest(request: Request, env: PlatformWorkerEnv = {}): Promise<Response> {
    const url = new URL(request.url);
    const corsOrigin = getCorsOrigin(request, env);
    const issuer = (env.ISSUER_ORIGIN ?? url.origin).replace(/\/+$/, '');
    const identityStore = env.IDENTITY_STORE ?? sharedIdentity;
    const oauthStorage = env.OAUTH_STORAGE ?? sharedOAuth;
    const now = Date.now();

    const oauth = new NovelOAuth21Server({
      storage: oauthStorage,
      issuer,
      tokenEncryptionKey: env.TOKEN_ENCRYPTION_KEY,
    });
    const mcp = new RemoteMcpPlatformServer({
      oauth,
      storage: oauthStorage,
      identityStore,
      enableRemoteWrites: env.ENABLE_REMOTE_WRITES === 'true',
    });

    if (request.method === 'OPTIONS') {
      if (!corsOrigin) return jsonResponse(403, { error: 'origin_not_allowed' }, null);
      const headers: Record<string, string> = {};
      applyCors(headers, corsOrigin);
      return new Response(null, { status: 204, headers });
    }

    try {
      // Discovery metadata (RFC 9728 / RFC 8414)
      if (url.pathname === '/.well-known/oauth-protected-resource') {
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS', corsOrigin);
        return jsonResponse(200, oauth.getProtectedResourceMetadata(), corsOrigin);
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS', corsOrigin);
        return jsonResponse(200, oauth.getAuthorizationServerMetadata(), corsOrigin);
      }

      // Browser Identity & Durable Session Lifecycle
      if (url.pathname === '/v2/identity/nonce') {
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS', corsOrigin);
        const ok = await oauthStorage.checkRateLimit(`nonce:${getClientRateKey(request)}`, 30, 60_000, now);
        if (!ok) {
          return jsonResponse(429, { error: 'rate_limit_exceeded', error_description: 'Too many nonce requests.' }, corsOrigin);
        }
        const nonce = randomOpaqueToken('nonce_', 18);
        await oauthStorage.saveOidcNonce(nonce, now + OIDC_NONCE_TTL_MS);
        return jsonResponse(200, { nonce, expiresInSeconds: Math.floor(OIDC_NONCE_TTL_MS / 1000) }, corsOrigin);
      }

      if (url.pathname === '/v2/identity/google') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        if (isDisallowedCrossOriginPost(request, url.origin, corsOrigin)) {
          return jsonResponse(
            403,
            { error: 'origin_not_allowed', error_description: 'Cross-origin sign-in request rejected.' },
            null
          );
        }
        const rlOk = await oauthStorage.checkRateLimit(`login:${getClientRateKey(request)}`, 20, 60_000, now);
        if (!rlOk) {
          return jsonResponse(429, { error: 'rate_limit_exceeded', error_description: 'Too many sign-in attempts.' }, corsOrigin);
        }
        if (!env.GOOGLE_OAUTH_CLIENT_ID) {
          return jsonResponse(
            503,
            { error: 'google_oauth_not_configured', message: 'Google OAuth Client ID is not configured on this Worker.' },
            corsOrigin
          );
        }
        const { params } = await parseRequestParams(request, MAX_OAUTH_BODY_BYTES);
        const idToken = typeof params.idToken === 'string' ? params.idToken.trim() : '';
        const nonce = typeof params.nonce === 'string' ? params.nonce.trim() : '';
        if (!idToken || !nonce) {
          return jsonResponse(
            400,
            { error: 'invalid_request', error_description: 'Both idToken and server-issued nonce are required.' },
            corsOrigin
          );
        }

        const nonceValid = await oauthStorage.consumeOidcNonce(nonce, now);
        if (!nonceValid) {
          return jsonResponse(
            401,
            { error: 'invalid_nonce', error_description: 'Invalid, expired, or already-used OIDC nonce.' },
            corsOrigin
          );
        }

        const verified = await verifyGoogleOidcIdToken({
          idToken,
          expectedClientId: env.GOOGLE_OAUTH_CLIENT_ID,
          expectedNonce: nonce,
          fetchJwks: defaults?.fetchJwks,
        });

        // Prevent ID-token replay even inside its exp window
        const idTokenHash = await sha256Hex(idToken);
        const freshToken = await oauthStorage.markIdTokenUsed(idTokenHash, verified.expiresAt);
        if (!freshToken) {
          return jsonResponse(
            401,
            { error: 'id_token_replay', error_description: 'This Google ID token has already been used.' },
            corsOrigin
          );
        }

        const { user, link, created } = await identityStore.findOrCreateUserFromVerifiedIdentity(verified, now);

        // Rotate any existing browser session cookie on fresh login
        const priorSession = await resolveBrowserSessionFromCookie(request, oauthStorage, now);
        if (priorSession) {
          await oauthStorage.revokeBrowserSessionById(priorSession.sessionId, now);
        }

        const rawSessionToken = randomOpaqueToken('nvs_', 32);
        const sessionTokenHash = await sha256Hex(rawSessionToken);
        const sessionId = randomOpaqueToken('ses_', 12);
        const expiresAt = now + SESSION_TTL_SECONDS * 1000;

        await oauthStorage.createBrowserSession({
          sessionId,
          tokenHash: sessionTokenHash,
          userId: user.userId,
          provider: link.provider,
          createdAt: now,
          expiresAt,
          rotatedFrom: priorSession?.sessionId ?? null,
        });

        return jsonResponse(
          200,
          {
            authenticated: true,
            userId: user.userId,
            displayName: user.displayName,
            emailVerified: user.emailVerified,
            provider: link.provider,
            created,
            expiresAt,
          },
          corsOrigin,
          { 'Set-Cookie': buildSessionCookieHeader(rawSessionToken, SESSION_TTL_SECONDS) }
        );
      }

      if (url.pathname === '/v2/identity/session') {
        if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS', corsOrigin);
        const session = await resolveBrowserSessionFromCookie(request, oauthStorage, now);
        if (!session) {
          return jsonResponse(401, { authenticated: false, error: 'authentication_required' }, corsOrigin);
        }
        const user = await identityStore.getUserById(session.userId);
        if (!user || user.status !== 'active' || user.revokedAt !== null) {
          return jsonResponse(401, { authenticated: false, error: 'account_revoked' }, corsOrigin);
        }
        return jsonResponse(
          200,
          {
            authenticated: true,
            userId: user.userId,
            displayName: user.displayName,
            provider: session.provider,
            expiresAt: session.expiresAt,
          },
          corsOrigin
        );
      }

      if (url.pathname === '/v2/identity/session/rotate') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        if (isDisallowedCrossOriginPost(request, url.origin, corsOrigin)) {
          return jsonResponse(
            403,
            { error: 'origin_not_allowed', error_description: 'Cross-origin session rotation rejected.' },
            null
          );
        }
        const current = await resolveBrowserSessionFromCookie(request, oauthStorage, now);
        if (!current) {
          return jsonResponse(401, { error: 'authentication_required' }, corsOrigin);
        }
        await oauthStorage.revokeBrowserSessionById(current.sessionId, now);
        const nextRaw = randomOpaqueToken('nvs_', 32);
        const nextHash = await sha256Hex(nextRaw);
        const nextId = randomOpaqueToken('ses_', 12);
        const expiresAt = now + SESSION_TTL_SECONDS * 1000;
        await oauthStorage.createBrowserSession({
          sessionId: nextId,
          tokenHash: nextHash,
          userId: current.userId,
          provider: current.provider,
          createdAt: now,
          expiresAt,
          rotatedFrom: current.sessionId,
        });
        return jsonResponse(
          200,
          { rotated: true, userId: current.userId, expiresAt },
          corsOrigin,
          { 'Set-Cookie': buildSessionCookieHeader(nextRaw, SESSION_TTL_SECONDS) }
        );
      }

      if (url.pathname === '/v2/identity/logout') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        if (isDisallowedCrossOriginPost(request, url.origin, corsOrigin)) {
          return jsonResponse(
            403,
            { error: 'origin_not_allowed', error_description: 'Cross-origin logout request rejected.' },
            null
          );
        }
        const rawCookie = parseCookieValue(request, SESSION_COOKIE_NAME);
        if (rawCookie) {
          const hash = await sha256Hex(rawCookie);
          await oauthStorage.revokeBrowserSessionByTokenHash(hash, now);
        }
        return jsonResponse(
          200,
          { loggedOut: true },
          corsOrigin,
          { 'Set-Cookie': buildSessionCookieHeader('', 0) }
        );
      }

      // Dynamic Client Registration (RFC 7591) — rate-limited & bounded
      if (url.pathname === '/v2/oauth/register') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        const rlOk = await oauthStorage.checkRateLimit(`dcr:${getClientRateKey(request)}`, 10, 60_000, now);
        if (!rlOk) {
          return jsonResponse(
            429,
            { error: 'rate_limit_exceeded', error_description: 'Client registration rate limit exceeded.' },
            corsOrigin
          );
        }
        const body = await parseJsonBody(request, MAX_OAUTH_BODY_BYTES);
        const client = await oauth.registerClient(body);
        return jsonResponse(
          201,
          {
            client_id: client.clientId,
            client_name: client.clientName,
            client_uri: client.clientUri,
            redirect_uris: client.redirectUris,
            grant_types: client.grantTypes,
            scope: client.scopes.join(' '),
            token_endpoint_auth_method: client.tokenEndpointAuthMethod,
          },
          corsOrigin
        );
      }

      // OAuth Authorization Consent (GET / POST)
      if (url.pathname === '/v2/oauth/authorize') {
        if (request.method !== 'GET' && request.method !== 'POST') {
          return methodNotAllowed('GET, POST, OPTIONS', corsOrigin);
        }

        if (request.method === 'GET') {
          const userId = await resolveAuthenticatedUserId(request, env, oauthStorage);
          if (!userId) {
            const accept = (request.headers.get('Accept') ?? '').toLowerCase();
            const wantsJson =
              url.searchParams.get('format') === 'json' ||
              (accept.includes('application/json') && !accept.includes('text/html'));
            if (wantsJson) {
              return jsonResponse(
                401,
                {
                  error: 'authentication_required',
                  error_description: 'Sign in with a verified browser session before authorizing an external AI client.',
                },
                corsOrigin
              );
            }
            return renderUnauthenticatedAuthorizeHtml();
          }

          const clientId = url.searchParams.get('client_id') ?? '';
          const redirectUri = url.searchParams.get('redirect_uri') ?? '';
          const responseType = url.searchParams.get('response_type') ?? '';
          const codeChallenge = url.searchParams.get('code_challenge') ?? '';
          const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';
          const scope = url.searchParams.get('scope') ?? '';
          const state = url.searchParams.get('state') ?? '';
          const resource = url.searchParams.get('resource') ?? undefined;
          const nonce = url.searchParams.get('nonce') ?? undefined;

          const consent = await oauth.prepareConsentScreen({
            clientId,
            redirectUri,
            responseType,
            codeChallenge,
            codeChallengeMethod,
            scope,
            state,
            resource,
            nonce,
            userId,
          });

          const accept = (request.headers.get('Accept') ?? '').toLowerCase();
          const wantsJson =
            url.searchParams.get('format') === 'json' ||
            (accept.includes('application/json') && !accept.includes('text/html'));
          if (wantsJson) {
            return jsonResponse(200, consent, corsOrigin);
          }
          return renderConsentHtml({
            clientName: consent.clientName,
            clientOrigin: consent.clientOrigin,
            clientId: consent.clientId,
            redirectUri: consent.redirectUri,
            codeChallenge,
            codeChallengeMethod,
            scope: consent.scopes.join(' '),
            scopes: consent.scopes,
            state,
            resourceAudience: consent.resourceAudience,
            nonce,
            hasMutatingScopes: consent.hasMutatingScopes,
            expiresInSeconds: consent.expiresInSeconds,
            csrfToken: consent.csrfToken,
          });
        }

        // POST /v2/oauth/authorize
        const userId = await resolveAuthenticatedUserId(request, env, oauthStorage);
        if (!userId) {
          return jsonResponse(
            401,
            {
              error: 'authentication_required',
              error_description: 'Verified browser session is required to submit authorization consent.',
            },
            corsOrigin
          );
        }
        const { params, isForm } = await parseRequestParams(request, MAX_OAUTH_BODY_BYTES);
        const csrfToken = String(params.csrfToken ?? params.csrf_token ?? request.headers.get('X-CSRF-Token') ?? '');
        const userConfirmed =
          params.userConfirmed === true ||
          params.userConfirmed === 'true' ||
          params.decision === 'approve';
        const clientId = String(params.clientId ?? params.client_id ?? '');
        const redirectUri = String(params.redirectUri ?? params.redirect_uri ?? '');
        const codeChallenge = String(params.codeChallenge ?? params.code_challenge ?? '');
        const codeChallengeMethod = String(params.codeChallengeMethod ?? params.code_challenge_method ?? '');
        const scope = String(params.scope ?? '');
        const state = String(params.state ?? '');
        const resource = params.resource ? String(params.resource) : undefined;
        const nonce = params.nonce ? String(params.nonce) : undefined;

        try {
          const result = await oauth.approveAuthorization({
            userId,
            userConfirmed,
            csrfToken,
            clientId,
            redirectUri,
            codeChallenge,
            codeChallengeMethod,
            scope,
            state,
            resource,
            nonce,
          });
          if (isForm) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: result.redirectUrl,
                ...SECURITY_HEADERS,
              },
            });
          }
          return jsonResponse(200, result, corsOrigin);
        } catch (err) {
          if (isForm && err instanceof OAuth21Error && err.errorCode === 'access_denied' && redirectUri) {
            const client = await oauthStorage.getClient(clientId);
            const validated = validateRedirectUri(redirectUri);
            if (client && client.redirectUris.includes(validated)) {
              const denyUrl = new URL(validated);
              denyUrl.searchParams.set('error', 'access_denied');
              if (state) denyUrl.searchParams.set('state', state);
              return new Response(null, {
                status: 302,
                headers: {
                  Location: denyUrl.toString(),
                  ...SECURITY_HEADERS,
                },
              });
            }
          }
          throw err;
        }
      }

      if (url.pathname === '/v2/oauth/token') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        const { params } = await parseRequestParams(request, MAX_OAUTH_BODY_BYTES);
        const tokens = await oauth.exchangeToken({
          grant_type: String(params.grant_type ?? ''),
          code: params.code ? String(params.code) : undefined,
          redirect_uri: params.redirect_uri ? String(params.redirect_uri) : undefined,
          client_id: params.client_id ? String(params.client_id) : undefined,
          code_verifier: params.code_verifier ? String(params.code_verifier) : undefined,
          refresh_token: params.refresh_token ? String(params.refresh_token) : undefined,
          resource: params.resource ? String(params.resource) : undefined,
        });
        return jsonResponse(200, tokens, corsOrigin);
      }

      if (url.pathname === '/v2/oauth/revoke') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        const { params } = await parseRequestParams(request, MAX_OAUTH_BODY_BYTES);
        const res = await oauth.revokeToken(String(params.token ?? ''));
        return jsonResponse(200, res, corsOrigin);
      }

      if (url.pathname === '/v2/mcp') {
        if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS', corsOrigin);
        const contentType = (request.headers.get('Content-Type') ?? '').toLowerCase();
        if (!contentType.includes('application/json')) {
          return jsonResponse(
            415,
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Expected Content-Type: application/json.' } },
            corsOrigin
          );
        }
        const rawBody = await readBoundedText(request, MAX_MCP_BODY_BYTES);
        let parsedBody: Record<string, unknown>;
        try {
          const decoded = JSON.parse(rawBody) as unknown;
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            return jsonResponse(
              400,
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request object.' } },
              corsOrigin
            );
          }
          parsedBody = decoded as Record<string, unknown>;
        } catch {
          return jsonResponse(
            400,
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: malformed JSON payload.' } },
            corsOrigin
          );
        }

        const authHeader = request.headers.get('Authorization') ?? '';
        const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
        const res = await mcp.handleJsonRpc({
          bearerToken: token,
          request: parsedBody as never,
          requestId: request.headers.get('X-Request-Id') ?? undefined,
        });
        const extraHeaders: Record<string, string> = {
          'X-Request-Id': res.requestId,
          ...(res.httpStatus === 401
            ? { 'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` }
            : {}),
        };
        if (res.httpStatus === 202 || res.body === null) {
          const headers: Record<string, string> = { ...SECURITY_HEADERS, ...extraHeaders };
          applyCors(headers, corsOrigin);
          return new Response(null, { status: 202, headers });
        }
        return jsonResponse(res.httpStatus, res.body, corsOrigin, extraHeaders);
      }

      return jsonResponse(404, { error: 'not_found', message: 'Unknown Phase 5.4 endpoint.' }, corsOrigin);
    } catch (err) {
      if (err instanceof OAuth21Error) {
        return jsonResponse(err.httpStatus, { error: err.errorCode, error_description: err.message }, corsOrigin);
      }
      if (err instanceof IdentityError) {
        return jsonResponse(err.httpStatus, { error: err.code, message: err.message }, corsOrigin);
      }
      return jsonResponse(500, { error: 'server_error', message: 'Unexpected internal error.' }, corsOrigin);
    }
  };
}
