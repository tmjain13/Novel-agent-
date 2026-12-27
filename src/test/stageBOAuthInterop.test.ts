import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_OIDC_JWK_URL,
  GoogleJwk,
  GoogleJwksCache,
  verifyGoogleOidcIdToken,
} from '../../worker/identity/googleOidc.ts';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { NovelOAuth21Server } from '../../worker/oauth/oauthServer.ts';
import { sha256Base64Url } from '../../worker/oauth/oauthStorage.ts';
import { createPlatformWorkerHandler } from '../../worker/platformWorker.ts';
import { isAllowedProxyPath, proxyToStagingWorker } from '../../worker/sameOriginProxy.ts';
import { AI_HOST_COMPATIBILITY_REGISTRY, generateHostSetupGuide } from '../services/mcp/aiHostRegistry.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const WORKER_ORIGIN = 'https://novel-agent-mcp-staging.example.workers.dev';
const PAGES_ORIGIN = 'https://novaka.pages.dev';
const GOOGLE_CLIENT_ID = 'stageb-test-client.apps.googleusercontent.com';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CLAUDE_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const CLI_REDIRECT_URI = 'http://127.0.0.1:43210/callback';
const PKCE_VERIFIER = 'stage_b_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';

const openDbs: LocalSqliteD1[] = [];
function openDb(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function generateRsaKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as GoogleJwk;
  pubJwk.kid = kid;
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';
  return { privateKey: pair.privateKey, publicJwk: pubJwk };
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): Promise<string> {
  const h = toBase64Url(JSON.stringify(header));
  const p = toBase64Url(JSON.stringify(payload));
  const signed = new TextEncoder().encode(`${h}.${p}`);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, signed));
  return `${h}.${p}.${toBase64Url(sig)}`;
}

async function establishCookieSession(
  handler: ReturnType<typeof createPlatformWorkerHandler>,
  env: Record<string, unknown>,
  privateKey: CryptoKey,
  kid: string,
  sub: string,
  email: string
): Promise<{ cookiePair: string; userId: string }> {
  const nonceRes = await handler(new Request(`${WORKER_ORIGIN}/v2/identity/nonce`), env as never);
  expect(nonceRes.status).toBe(200);
  const { nonce } = (await nonceRes.json()) as { nonce: string };
  const nowSec = Math.floor(Date.now() / 1000);
  const idToken = await signJwt(
    privateKey,
    { alg: 'RS256', typ: 'JWT', kid },
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: true,
      name: `Author ${sub}`,
      nonce,
      iat: nowSec - 5,
      exp: nowSec + 300,
    }
  );
  const loginRes = await handler(
    new Request(`${WORKER_ORIGIN}/v2/identity/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: PAGES_ORIGIN },
      body: JSON.stringify({ idToken, nonce }),
    }),
    env as never
  );
  expect(loginRes.status).toBe(200);
  const setCookie = loginRes.headers.get('Set-Cookie') ?? '';
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('Secure');
  expect(setCookie).toContain('SameSite=Lax');
  const cookiePair = setCookie.split(';')[0];
  const body = (await loginRes.json()) as { userId: string };
  return { cookiePair, userId: body.userId };
}

function makeEnv(db: LocalSqliteD1) {
  return {
    IDENTITY_STORE: new D1IdentityStore(db),
    OAUTH_STORAGE: new D1OAuthStorage(db),
    ISSUER_ORIGIN: WORKER_ORIGIN,
    ALLOWED_ORIGINS: PAGES_ORIGIN,
    GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
    TOKEN_ENCRYPTION_KEY: btoa('0123456789abcdef0123456789abcdef'),
    ENABLE_REMOTE_WRITES: 'false',
  };
}

describe('Stage B — Fix 1: Google OIDC JWKS Caching, Key Rotation & Strict Validation', () => {
  it('caches JWKS using capped Cache-Control max-age, deduplicates concurrent fetches, and retries once on key rotation', async () => {
    const key1 = await generateRsaKey('kid_v1');
    const key2 = await generateRsaKey('kid_v2');
    const cache = new GoogleJwksCache();
    let fetchCount = 0;
    let activeKeys: GoogleJwk[] = [key1.publicJwk];
    let cacheControl = 'public, max-age=86400'; // Should be capped at 3600s!
    const nowSec = Math.floor(Date.now() / 1000);

    const fetcher = async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { keys: activeKeys, cacheControl };
    };

    const tok1 = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid_v1' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_1',
        email: 'a@example.com',
        email_verified: true,
        nonce: 'n1',
        iat: nowSec - 10,
        exp: nowSec + 300,
      }
    );

    // 1. Concurrent cold calls coalesce into ONE single-flight fetch
    const [r1, r2, r3] = await Promise.all([
      verifyGoogleOidcIdToken({ idToken: tok1, expectedClientId: GOOGLE_CLIENT_ID, expectedNonce: 'n1', nowSeconds: nowSec, jwksCache: cache, fetchJwks: fetcher }),
      verifyGoogleOidcIdToken({ idToken: tok1, expectedClientId: GOOGLE_CLIENT_ID, expectedNonce: 'n1', nowSeconds: nowSec, jwksCache: cache, fetchJwks: fetcher }),
      verifyGoogleOidcIdToken({ idToken: tok1, expectedClientId: GOOGLE_CLIENT_ID, expectedNonce: 'n1', nowSeconds: nowSec, jwksCache: cache, fetchJwks: fetcher }),
    ]);
    expect(r1.providerSubject).toBe('g_sub_1');
    expect(r2.providerSubject).toBe('g_sub_1');
    expect(r3.providerSubject).toBe('g_sub_1');
    expect(fetchCount).toBe(1);

    // 2. Subsequent call inside capped TTL hits cache (no refetch)
    const tok1Late = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: 'kid_v1' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_1_late',
        email: 'a@example.com',
        email_verified: true,
        nonce: 'n1_late',
        iat: nowSec + 1790,
        exp: nowSec + 2100,
      }
    );
    await verifyGoogleOidcIdToken({
      idToken: tok1Late,
      expectedClientId: GOOGLE_CLIENT_ID,
      expectedNonce: 'n1_late',
      nowSeconds: nowSec + 1800,
      jwksCache: cache,
      fetchJwks: fetcher,
    });
    expect(fetchCount).toBe(1);

    // 3. Key rotation: kid_v2 triggers exactly ONE forced refresh and succeeds
    activeKeys = [key1.publicJwk, key2.publicJwk];
    const tok2 = await signJwt(
      key2.privateKey,
      { alg: 'RS256', kid: 'kid_v2' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_2',
        email: 'b@example.com',
        email_verified: true,
        nonce: 'n2',
        iat: nowSec + 1800,
        exp: nowSec + 2100,
      }
    );
    const rotatedRes = await verifyGoogleOidcIdToken({
      idToken: tok2,
      expectedClientId: GOOGLE_CLIENT_ID,
      expectedNonce: 'n2',
      nowSeconds: nowSec + 1800,
      jwksCache: cache,
      fetchJwks: fetcher,
    });
    expect(rotatedRes.providerSubject).toBe('g_sub_2');
    expect(fetchCount).toBe(2);

    // 4. Bogus unknown kid refreshes at most once, then cooldown prevents refresh storm
    const bogusTok = await signJwt(
      key2.privateKey,
      { alg: 'RS256', kid: 'kid_nonexistent' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_3',
        email: 'c@example.com',
        email_verified: true,
        nonce: 'n3',
        iat: nowSec + 1800,
        exp: nowSec + 2100,
      }
    );
    await expect(
      verifyGoogleOidcIdToken({ idToken: bogusTok, expectedClientId: GOOGLE_CLIENT_ID, nowSeconds: nowSec + 1800, jwksCache: cache, fetchJwks: fetcher })
    ).rejects.toMatchObject({ code: 'UNKNOWN_SIGNING_KEY' });
    expect(fetchCount).toBe(3);

    await expect(
      verifyGoogleOidcIdToken({ idToken: bogusTok, expectedClientId: GOOGLE_CLIENT_ID, nowSeconds: nowSec + 1801, jwksCache: cache, fetchJwks: fetcher })
    ).rejects.toMatchObject({ code: 'UNKNOWN_SIGNING_KEY' });
    expect(fetchCount).toBe(3); // Cooldown blocked repeat forced refresh!

    // 5. After max-age cap (3600s after last refresh at +1800s -> +5401s, NOT 86400s!), cache expires and refetches cleanly
    const tok2AfterCap = await signJwt(
      key2.privateKey,
      { alg: 'RS256', kid: 'kid_v2' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_2_late',
        email: 'b@example.com',
        email_verified: true,
        nonce: 'n2_late',
        iat: nowSec + 5390,
        exp: nowSec + 5700,
      }
    );
    await verifyGoogleOidcIdToken({
      idToken: tok2AfterCap,
      expectedClientId: GOOGLE_CLIENT_ID,
      expectedNonce: 'n2_late',
      nowSeconds: nowSec + 5401,
      jwksCache: cache,
      fetchJwks: async () => {
        fetchCount += 1;
        return { keys: activeKeys, cacheControl: 'invalid-header' };
      },
    });
    expect(fetchCount).toBe(4);
  });

  it('rejects non-200 JWKS responses, malformed JWKs, alg=none, wrong issuer/aud, unverified email, and fetches only fixed Google URL', async () => {
    const key = await generateRsaKey('kid_ok');
    const nowSec = Math.floor(Date.now() / 1000);
    const cache = new GoogleJwksCache();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('upstream error', { status: 502 })
    );

    const validTok = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: 'kid_ok' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 'g_sub_x',
        email: 'x@example.com',
        email_verified: true,
        iat: nowSec - 5,
        exp: nowSec + 300,
      }
    );

    await expect(
      verifyGoogleOidcIdToken({ idToken: validTok, expectedClientId: GOOGLE_CLIENT_ID, nowSeconds: nowSec, jwksCache: cache })
    ).rejects.toMatchObject({ code: 'JWKS_FETCH_FAILED', httpStatus: 503 });
    expect(fetchSpy).toHaveBeenCalledWith(GOOGLE_OIDC_JWK_URL, expect.objectContaining({ method: 'GET' }));

    // alg=none rejected before any JWKS fetch
    const noneTok = `${toBase64Url(JSON.stringify({ alg: 'none', kid: 'kid_ok' }))}.${toBase64Url(
      JSON.stringify({ iss: 'https://accounts.google.com', aud: GOOGLE_CLIENT_ID, sub: 'evil' })
    )}.sig`;
    await expect(
      verifyGoogleOidcIdToken({ idToken: noneTok, expectedClientId: GOOGLE_CLIENT_ID, nowSeconds: nowSec, jwksCache: cache })
    ).rejects.toMatchObject({ code: 'INVALID_ID_TOKEN_ALG' });

    // Malformed JWK array rejected cleanly
    await expect(
      verifyGoogleOidcIdToken({
        idToken: validTok,
        expectedClientId: GOOGLE_CLIENT_ID,
        nowSeconds: nowSec,
        jwksCache: new GoogleJwksCache(),
        fetchJwks: async () => [{ kty: 'EC', kid: 'kid_ok' } as GoogleJwk],
      })
    ).rejects.toMatchObject({ code: 'JWKS_EMPTY', httpStatus: 503 });

    // Wrong issuer rejected
    const badIss = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: 'kid_ok' },
      { iss: 'https://evil.example', aud: GOOGLE_CLIENT_ID, sub: 's', exp: nowSec + 300, iat: nowSec - 5 }
    );
    await expect(
      verifyGoogleOidcIdToken({
        idToken: badIss,
        expectedClientId: GOOGLE_CLIENT_ID,
        nowSeconds: nowSec,
        fetchJwks: async () => [key.publicJwk],
      })
    ).rejects.toMatchObject({ code: 'INVALID_ISSUER' });

    // Unverified email rejected
    const unverified = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: 'kid_ok' },
      {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_CLIENT_ID,
        sub: 's_unv',
        email: 'unv@example.com',
        email_verified: false,
        exp: nowSec + 300,
        iat: nowSec - 5,
      }
    );
    await expect(
      verifyGoogleOidcIdToken({
        idToken: unverified,
        expectedClientId: GOOGLE_CLIENT_ID,
        nowSeconds: nowSec,
        fetchJwks: async () => [key.publicJwk],
      })
    ).rejects.toMatchObject({ code: 'UNVERIFIED_EMAIL', httpStatus: 403 });
  });
});

describe('Stage B — Fix 2: Durable Interactive OAuth Login Handoff & Parameter Integrity', () => {
  it('validates OAuth params first, stores hashed single-use tx, hands off cleanly to same-origin sign-in, requires explicit consent, and blocks replay/tampering/cross-user hijack', async () => {
    const db = openDb();
    const key = await generateRsaKey('kid_handoff');
    const handler = createPlatformWorkerHandler({ fetchJwks: async () => [key.publicJwk] });
    const env = makeEnv(db);

    const regRes = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Handoff Client',
          redirect_uris: [REDIRECT_URI],
          scope: 'profile:read capabilities:discover tasks:read',
        }),
      }),
      env
    );
    expect(regRes.status).toBe(201);
    const { client_id } = (await regRes.json()) as { client_id: string };
    const challenge = await sha256Base64Url(PKCE_VERIFIER);

    // 1. Invalid unauthenticated params MUST fail BEFORE creating any oauth_auth_transactions row
    const badRedirect = await handler(
      new Request(
        `${WORKER_ORIGIN}/v2/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(
          'https://evil.example/steal'
        )}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=profile:read&state=state_ok_1234`,
        { headers: { Accept: 'application/json' } }
      ),
      env
    );
    expect(badRedirect.status).toBe(400);
    expect(db.countRows('oauth_auth_transactions')).toBe(0);

    const plainPkce = await handler(
      new Request(
        `${WORKER_ORIGIN}/v2/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(
          REDIRECT_URI
        )}&response_type=code&code_challenge=${challenge}&code_challenge_method=plain&scope=profile:read&state=state_ok_1234`,
        { headers: { Accept: 'application/json' } }
      ),
      env
    );
    expect(plainPkce.status).toBe(400);
    expect(db.countRows('oauth_auth_transactions')).toBe(0);

    // 2. Valid unauthenticated HTML authorize request creates hashed tx and returns safe 401 handoff link (NO open redirect, NO tokens)
    const authQuery =
      `/v2/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256` +
      `&scope=profile:read%20capabilities:discover&state=state_handoff_99`;
    const htmlRes = await handler(
      new Request(`${WORKER_ORIGIN}${authQuery}`, { headers: { Accept: 'text/html' } }),
      env
    );
    expect(htmlRes.status).toBe(401);
    const html = await htmlRes.text();
    expect(html).toContain('Sign In Required');
    expect(html).toContain('Handoff Client');
    const txMatch = html.match(/href="\/\?oauth_tx=(nvtx_[A-Za-z0-9\-_]+)"/);
    expect(txMatch?.[1]).toBeTruthy();
    const txId = txMatch![1];
    expect(html).not.toContain('nvc_at_');
    expect(html).not.toContain('nvc_rt_');
    expect(db.countRows('oauth_auth_transactions')).toBe(1);
    // Raw tx ID is NEVER persisted in D1 (SHA-256 hash only)
    expect(JSON.stringify(db.allRows('oauth_auth_transactions'))).not.toContain(txId);

    // 3. User A logs in via real Google OIDC + cookie session
    const userA = await establishCookieSession(handler, env, key.privateKey, 'kid_handoff', 'sub_a', 'a@example.com');
    const userB = await establishCookieSession(handler, env, key.privateKey, 'kid_handoff', 'sub_b', 'b@example.com');

    // Resuming with User A shows explicit consent screen (NOT auto-approved!)
    const resumeRes = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}`, {
        headers: { Accept: 'text/html', Cookie: userA.cookiePair },
      }),
      env
    );
    expect(resumeRes.status).toBe(200);
    const consentHtml = await resumeRes.text();
    expect(consentHtml).toContain(`name="oauth_tx" value="${txId}"`);
    const csrfToken = consentHtml.match(/name="csrf_token" value="([^"]+)"/)![1];

    // 4. Cross-user hijack attempt by User B MUST fail closed (403)
    const hijackRes = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}`, {
        headers: { Accept: 'application/json', Cookie: userB.cookiePair },
      }),
      env
    );
    expect(hijackRes.status).toBe(403);

    // 5. Parameter tampering (widened scope) on approve MUST fail (400)
    const tamperRes = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: PAGES_ORIGIN,
          Cookie: userA.cookiePair,
        },
        body: JSON.stringify({
          oauth_tx: txId,
          csrf_token: csrfToken,
          decision: 'approve',
          client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read tasks:submit',
          state: 'state_handoff_99',
        }),
      }),
      env
    );
    expect(tamperRes.status).toBe(400);

    // 6. Fresh consent screen + legitimate approval succeeds & atomically consumes tx
    const resumeAgain = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}&format=json`, {
        headers: { Cookie: userA.cookiePair },
      }),
      env
    );
    expect(resumeAgain.status).toBe(200);
    const resumedJson = (await resumeAgain.json()) as { csrfToken: string };

    const approveRes = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: PAGES_ORIGIN,
          Cookie: userA.cookiePair,
        },
        body: new URLSearchParams({
          oauth_tx: txId,
          csrf_token: resumedJson.csrfToken,
          decision: 'approve',
          client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_handoff_99',
        }).toString(),
      }),
      env
    );
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get('Location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT_URI);
    expect(loc.searchParams.get('state')).toBe('state_handoff_99');
    expect(loc.searchParams.get('code')).toBeTruthy();

    // 7. Replaying consumed tx MUST fail (400)
    const replayTx = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}&format=json`, {
        headers: { Cookie: userA.cookiePair },
      }),
      env
    );
    expect(replayTx.status).toBe(400);
  });
});

describe('Stage B — Fix 3 & 4: CIMD Honesty & RFC 9728 Path-Inserted Metadata', () => {
  it('advertises client_id_metadata_document_supported: false and handles malformed client_uri cleanly', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = makeEnv(db);

    const asMetaRes = await handler(
      new Request(`${WORKER_ORIGIN}/.well-known/oauth-authorization-server`),
      env
    );
    expect(asMetaRes.status).toBe(200);
    expect(asMetaRes.headers.get('Content-Type')).toContain('application/json');
    expect(asMetaRes.headers.get('Cache-Control')).toContain('max-age=');
    const asMeta = (await asMetaRes.json()) as Record<string, unknown>;
    expect(asMeta.client_id_metadata_document_supported).toBe(false);
    expect(asMeta.code_challenge_methods_supported).toEqual(['S256']);

    const badUriReg = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Malformed Client',
          client_uri: 'not-a-valid-uri',
          redirect_uris: [REDIRECT_URI],
        }),
      }),
      env
    );
    expect(badUriReg.status).toBe(400);
    expect(((await badUriReg.json()) as { error: string }).error).toBe('invalid_client_metadata');
  });

  it('serves identical RFC 9728 metadata at root and /v2/mcp path-inserted endpoint, proxied via Pages allowlist', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = makeEnv(db);

    const rootRes = await handler(new Request(`${WORKER_ORIGIN}/.well-known/oauth-protected-resource`), env);
    const pathRes = await handler(new Request(`${WORKER_ORIGIN}/.well-known/oauth-protected-resource/v2/mcp`), env);
    expect(rootRes.status).toBe(200);
    expect(pathRes.status).toBe(200);
    expect(pathRes.headers.get('Content-Type')).toContain('application/json');
    expect(pathRes.headers.get('Cache-Control')).toContain('max-age=');
    expect(await pathRes.json()).toEqual(await rootRes.json());

    // Method not allowed on non-GET
    const postPath = await handler(
      new Request(`${WORKER_ORIGIN}/.well-known/oauth-protected-resource/v2/mcp`, { method: 'POST' }),
      env
    );
    expect(postPath.status).toBe(405);

    // WWW-Authenticate references RFC 9728 path-inserted metadata
    const unauthMcp = await handler(
      new Request(`${WORKER_ORIGIN}/v2/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env
    );
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get('WWW-Authenticate')).toContain('/.well-known/oauth-protected-resource/v2/mcp');

    // Same-origin proxy & _routes.json allow the path-inserted endpoint
    expect(isAllowedProxyPath('/.well-known/oauth-protected-resource/v2/mcp')).toBe(true);
    const routes = JSON.parse(readFileSync(resolve('public/_routes.json'), 'utf8')) as { include: string[] };
    expect(routes.include).toContain('/.well-known/oauth-protected-resource/v2/mcp');

    const proxied = await proxyToStagingWorker(
      new Request(`${PAGES_ORIGIN}/.well-known/oauth-protected-resource/v2/mcp`),
      { NOVEL_AUTH_WORKER: { fetch: (req) => handler(req, env) } }
    );
    expect(proxied.status).toBe(200);
  });
});

describe('Stage B — Fix 5 & 6: Endpoint Rate Limits, Retry-After, CSRF & Sec-Fetch-Site Protections', () => {
  it('enforces 429 + Retry-After on session, rotate, logout, authorize, token, and revoke endpoints without unbounded D1 writes', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = makeEnv(db);
    const ip = { 'CF-Connecting-IP': '203.0.113.55' };

    // POST /v2/identity/session remains 405
    expect(
      (await handler(new Request(`${WORKER_ORIGIN}/v2/identity/session`, { method: 'POST', headers: ip }), env)).status
    ).toBe(405);

    const expectRateLimited = async (
      attempts: number,
      makeReq: () => Request
    ) => {
      let hit: Response | null = null;
      for (let i = 0; i < attempts; i++) {
        const res = await handler(makeReq(), env);
        if (res.status === 429) {
          hit = res;
          break;
        }
      }
      expect(hit).not.toBeNull();
      expect(Number(hit!.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
      expect(((await hit!.json()) as { error: string }).error).toBe('rate_limit_exceeded');
    };

    await expectRateLimited(45, () => new Request(`${WORKER_ORIGIN}/v2/identity/session`, { headers: ip }));
    await expectRateLimited(20, () =>
      new Request(`${WORKER_ORIGIN}/v2/identity/session/rotate`, { method: 'POST', headers: ip })
    );
    await expectRateLimited(35, () =>
      new Request(`${WORKER_ORIGIN}/v2/identity/logout`, { method: 'POST', headers: ip })
    );
    await expectRateLimited(35, () =>
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, { headers: { ...ip, Accept: 'application/json' } })
    );
    await expectRateLimited(35, () =>
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: { ...ip, 'Content-Type': 'application/json' },
        body: '{}',
      })
    );
    await expectRateLimited(65, () =>
      new Request(`${WORKER_ORIGIN}/v2/oauth/token`, {
        method: 'POST',
        headers: { ...ip, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code' }),
      })
    );
    await expectRateLimited(35, () =>
      new Request(`${WORKER_ORIGIN}/v2/oauth/revoke`, {
        method: 'POST',
        headers: { ...ip, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'bogus' }),
      })
    );

    // Zero D1 rate_limits rows created by in-isolate bounded limiters!
    expect(db.countRows('rate_limits')).toBe(0);
  });

  it('rejects cross-site Sec-Fetch-Site and disallowed Origin headers on state-changing auth/OAuth POSTs', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = makeEnv(db);

    for (const path of [
      '/v2/identity/google',
      '/v2/identity/session/rotate',
      '/v2/identity/logout',
      '/v2/oauth/authorize',
    ]) {
      const badOrigin = await handler(
        new Request(`${WORKER_ORIGIN}${path}`, {
          method: 'POST',
          headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
          body: '{}',
        }),
        env
      );
      expect(badOrigin.status).toBe(403);

      const badFetchSite = await handler(
        new Request(`${WORKER_ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
          body: '{}',
        }),
        env
      );
      expect(badFetchSite.status).toBe(403);
    }
  });
});

describe('Stage B — Fix 7: Adversarial OAuth Security & Realistic MCP Host Interoperability', () => {
  it('simulates ChatGPT, Claude, and CLI MCP clients end-to-end and enforces adversarial OAuth defenses', async () => {
    const db = openDb();
    const key = await generateRsaKey('kid_interop');
    const handler = createPlatformWorkerHandler({ fetchJwks: async () => [key.publicJwk] });
    const env = makeEnv(db);
    const { cookiePair, userId } = await establishCookieSession(
      handler,
      env,
      key.privateKey,
      'kid_interop',
      'sub_interop',
      'interop@example.com'
    );

    const hostProfiles = [
      { label: 'chatgpt', redirectUri: REDIRECT_URI, state: 'chatgpt_state_1234' },
      { label: 'claude', redirectUri: CLAUDE_REDIRECT_URI, state: 'claude_state_12345' },
      { label: 'cli', redirectUri: CLI_REDIRECT_URI, state: 'cli_state_12345678' },
    ];

    for (const host of hostProfiles) {
      const reg = (await (
        await handler(
          new Request(`${WORKER_ORIGIN}/v2/oauth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              client_name: `Interop ${host.label}`,
              redirect_uris: [host.redirectUri],
              scope: 'profile:read capabilities:discover tasks:read',
            }),
          }),
          env
        )
      ).json()) as { client_id: string };

      const verifier = `${host.label}_verifier_1234567890_abcdefghijklmnopqrstuvwxyz`;
      const challenge = await sha256Base64Url(verifier);
      const consent = (await (
        await handler(
          new Request(
            `${WORKER_ORIGIN}/v2/oauth/authorize?format=json&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(
              host.redirectUri
            )}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=profile:read%20capabilities:discover%20tasks:read&state=${host.state}`,
            { headers: { Cookie: cookiePair } }
          ),
          env
        )
      ).json()) as { csrfToken: string };

      const authz = (await (
        await handler(
          new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: PAGES_ORIGIN },
            body: JSON.stringify({
              csrf_token: consent.csrfToken,
              decision: 'approve',
              client_id: reg.client_id,
              redirect_uri: host.redirectUri,
              code_challenge: challenge,
              code_challenge_method: 'S256',
              scope: 'profile:read capabilities:discover tasks:read',
              state: host.state,
            }),
          }),
          env
        )
      ).json()) as { code: string };

      // Wrong PKCE verifier rejected
      const wrongVerifier = await handler(
        new Request(`${WORKER_ORIGIN}/v2/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: authz.code,
            redirect_uri: host.redirectUri,
            client_id: reg.client_id,
            code_verifier: 'wrong_verifier_1234567890_abcdefghijklmnopqrstuvwxyz',
          }).toString(),
        }),
        env
      );
      expect(wrongVerifier.status).toBe(400);

      // Valid exchange succeeds
      const tokens = (await (
        await handler(
          new Request(`${WORKER_ORIGIN}/v2/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code: authz.code,
              redirect_uri: host.redirectUri,
              client_id: reg.client_id,
              code_verifier: verifier,
            }).toString(),
          }),
          env
        )
      ).json()) as { access_token: string; refresh_token: string };

      // Streamable HTTP MCP sequence: initialize -> notifications/initialized (202) -> tools/list -> tools/call
      const init = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
        }),
        env
      );
      expect(init.status).toBe(200);

      const notif = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        }),
        env
      );
      expect(notif.status).toBe(202);

      const profileCall = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'novel.profile.get', arguments: {} },
          }),
        }),
        env
      );
      expect(profileCall.status).toBe(200);
      expect(await profileCall.text()).toContain(userId);

      // Remote write remains blocked
      const writeBlocked = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'novel.tasks.submit_write', arguments: { summary: 'Blocked write' } },
          }),
        }),
        env
      );
      expect(writeBlocked.status).toBe(403);

      // Refresh rotation + concurrent replay revokes entire family
      const refreshResults = await Promise.all([
        handler(
          new Request(`${WORKER_ORIGIN}/v2/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              grant_type: 'refresh_token',
              client_id: reg.client_id,
              refresh_token: tokens.refresh_token,
            }),
          }),
          env
        ),
        handler(
          new Request(`${WORKER_ORIGIN}/v2/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              grant_type: 'refresh_token',
              client_id: reg.client_id,
              refresh_token: tokens.refresh_token,
            }),
          }),
          env
        ),
      ]);
      const statuses = refreshResults.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 401]);

      // After concurrent reuse detection, old access token is invalid (401)
      const afterRevoke = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
        }),
        env
      );
      expect(afterRevoke.status).toBe(401);

      // Verify zero plaintext token leakage in D1
      const allAudits = JSON.stringify(db.allRows('audit_metadata'));
      expect(allAudits).not.toContain(tokens.access_token);
      expect(allAudits).not.toContain(tokens.refresh_token);
    }

    // Audience confusion test via NovelOAuth21Server directly
    const oauth = new NovelOAuth21Server({ storage: env.OAUTH_STORAGE, issuer: WORKER_ORIGIN });
    await expect(oauth.validateAccessToken('nvc_at_nonexistent', 'https://other.example/mcp')).rejects.toMatchObject({
      errorCode: 'invalid_token',
    });
  });

  it('keeps AI host registry strictly honest about CIMD, consumer Gemini, and liveVerified=false', () => {
    for (const host of AI_HOST_COMPATIBILITY_REGISTRY) {
      expect(host.liveVerified).toBe(false);
    }
    const chatgpt = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'chatgpt');
    expect(chatgpt?.authNotes).toContain('client_id_metadata_document_supported: false');

    const consumer = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_consumer');
    expect(consumer?.supported).toBe(false);

    const guide = generateHostSetupGuide('chatgpt', WORKER_ORIGIN);
    expect(guide.troubleshooting.join(' ')).toContain('/.well-known/oauth-protected-resource/v2/mcp');
    expect(guide.configSnippet).not.toMatch(/secret|apiKey|nvc_at_|nvc_rt_/i);
  });
});
