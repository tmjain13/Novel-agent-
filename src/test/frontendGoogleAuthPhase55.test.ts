import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { createPlatformWorkerHandler } from '../../worker/platformWorker.ts';
import {
  AuthService,
  AuthServiceError,
  handleAuthenticationError,
  isCrossSiteOriginPair,
  normalizeAuthApiOrigin,
} from '../services/identity/authService.ts';
import {
  GIS_SCRIPT_ELEMENT_ID,
  GIS_SCRIPT_URL,
  initializeGoogleIdentityClient,
  loadGoogleIdentityScript,
  promptGoogleIdToken,
  resetGoogleIdentityClientForTests,
} from '../services/identity/googleIdentityClient.ts';
import { AUTH_MESSAGES, getSavedAuthLocale, saveAuthLocale } from '../services/identity/i18n.ts';
import { IdentityManager } from '../services/identity/identityManager.ts';
import { GoogleIdentityProvider, GuestIdentityProvider } from '../services/identity/identityProvider.ts';
import { UserSessionStore } from '../services/identity/userSession.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const FRONTEND_ORIGIN = 'https://novaka.pages.dev';
const AUTH_ORIGIN = 'https://novel-agent-mcp-staging.example.workers.dev';
const GOOGLE_CLIENT_ID = 'phase55-test-client.apps.googleusercontent.com';
const VALID_ENC_KEY = btoa('0123456789abcdef0123456789abcdef');

function toBase64Url(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createTestOidcKey() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'phase55_kid_1' };
  const signJwt = async (payload: Record<string, unknown>) => {
    const h = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'phase55_kid_1' }));
    const p = toBase64Url(JSON.stringify(payload));
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`))
    );
    return `${h}.${p}.${toBase64Url(sig)}`;
  };
  return { fetchJwks: async () => [pubJwk], signJwt };
}

/**
 * Simulated browser cookie jar honoring HttpOnly isolation (never exposed to JS storage),
 * Secure flag, Max-Age clearing, and credentials: 'include' sending semantics.
 */
function createCookieJarFetch(
  workerHandler: (req: Request, env: Record<string, unknown>) => Promise<Response>,
  env: Record<string, unknown>,
  frontendOrigin: string
) {
  let cookiePair: string | null = null;
  let lastSetCookieHeader: string | null = null;
  const capturedCalls: Array<{ url: string; method: string; credentials?: RequestCredentials; origin?: string }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    headers.set('Origin', frontendOrigin);
    if (init?.credentials === 'include' && cookiePair) {
      headers.set('Cookie', cookiePair);
    }
    capturedCalls.push({
      url,
      method,
      credentials: init?.credentials,
      origin: headers.get('Origin') ?? undefined,
    });

    const req = new Request(url, {
      method,
      headers,
      body: init?.body,
    });
    const res = await workerHandler(req, env);
    const setCookie = res.headers.get('Set-Cookie');
    if (setCookie) {
      lastSetCookieHeader = setCookie;
      const pair = setCookie.split(';')[0] ?? '';
      if (/Max-Age=0\b/i.test(setCookie) || pair.endsWith('=')) {
        cookiePair = null;
      } else {
        cookiePair = pair;
      }
    }
    return res;
  };

  return {
    fetchImpl,
    getLastSetCookieHeader: () => lastSetCookieHeader,
    hasCookie: () => Boolean(cookiePair),
    capturedCalls,
  };
}

describe('Phase 5.5 — Frontend Google Auth, Session Lifecycle, Security & Localization', () => {
  const localMem = new Map<string, string>();
  const sessionMem = new Map<string, string>();
  const openDbs: LocalSqliteD1[] = [];

  beforeEach(() => {
    localMem.clear();
    sessionMem.clear();
    resetGoogleIdentityClientForTests();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => localMem.get(k) ?? null,
        setItem: (k: string, v: string) => void localMem.set(k, String(v)),
        removeItem: (k: string) => void localMem.delete(k),
        clear: () => localMem.clear(),
      },
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => sessionMem.get(k) ?? null,
        setItem: (k: string, v: string) => void sessionMem.set(k, String(v)),
        removeItem: (k: string) => void sessionMem.delete(k),
        clear: () => sessionMem.clear(),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { window?: unknown }).window;
  });

  it('validates API origins strictly and flags cross-site SameSite=Lax cookie combinations honestly', () => {
    expect(normalizeAuthApiOrigin('https://novel-agent-mcp-staging.example.workers.dev/')).toBe(
      'https://novel-agent-mcp-staging.example.workers.dev'
    );
    expect(normalizeAuthApiOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeAuthApiOrigin('http://localhost:8787/')).toBe('http://localhost:8787');
    // Reject insecure remote HTTP, embedded creds, query strings, fragments
    expect(normalizeAuthApiOrigin('http://evil.example.com')).toBeNull();
    expect(normalizeAuthApiOrigin('https://user:pass@auth.example.com')).toBeNull();
    expect(normalizeAuthApiOrigin('https://auth.example.com?x=1')).toBeNull();
    expect(normalizeAuthApiOrigin('javascript:alert(1)')).toBeNull();

    expect(isCrossSiteOriginPair('https://novaka.pages.dev', 'https://novel-agent-mcp-staging.example.workers.dev')).toBe(true);
    expect(isCrossSiteOriginPair('https://app.novelagent.example', 'https://auth.novelagent.example')).toBe(true);
    expect(
      isCrossSiteOriginPair('https://app.novelagent.example', 'https://auth.novelagent.example', {
        knownSameSiteDomains: ['novelagent.example'],
      })
    ).toBe(false);
    expect(isCrossSiteOriginPair('http://127.0.0.1:3000', 'http://localhost:8787')).toBe(false);
  });

  it('lazy-loads official GIS script once, prevents duplicate initialization, and handles prompt cancel/missing script', async () => {
    const appended: Array<{ id: string; src: string; onload?: () => void; onerror?: () => void; remove: () => void }> = [];
    const byId = new Map<string, (typeof appended)[number]>();
    let initCalls = 0;
    const hooks: {
      promptHandler: ((n: { isDismissedMoment?: () => boolean; getDismissedReason?: () => string }) => void) | null;
      savedCallback: ((r: { credential?: string }) => void) | null;
    } = {
      promptHandler: null,
      savedCallback: null,
    };

    const fakeDoc = {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: () => {
        const el = {
          id: '',
          src: '',
          async: false,
          defer: false,
          referrerPolicy: '',
          onload: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          addEventListener: () => {},
          remove: () => {
            byId.delete(el.id);
          },
        };
        return el;
      },
      head: {
        appendChild: (el: (typeof appended)[number]) => {
          appended.push(el);
          byId.set(el.id, el);
          // Simulate GIS script executing and attaching official global API
          (globalThis as { window?: unknown }).window = {
            google: {
              accounts: {
                id: {
                  initialize: (cfg: { callback: (r: { credential?: string }) => void }) => {
                    initCalls++;
                    hooks.savedCallback = cfg.callback;
                  },
                  renderButton: () => {},
                  prompt: (cb: typeof hooks.promptHandler) => {
                    hooks.promptHandler = cb;
                  },
                  cancel: () => {},
                  disableAutoSelect: () => {},
                },
              },
            },
          };
          el.onload?.();
        },
      },
    };
    (globalThis as { document?: unknown }).document = fakeDoc;

    // Concurrent calls inject strictly ONE script tag pointing to official GIS URL
    await Promise.all([loadGoogleIdentityScript(), loadGoogleIdentityScript()]);
    expect(appended).toHaveLength(1);
    expect(appended[0].id).toBe(GIS_SCRIPT_ELEMENT_ID);
    expect(appended[0].src).toBe(GIS_SCRIPT_URL);

    // Same clientId + nonce does NOT re-initialize redundantly
    await initializeGoogleIdentityClient({
      clientId: GOOGLE_CLIENT_ID,
      nonce: 'nonce_abc',
      onCredential: () => {},
    });
    await initializeGoogleIdentityClient({
      clientId: GOOGLE_CLIENT_ID,
      nonce: 'nonce_abc',
      onCredential: () => {},
    });
    expect(initCalls).toBe(1);

    // New nonce triggers re-initialization cleanly
    const promptPromise = promptGoogleIdToken({
      clientId: GOOGLE_CLIENT_ID,
      nonce: 'nonce_def',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(initCalls).toBe(2);
    // Simulate user dismissing prompt
    hooks.promptHandler?.({
      isDismissedMoment: () => true,
      getDismissedReason: () => 'opt_out_or_no_session',
    });
    await expect(promptPromise).rejects.toMatchObject({ code: 'cancelled' });

    // Simulate credential callback delivery
    const okPromise = promptGoogleIdToken({ clientId: GOOGLE_CLIENT_ID, nonce: 'nonce_ghi' });
    await Promise.resolve();
    await Promise.resolve();
    hooks.savedCallback?.({ credential: 'header.payload.sig' });
    await expect(okPromise).resolves.toBe('header.payload.sig');
  });

  it('reports honest configuration_missing state when VITE_GOOGLE_CLIENT_ID or VITE_AUTH_API_ORIGIN is missing', async () => {
    const missingBoth = new GoogleIdentityProvider('', { apiOrigin: '' });
    expect(missingBoth.getAvailability().available).toBe(false);
    expect(missingBoth.getAvailability().configured).toBe(false);
    await expect(missingBoth.authenticate()).rejects.toThrow(/not configured/i);

    const missingApi = new GoogleIdentityProvider(GOOGLE_CLIENT_ID, { apiOrigin: '' });
    expect(missingApi.getAvailability().available).toBe(false);
    await expect(missingApi.authenticate()).rejects.toThrow(/VITE_AUTH_API_ORIGIN/i);

    const invalidApi = new GoogleIdentityProvider(GOOGLE_CLIENT_ID, { apiOrigin: 'http://insecure.example.com' });
    expect(invalidApi.getAvailability().available).toBe(false);

    // Both configured -> honest available + basic identity scopes ONLY (no Drive scopes)
    const configured = new GoogleIdentityProvider(GOOGLE_CLIENT_ID, { apiOrigin: AUTH_ORIGIN });
    expect(configured.getAvailability().available).toBe(true);
    expect(configured.getAvailability().scopesRequestedOnSignIn).toEqual(['openid', 'profile', 'email']);
  });

  it('runs full frontend-to-backend integration against real local SQLite/D1 (nonce -> RS256 Google OIDC -> HttpOnly cookie -> restore -> rotate -> logout)', async () => {
    const db = createLocalSqliteD1();
    openDbs.push(db);
    const identityStore = new D1IdentityStore(db);
    const oauthStorage = new D1OAuthStorage(db);
    const oidc = await createTestOidcKey();

    const worker = createPlatformWorkerHandler({
      identityStore,
      oauthStorage,
      fetchJwks: oidc.fetchJwks,
    });
    const env = {
      ISSUER_ORIGIN: AUTH_ORIGIN,
      ALLOWED_ORIGINS: FRONTEND_ORIGIN,
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: VALID_ENC_KEY,
      ENABLE_REMOTE_WRITES: 'false',
    };

    const jar = createCookieJarFetch(worker, env, FRONTEND_ORIGIN);
    const sessionStore = new UserSessionStore();
    const mgr = new IdentityManager({
      providers: [new GuestIdentityProvider(), new GoogleIdentityProvider(GOOGLE_CLIENT_ID, { apiOrigin: AUTH_ORIGIN })],
      sessionStore,
    });

    // Save a local marker simulating manuscript/settings data that MUST survive login & logout
    localMem.set('novel_local_draft_marker', 'chapter-1-safe');
    let capturedIdToken = '';

    const authService = new AuthService({
      apiOrigin: AUTH_ORIGIN,
      googleClientId: GOOGLE_CLIENT_ID,
      fetchImpl: jar.fetchImpl,
      identityManager: mgr,
      acquireIdToken: async ({ clientId, nonce }) => {
        const nowSec = Math.floor(Date.now() / 1000);
        capturedIdToken = await oidc.signJwt({
          iss: 'https://accounts.google.com',
          aud: clientId,
          sub: 'google_sub_phase55_01',
          email: 'author@example.com',
          email_verified: true,
          name: 'Phase 5.5 Author',
          nonce,
          iat: nowSec - 5,
          exp: nowSec + 300,
        });
        return capturedIdToken;
      },
    });

    // 1. Before sign-in: session check returns null, user remains Local Guest
    expect(await authService.getCurrentSession()).toBeNull();
    expect(mgr.getCurrentUser().isGuest).toBe(true);
    expect(mgr.getCurrentUser().remotePrivilegesAllowed).toBe(false);

    // 2. Full nonce-based Google Sign-In flow
    const signedIn = await authService.authenticateWithGoogle();
    expect(signedIn.authenticated).toBe(true);
    expect(signedIn.provider).toBe('google');
    expect(signedIn.displayName).toBe('Phase 5.5 Author');
    expect(mgr.getCurrentUser().isGuest).toBe(false);

    // 3. Verify cookie security flags & credentials: 'include' on every request
    const setCookie = jar.getLastSetCookieHeader() ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(jar.capturedCalls.every((c) => c.credentials === 'include')).toBe(true);

    // 4. Verify ZERO ID tokens or session tokens persisted to browser storage or JS RAM store
    const dumpedLocal = Array.from(localMem.values()).join(' ');
    const dumpedSession = Array.from(sessionMem.values()).join(' ');
    expect(dumpedLocal).not.toContain(capturedIdToken);
    expect(dumpedSession).not.toContain(capturedIdToken);
    expect(dumpedLocal).not.toContain('nvs_');
    expect(dumpedSession).not.toContain('nvs_');
    expect(sessionStore.getAccessToken()).toBeNull();

    // 5. Google login did NOT auto-authorize any AI hosts or external services
    expect(mgr.listLayerGrants('ai_host')).toHaveLength(0);
    expect(mgr.listLayerGrants('service')).toHaveLength(0);

    // 6. Session restore after simulated reload (fresh AuthService sharing cookie jar)
    const reloaded = await authService.getCurrentSession();
    expect(reloaded?.userId).toBe(signedIn.userId);

    // 7. Replaying the exact same Google ID token with a fresh nonce fails cleanly (401)
    const { nonce: replayNonce } = await authService.requestNonce();
    await expect(
      authService.exchangeGoogleIdToken({ idToken: capturedIdToken, nonce: replayNonce })
    ).rejects.toMatchObject({ httpStatus: 401 });

    // 8. Explicit session rotation revokes previous cookie and issues a new valid HttpOnly cookie
    const preRotateCookie = jar.getLastSetCookieHeader()!.split(';')[0];
    const rotated = await authService.rotateSession();
    expect(rotated.rotated).toBe(true);
    expect(rotated.userId).toBe(signedIn.userId);
    const postRotateCookie = jar.getLastSetCookieHeader()!.split(';')[0];
    expect(postRotateCookie).not.toBe(preRotateCookie);

    // Previous cookie must fail session check (401)
    const oldCookieRes = await worker(
      new Request(`${AUTH_ORIGIN}/v2/identity/session`, {
        headers: { Cookie: preRotateCookie, Origin: FRONTEND_ORIGIN },
      }),
      env
    );
    expect(oldCookieRes.status).toBe(401);

    // 9. Logout revokes session server-side, clears cookie, restores Guest Mode, preserves local data
    const out = await authService.logout();
    expect(out.serverRevoked).toBe(true);
    expect(jar.hasCookie()).toBe(false);
    expect(mgr.getCurrentUser().isGuest).toBe(true);
    expect(localMem.get('novel_local_draft_marker')).toBe('chapter-1-safe');
    expect(await authService.getCurrentSession()).toBeNull();
  });

  it('blocks disallowed cross-origin CSRF POSTs, duplicate login flights, and maps 401/403/429/503/network/malformed responses safely', async () => {
    const db = createLocalSqliteD1();
    openDbs.push(db);
    const worker = createPlatformWorkerHandler({
      identityStore: new D1IdentityStore(db),
      oauthStorage: new D1OAuthStorage(db),
    });
    const env = {
      ISSUER_ORIGIN: AUTH_ORIGIN,
      ALLOWED_ORIGINS: FRONTEND_ORIGIN,
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: VALID_ENC_KEY,
    };

    // Disallowed cross-origin POSTs must return 403 without wildcard CORS
    for (const path of ['/v2/identity/google', '/v2/identity/session/rotate', '/v2/identity/logout']) {
      const res = await worker(
        new Request(`${AUTH_ORIGIN}${path}`, {
          method: 'POST',
          headers: { Origin: 'https://evil.attacker.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        env
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }

    // Allowed Origin echo is exact (never '*')
    const okRes = await worker(
      new Request(`${AUTH_ORIGIN}/v2/identity/nonce`, {
        headers: { Origin: FRONTEND_ORIGIN },
      }),
      env
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe(FRONTEND_ORIGIN);
    expect(okRes.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(okRes.headers.get('Vary')).toContain('Origin');

    // Error mapping checks
    const makeSvc = (fn: typeof fetch) =>
      new AuthService({ apiOrigin: AUTH_ORIGIN, googleClientId: GOOGLE_CLIENT_ID, fetchImpl: fn });

    await expect(
      makeSvc(async () => new Response(JSON.stringify({ error: 'invalid_nonce' }), { status: 401, headers: { 'Content-Type': 'application/json' } })).exchangeGoogleIdToken({ idToken: 'a.b.c', nonce: 'n1' })
    ).rejects.toMatchObject({ code: 'invalid_nonce', httpStatus: 401 });

    await expect(
      makeSvc(async () => new Response(JSON.stringify({ error: 'rate_limit_exceeded' }), { status: 429, headers: { 'Content-Type': 'application/json' } })).requestNonce()
    ).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 });

    await expect(
      makeSvc(async () => new Response(JSON.stringify({ error: 'service_down' }), { status: 503, headers: { 'Content-Type': 'application/json' } })).getCurrentSession()
    ).rejects.toMatchObject({ code: 'service_unavailable', httpStatus: 503 });

    await expect(
      makeSvc(async () => new Response('not-json', { status: 200, headers: { 'Content-Type': 'text/plain' } })).requestNonce()
    ).rejects.toMatchObject({ code: 'invalid_response' });

    await expect(
      makeSvc(async () => {
        throw new TypeError('Failed to fetch');
      }).requestNonce()
    ).rejects.toMatchObject({ code: 'network_error' });

    // Token-like strings redacted from surfaced error messages
    const redacted = handleAuthenticationError(
      new Error('Server echoed eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature_value and nvs_secret123')
    );
    expect(redacted.message).not.toContain('eyJhbGciOiJSUzI1NiJ9');
    expect(redacted.message).not.toContain('nvs_secret123');
    expect(redacted.message).toContain('[redacted-jwt]');
    expect(redacted.message).toContain('[redacted-session]');

    // Duplicate concurrent sign-in prevention
    let releaseToken!: (val: string) => void;
    const svc = new AuthService({
      apiOrigin: AUTH_ORIGIN,
      googleClientId: GOOGLE_CLIENT_ID,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/v2/identity/nonce')) {
          return new Response(JSON.stringify({ nonce: 'nonce_flight', expiresInSeconds: 300 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            userId: 'usr_1',
            displayName: 'Test',
            emailVerified: true,
            provider: 'google',
            expiresAt: Date.now() + 60_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
      acquireIdToken: () =>
        new Promise<string>((resolve) => {
          releaseToken = resolve;
        }),
    });

    const firstFlight = svc.authenticateWithGoogle();
    await Promise.resolve();
    await expect(svc.authenticateWithGoogle()).rejects.toBeInstanceOf(AuthServiceError);
    await expect(svc.authenticateWithGoogle()).rejects.toMatchObject({ code: 'already_in_progress' });
    releaseToken('tok.a.b');
    await expect(firstFlight).resolves.toMatchObject({ userId: 'usr_1' });
  });

  it('provides complete English and Hindi authentication translations and persists only non-secret locale preference', () => {
    const enKeys = Object.keys(AUTH_MESSAGES.en).sort();
    const hiKeys = Object.keys(AUTH_MESSAGES.hi).sort();
    expect(hiKeys).toEqual(enKeys);
    expect(Object.keys(AUTH_MESSAGES.hi.errors).sort()).toEqual(Object.keys(AUTH_MESSAGES.en.errors).sort());
    expect(AUTH_MESSAGES.hi.signInWithGoogle).toContain('Google');
    expect(AUTH_MESSAGES.hi.signOut.length).toBeGreaterThan(0);

    saveAuthLocale('hi');
    expect(getSavedAuthLocale()).toBe('hi');
    saveAuthLocale('en');
    expect(getSavedAuthLocale()).toBe('en');
  });
});
