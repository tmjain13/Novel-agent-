import { afterEach, describe, expect, it } from 'vitest';
import { runBoundedD1TtlCleanup } from '../../worker/db/ttlCleanup.ts';
import { GoogleJwk } from '../../worker/identity/googleOidc.ts';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { sha256Base64Url, sha256Hex } from '../../worker/oauth/oauthStorage.ts';
import { createPlatformWorkerHandler } from '../../worker/platformWorker.ts';
import { isAllowedProxyPath, proxyToStagingWorker } from '../../worker/sameOriginProxy.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const STAGING_PAGES_ORIGIN = 'https://staging-preview.novaka.pages.dev';
const PROD_PAGES_ORIGIN = 'https://novaka.pages.dev';
const GOOGLE_CLIENT_ID = 'stagec-test-client.apps.googleusercontent.com';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const PKCE_VERIFIER = 'stage_c_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';

const openDbs: LocalSqliteD1[] = [];
function openDb(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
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

async function loginCookie(
  handler: ReturnType<typeof createPlatformWorkerHandler>,
  env: Record<string, unknown>,
  privateKey: CryptoKey,
  kid: string,
  sub: string,
  origin: string
): Promise<{ cookiePair: string; userId: string }> {
  const nonceRes = await handler(new Request(`${origin}/v2/identity/nonce`), env as never);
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
      email: `${sub}@example.com`,
      email_verified: true,
      name: `Author ${sub}`,
      nonce,
      iat: nowSec - 5,
      exp: nowSec + 300,
    }
  );
  const loginRes = await handler(
    new Request(`${origin}/v2/identity/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ idToken, nonce }),
    }),
    env as never
  );
  expect(loginRes.status).toBe(200);
  const cookiePair = (loginRes.headers.get('Set-Cookie') ?? '').split(';')[0];
  const body = (await loginRes.json()) as { userId: string };
  return { cookiePair, userId: body.userId };
}

describe('Stage C — Service Binding ISSUER_ORIGIN & Same-Origin Proxy Safety', () => {
  it('fails closed with 503 issuer_origin_required when Service Binding omits ISSUER_ORIGIN', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const res = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/.well-known/oauth-authorization-server`),
      {
        NOVEL_AUTH_WORKER: {
          fetch: (req) =>
            handler(req, {
              IDENTITY_STORE: new D1IdentityStore(db),
              OAUTH_STORAGE: new D1OAuthStorage(db),
              ALLOWED_ORIGINS: PROD_PAGES_ORIGIN,
              ENABLE_REMOTE_WRITES: 'false',
            }),
        },
      }
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('issuer_origin_required');
  });

  it('permits same-origin POST to ISSUER_ORIGIN via Service Binding while rejecting attacker Origin and cross-site Sec-Fetch-Site', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = {
      IDENTITY_STORE: new D1IdentityStore(db),
      OAUTH_STORAGE: new D1OAuthStorage(db),
      ISSUER_ORIGIN: STAGING_PAGES_ORIGIN,
      ALLOWED_ORIGINS: PROD_PAGES_ORIGIN, // Intentionally different to prove issuer-origin match works cleanly
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      ENABLE_REMOTE_WRITES: 'false',
    };
    const binding = { fetch: (req: Request) => handler(req, env) };

    // Same-origin POST to logout succeeds via Service Binding (not falsely 403'd by novel-agent-internal)
    const logoutOk = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/logout`, {
        method: 'POST',
        headers: { Origin: STAGING_PAGES_ORIGIN, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { NOVEL_AUTH_WORKER: binding, ALLOWED_ORIGINS: PROD_PAGES_ORIGIN }
    );
    expect(logoutOk.status).toBe(200);

    // Discovery metadata preserves Cache-Control: public, max-age=300 and uses exact ISSUER_ORIGIN
    const disc = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/.well-known/oauth-authorization-server`),
      { NOVEL_AUTH_WORKER: binding }
    );
    expect(disc.status).toBe(200);
    expect(disc.headers.get('Cache-Control')).toContain('max-age=300');
    const meta = (await disc.json()) as { issuer: string };
    expect(meta.issuer).toBe(STAGING_PAGES_ORIGIN);

    // Attacker cross-origin rejected at proxy AND inside Worker
    const evilOrigin = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/logout`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { NOVEL_AUTH_WORKER: binding }
    );
    expect(evilOrigin.status).toBe(403);

    const crossSite = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/logout`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { NOVEL_AUTH_WORKER: binding }
    );
    expect(crossSite.status).toBe(403);

    // Path traversal blocked by proxy allowlist
    expect(isAllowedProxyPath('/v2/../admin')).toBe(false);
    expect(isAllowedProxyPath('/v2/%2f..')).toBe(false);
    expect(isAllowedProxyPath('/v2/')).toBe(false);
  });

  it('preserves multiple Set-Cookie headers while stripping Domain and SameSite=None', async () => {
    const mockHeaders = new Headers();
    mockHeaders.append('Set-Cookie', 'novel_session=nvs_abc; Domain=evil.test; SameSite=None; Path=/');
    mockHeaders.append('Set-Cookie', 'other_cookie=val; HttpOnly; Secure; SameSite=Lax; Path=/');

    const res = await proxyToStagingWorker(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/session`),
      {
        NOVEL_AUTH_WORKER: {
          fetch: async () => new Response('{}', { status: 200, headers: mockHeaders }),
        },
      }
    );
    const setCookies =
      typeof (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
        ? (res.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
        : [res.headers.get('Set-Cookie') ?? ''];
    expect(setCookies.length).toBeGreaterThanOrEqual(1);
    const joined = setCookies.join('\n');
    expect(joined).toContain('HttpOnly');
    expect(joined).toContain('Secure');
    expect(joined).toContain('SameSite=Lax');
    expect(joined).not.toMatch(/Domain=/i);
    expect(joined).not.toMatch(/SameSite=None/i);
  });
});

describe('Stage C — Adversarial OAuth Transaction Binding & Session Rotation Survival', () => {
  it('blocks approving unpreviewed oauth_tx via foreign CSRF, blocks narrowed-scope tampering, and survives session rotation', async () => {
    const db = openDb();
    const key = await generateRsaKey('kid_stagec');
    const handler = createPlatformWorkerHandler({ fetchJwks: async () => [key.publicJwk] });
    const env = {
      IDENTITY_STORE: new D1IdentityStore(db),
      OAUTH_STORAGE: new D1OAuthStorage(db),
      ISSUER_ORIGIN: STAGING_PAGES_ORIGIN,
      ALLOWED_ORIGINS: STAGING_PAGES_ORIGIN,
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: btoa('0123456789abcdef0123456789abcdef'),
      ENABLE_REMOTE_WRITES: 'false',
    };

    const reg = (await (
      await handler(
        new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Stage C Client',
            redirect_uris: [REDIRECT_URI],
            scope: 'profile:read capabilities:discover tasks:read',
          }),
        }),
        env
      )
    ).json()) as { client_id: string };
    const challenge = await sha256Base64Url(PKCE_VERIFIER);

    // Create unauthenticated handoff transaction (user_id IS NULL in D1)
    const startRes = await handler(
      new Request(
        `${STAGING_PAGES_ORIGIN}/v2/oauth/authorize?format=json&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(
          REDIRECT_URI
        )}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=profile:read%20capabilities:discover&state=state_stagec_1`,
        {}
      ),
      env
    );
    expect(startRes.status).toBe(401);
    const { oauth_tx: txId } = (await startRes.json()) as { oauth_tx: string };

    const userA = await loginCookie(handler, env, key.privateKey, 'kid_stagec', 'sub_c_a', STAGING_PAGES_ORIGIN);
    const userB = await loginCookie(handler, env, key.privateKey, 'kid_stagec', 'sub_c_b', STAGING_PAGES_ORIGIN);

    // Obtain a CSRF token from a DIFFERENT authorize request (not txId)
    const otherConsent = (await (
      await handler(
        new Request(
          `${STAGING_PAGES_ORIGIN}/v2/oauth/authorize?format=json&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(
            REDIRECT_URI
          )}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=tasks:read&state=state_other_99`,
          { headers: { Cookie: userA.cookiePair } }
        ),
        env
      )
    ).json()) as { csrfToken: string };

    // 1. Attempting to approve unpreviewed oauth_tx (tx.userId === null) using foreign CSRF MUST fail (400)
    const blindApprove = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: STAGING_PAGES_ORIGIN,
          Cookie: userA.cookiePair,
        },
        body: JSON.stringify({
          oauth_tx: txId,
          csrf_token: otherConsent.csrfToken,
          decision: 'approve',
          client_id: reg.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_stagec_1',
        }),
      }),
      env
    );
    expect(blindApprove.status).toBe(400);

    // 2. Preview txId as User A (binds tx.userId = userA.userId)
    const resumeA = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}&format=json`, {
        headers: { Cookie: userA.cookiePair },
      }),
      env
    );
    expect(resumeA.status).toBe(200);
    const resumedJson = (await resumeA.json()) as { csrfToken: string };

    // 3. Narrowed scope tampering (submitting only profile:read for a 2-scope tx) MUST fail (400)
    const narrowedTamper = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: STAGING_PAGES_ORIGIN,
          Cookie: userA.cookiePair,
        },
        body: JSON.stringify({
          oauth_tx: txId,
          csrf_token: resumedJson.csrfToken,
          decision: 'approve',
          client_id: reg.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read',
          state: 'state_stagec_1',
        }),
      }),
      env
    );
    expect(narrowedTamper.status).toBe(400);

    // 4. Rotate User A's browser session — tx MUST still belong to User A and reject User B
    const rotRes = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/session/rotate`, {
        method: 'POST',
        headers: { Origin: STAGING_PAGES_ORIGIN, Cookie: userA.cookiePair },
      }),
      env
    );
    expect(rotRes.status).toBe(200);
    const rotatedCookie = (rotRes.headers.get('Set-Cookie') ?? '').split(';')[0];

    const hijackAfterRotate = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}&format=json`, {
        headers: { Cookie: userB.cookiePair },
      }),
      env
    );
    expect(hijackAfterRotate.status).toBe(403);

    const resumeAfterRotate = (await (
      await handler(
        new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize?tx=${encodeURIComponent(txId)}&format=json`, {
          headers: { Cookie: rotatedCookie },
        }),
        env
      )
    ).json()) as { csrfToken: string };

    const approveOk = await handler(
      new Request(`${STAGING_PAGES_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: STAGING_PAGES_ORIGIN,
          Cookie: rotatedCookie,
        },
        body: JSON.stringify({
          oauth_tx: txId,
          csrf_token: resumeAfterRotate.csrfToken,
          decision: 'approve',
          client_id: reg.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'capabilities:discover profile:read', // Reordered same set is valid
          state: 'state_stagec_1',
        }),
      }),
      env
    );
    expect(approveOk.status).toBe(200);
  });
});

describe('Stage C — In-Isolate Pre-Limiters Before D1 Writes', () => {
  it('shields D1 rate_limits from single-isolate burst floods on /v2/identity/nonce while allowing normal traffic', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = {
      IDENTITY_STORE: new D1IdentityStore(db),
      OAUTH_STORAGE: new D1OAuthStorage(db),
      ISSUER_ORIGIN: STAGING_PAGES_ORIGIN,
      ALLOWED_ORIGINS: STAGING_PAGES_ORIGIN,
      ENABLE_REMOTE_WRITES: 'false',
    };
    const ip = { 'CF-Connecting-IP': '198.51.100.99' };

    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) {
      const res = await handler(new Request(`${STAGING_PAGES_ORIGIN}/v2/identity/nonce`, { headers: ip }), env);
      statuses.push(res.status);
    }
    expect(statuses[0]).toBe(200);
    expect(statuses.includes(429)).toBe(true);
    // D1 rate_limits stays capped at a single bucket row and never stores raw IP
    expect(db.countRows('rate_limits')).toBe(1);
    const rlRow = db.allRows('rate_limits')[0] as { request_count: number; bucket_key: string };
    expect(rlRow.bucket_key).not.toContain('198.51.100.99');
    expect(rlRow.request_count).toBeLessThanOrEqual(60);
  });
});

describe('Stage C — Bounded D1 TTL Cleanup Helper (No Cron Provisioned)', () => {
  it('deletes only expired rows in bounded batches and preserves active sessions, refresh families, used hashes, and revocation tombstones', async () => {
    const db = openDb();
    const identity = new D1IdentityStore(db);
    const storage = new D1OAuthStorage(db);
    const now = 1_800_000_000_000;
    const oldExpired = now - 5 * 60 * 60 * 1000;
    const future = now + 5 * 60 * 60 * 1000;

    // Seed user + client + active refresh family + used_refresh_hash + revoked_families tombstone + audit + consent
    const { user } = await identity.findOrCreateUserFromVerifiedIdentity(
      {
        provider: 'google',
        providerSubject: 'ttl_user_1',
        issuer: 'https://accounts.google.com',
        audience: GOOGLE_CLIENT_ID,
        email: 'ttl@example.com',
        emailVerified: true,
        displayName: 'TTL Test User',
        issuedAt: now,
        expiresAt: future,
      },
      now
    );

    await storage.saveClient({
      clientId: 'cli_ttl_1',
      clientName: 'TTL Client',
      clientUri: 'https://chatgpt.com',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
      scopes: ['profile:read'],
      tokenEndpointAuthMethod: 'none',
      clientKind: 'dcr',
      createdAt: now,
      revokedAt: null,
    });

    await storage.saveRefreshFamily({
      familyId: 'fam_keep_active',
      userId: user.userId,
      clientId: 'cli_ttl_1',
      scopes: ['profile:read'],
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      activeRefreshHash: await sha256Hex('active_rt'),
      activeAccessHash: await sha256Hex('active_at'),
      usedRefreshHashes: [await sha256Hex('old_used_rt')],
      createdAt: now,
      expiresAt: future,
      revokedAt: null,
      revokedReason: null,
    });
    await storage.revokeRefreshFamily('fam_keep_tombstone', 'reuse_detected', oldExpired);
    await storage.recordAudit({
      auditId: 'aud_keep',
      requestId: 'req_keep',
      userId: user.userId,
      clientId: 'cli_ttl_1',
      layer: 'ai_host',
      action: 'mcp:tools/list',
      outcome: 'completed',
      reasonCode: null,
      createdAt: oldExpired,
    });
    await storage.saveConsent({
      consentId: 'cns_keep',
      userId: user.userId,
      clientId: 'cli_ttl_1',
      scopes: ['profile:read'],
      decision: 'approved',
      consentVersion: 'phase5.2-v1',
      createdAt: oldExpired,
      expiresAt: oldExpired,
    });

    // Seed expired + active ephemeral rows
    await storage.saveOidcNonce('n_exp_1', oldExpired);
    await storage.saveOidcNonce('n_exp_2', oldExpired + 1);
    await storage.saveOidcNonce('n_exp_3', oldExpired + 2);
    await storage.saveOidcNonce('n_live', future);

    await storage.markIdTokenUsed('id_exp', oldExpired);
    await storage.markIdTokenUsed('id_live', future);

    await storage.saveCsrfToken('csrf_exp', user.userId, oldExpired);
    await storage.saveCsrfToken('csrf_live', user.userId, future);

    await storage.saveAuthTransaction({
      txHash: await sha256Hex('tx_exp'),
      clientId: 'cli_ttl_1',
      redirectUri: REDIRECT_URI,
      codeChallenge: 'a'.repeat(43),
      codeChallengeMethod: 'S256',
      scopes: ['profile:read'],
      state: 'state_tx_1',
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      nonce: null,
      userId: null,
      createdAt: oldExpired - 1000,
      expiresAt: oldExpired,
      consumedAt: null,
    });
    await storage.saveAuthTransaction({
      txHash: await sha256Hex('tx_live'),
      clientId: 'cli_ttl_1',
      redirectUri: REDIRECT_URI,
      codeChallenge: 'b'.repeat(43),
      codeChallengeMethod: 'S256',
      scopes: ['profile:read'],
      state: 'state_tx_2',
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      nonce: null,
      userId: null,
      createdAt: now,
      expiresAt: future,
      consumedAt: null,
    });

    await storage.saveAuthCode({
      codeHash: await sha256Hex('code_exp'),
      clientId: 'cli_ttl_1',
      userId: user.userId,
      redirectUri: REDIRECT_URI,
      codeChallenge: 'c'.repeat(43),
      codeChallengeMethod: 'S256',
      scopes: ['profile:read'],
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      nonce: null,
      familyId: 'fam_keep_active',
      createdAt: oldExpired - 1000,
      expiresAt: oldExpired,
      consumedAt: null,
    });
    await storage.saveAuthCode({
      codeHash: await sha256Hex('code_live'),
      clientId: 'cli_ttl_1',
      userId: user.userId,
      redirectUri: REDIRECT_URI,
      codeChallenge: 'd'.repeat(43),
      codeChallengeMethod: 'S256',
      scopes: ['profile:read'],
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      nonce: null,
      familyId: 'fam_keep_active',
      createdAt: now,
      expiresAt: future,
      consumedAt: null,
    });

    await storage.saveAccessToken({
      tokenHash: await sha256Hex('at_exp'),
      familyId: 'fam_keep_active',
      userId: user.userId,
      clientId: 'cli_ttl_1',
      scopes: ['profile:read'],
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      createdAt: oldExpired - 1000,
      expiresAt: oldExpired,
      revokedAt: null,
    });
    await storage.saveAccessToken({
      tokenHash: await sha256Hex('at_live'),
      familyId: 'fam_keep_active',
      userId: user.userId,
      clientId: 'cli_ttl_1',
      scopes: ['profile:read'],
      resourceAudience: `${STAGING_PAGES_ORIGIN}/v2/mcp`,
      createdAt: now,
      expiresAt: future,
      revokedAt: null,
    });

    await storage.createBrowserSession({
      sessionId: 'ses_exp',
      tokenHash: await sha256Hex('st_exp'),
      userId: user.userId,
      provider: 'google',
      createdAt: oldExpired - 1000,
      expiresAt: oldExpired,
    });
    await storage.createBrowserSession({
      sessionId: 'ses_revoked_old',
      tokenHash: await sha256Hex('st_rev'),
      userId: user.userId,
      provider: 'google',
      createdAt: now - 48 * 60 * 60 * 1000,
      expiresAt: future,
    });
    await storage.revokeBrowserSessionById('ses_revoked_old', now - 48 * 60 * 60 * 1000);
    await storage.createBrowserSession({
      sessionId: 'ses_live',
      tokenHash: await sha256Hex('st_live'),
      userId: user.userId,
      provider: 'google',
      createdAt: now,
      expiresAt: future,
    });

    await storage.checkRateLimit('rl_old', 10, 60_000, now - 48 * 60 * 60 * 1000);
    await storage.checkRateLimit('rl_live', 10, 60_000, now);

    // First bounded pass with batchSize = 2: deletes at most 2 expired rows per table & flags hasMoreLikely
    const pass1 = await runBoundedD1TtlCleanup(db, { now, batchSize: 2 });
    expect(pass1.batchSize).toBe(2);
    expect(pass1.deleted.oidc_nonces).toBe(2);
    expect(pass1.hasMoreLikely).toBe(true);
    expect(pass1.deleted.used_id_tokens).toBe(1);
    expect(pass1.deleted.oauth_csrf_tokens).toBe(1);
    expect(pass1.deleted.oauth_auth_transactions).toBe(1);
    expect(pass1.deleted.oauth_authorization_codes).toBe(1);
    expect(pass1.deleted.oauth_access_tokens).toBe(1);
    expect(pass1.deleted.oauth_sessions).toBe(2);
    expect(pass1.deleted.rate_limits).toBe(1);

    // Second pass drains the 3rd expired nonce cleanly
    const pass2 = await runBoundedD1TtlCleanup(db, { now, batchSize: 2 });
    expect(pass2.deleted.oidc_nonces).toBe(1);
    expect(pass2.hasMoreLikely).toBe(false);

    // All unexpired ephemeral rows remain intact
    expect(db.countRows('oidc_nonces')).toBe(1);
    expect(db.countRows('used_id_tokens')).toBe(1);
    expect(db.countRows('oauth_csrf_tokens')).toBe(1);
    expect(db.countRows('oauth_auth_transactions')).toBe(1);
    expect(db.countRows('oauth_authorization_codes')).toBe(1);
    expect(db.countRows('oauth_access_tokens')).toBe(1);
    expect(db.countRows('oauth_sessions')).toBe(1);
    expect(db.countRows('rate_limits')).toBe(1);

    // Protected security & audit tables are NEVER touched
    expect(db.countRows('users')).toBe(1);
    expect(db.countRows('identity_links')).toBe(1);
    expect(db.countRows('refresh_token_families')).toBe(1);
    expect(db.countRows('used_refresh_hashes')).toBe(1);
    expect(db.countRows('revoked_families')).toBe(1);
    expect(db.countRows('audit_metadata')).toBe(1);
    expect(db.countRows('consent_records')).toBe(1);
  });
});
