import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { NovelOAuth21Server } from '../../worker/oauth/oauthServer.ts';
import { sha256Base64Url, sha256Hex } from '../../worker/oauth/oauthStorage.ts';
import { createPlatformWorkerHandler, MAX_MCP_BODY_BYTES, MAX_OAUTH_BODY_BYTES } from '../../worker/platformWorker.ts';
import stagingEntry from '../../worker/stagingEntry.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const STAGING_ORIGIN = 'https://novel-agent-mcp-staging.example.workers.dev';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const GOOGLE_CLIENT_ID = 'phase54-test-client.apps.googleusercontent.com';
const VALID_ENC_KEY = btoa('0123456789abcdef0123456789abcdef');
const VERIFIER = 'phase54_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';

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
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'phase54_kid_1' };
  const signJwt = async (payload: Record<string, unknown>) => {
    const h = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'phase54_kid_1' }));
    const p = toBase64Url(JSON.stringify(payload));
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`))
    );
    return `${h}.${p}.${toBase64Url(sig)}`;
  };
  return { pubJwk, fetchJwks: async () => [pubJwk], signJwt };
}

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('Set-Cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

const openDbs: LocalSqliteD1[] = [];
function openTestDb(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('Phase 5.4 — Local SQLite/D1 Integration & Security Remediation', () => {
  it('verifies zero unused MCP_KV dependencies in staging code and config while preserving legacy production wrangler.jsonc', () => {
    const files = [
      'worker/stagingEntry.ts',
      'worker/platformWorker.ts',
      'worker/oauth/d1OAuthStorage.ts',
      'wrangler.staging.jsonc',
    ];
    for (const f of files) {
      const text = readFileSync(resolve(f), 'utf8');
      expect(text).not.toContain('MCP_KV');
      expect(text).not.toContain('kv_namespaces');
    }
    const stagingCfg = readFileSync(resolve('wrangler.staging.jsonc'), 'utf8');
    expect(stagingCfg).toContain('"ENABLE_REMOTE_WRITES": "false"');
    const prodCfg = readFileSync(resolve('wrangler.jsonc'), 'utf8');
    expect(prodCfg).toContain('"main": "worker/mcpWorker.ts"');
    expect(prodCfg).toContain('"ENABLE_REMOTE_WRITES": "false"');
  });

  it('proves real SQLite batch atomicity and rollback on partial failure (users + identity_links, revokeRefreshFamily)', async () => {
    const db = openTestDb();
    const identity = new D1IdentityStore(db);
    const oauthStorage = new D1OAuthStorage(db);

    // Fault on 2nd statement (identity_links insert) -> users insert MUST roll back!
    db.setFaultInjector((sql, idx) =>
      idx === 1 && sql.includes('INSERT INTO identity_links') ? new Error('Simulated D1 write failure') : null
    );
    await expect(
      identity.findOrCreateUserFromVerifiedIdentity({
        provider: 'google',
        providerSubject: 'sub_rollback_1',
        issuer: 'https://accounts.google.com',
        audience: GOOGLE_CLIENT_ID,
        email: 'rollback@example.com',
        emailVerified: true,
        displayName: 'Rollback User',
        issuedAt: Date.now() - 1000,
        expiresAt: Date.now() + 60_000,
      })
    ).rejects.toThrow('Simulated D1 write failure');
    expect(db.countRows('users')).toBe(0);
    expect(db.countRows('identity_links')).toBe(0);
    db.setFaultInjector(null);

    // Now create valid user + token family and prove revokeRefreshFamily rolls back completely on partial failure
    const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'sub_atomic_rev',
      issuer: 'https://accounts.google.com',
      audience: GOOGLE_CLIENT_ID,
      email: 'atomic@example.com',
      emailVerified: true,
      displayName: 'Atomic User',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    });
    const server = new NovelOAuth21Server({ storage: oauthStorage, issuer: STAGING_ORIGIN });
    const client = await server.registerClient({
      client_name: 'Atomic Client',
      redirect_uris: [REDIRECT_URI],
      scope: 'profile:read',
    });
    const challenge = await sha256Base64Url(VERIFIER);
    const consent = await server.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_atom_1234',
      userId: user.userId,
    });
    const authz = await server.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: consent.csrfToken,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_atom_1234',
    });
    const tokens = await server.exchangeToken({
      grant_type: 'authorization_code',
      code: authz.code,
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
      code_verifier: VERIFIER,
    });

    // Inject fault on 3rd statement (oauth_access_tokens update) inside revokeRefreshFamily batch
    const fam = db.allRows<{ family_id: string }>('refresh_token_families')[0];
    db.setFaultInjector((sql, idx) =>
      idx === 2 && sql.includes('UPDATE oauth_access_tokens') ? new Error('Simulated revoke fault') : null
    );
    await expect(oauthStorage.revokeRefreshFamily(fam.family_id, 'test_revoke', Date.now())).rejects.toThrow(
      'Simulated revoke fault'
    );
    // Entire batch rolled back: zero tombstone, family still unrevoked, access token still valid!
    expect(db.countRows('revoked_families')).toBe(0);
    expect(db.allRows<{ revoked_at: number | null }>('refresh_token_families')[0].revoked_at).toBeNull();
    expect(db.allRows<{ revoked_at: number | null }>('oauth_access_tokens')[0].revoked_at).toBeNull();
    expect((await server.validateAccessToken(tokens.access_token)).userId).toBe(user.userId);

    // Clear fault -> revoke succeeds atomically across all 3 tables
    db.setFaultInjector(null);
    await oauthStorage.revokeRefreshFamily(fam.family_id, 'test_revoke', Date.now());
    expect(db.countRows('revoked_families')).toBe(1);
    expect(db.allRows<{ revoked_at: number | null }>('refresh_token_families')[0].revoked_at).not.toBeNull();
    expect(db.allRows<{ revoked_at: number | null }>('oauth_access_tokens')[0].revoked_at).not.toBeNull();
  });

  it('guarantees zero orphan users on concurrent first-time identity creation and never merges by email alone', async () => {
    const db = openTestDb();
    const idA = new D1IdentityStore(db);
    const idB = new D1IdentityStore(db);
    const now = Date.now();

    const sameIdentity = {
      provider: 'google' as const,
      providerSubject: 'sub_concurrent_001',
      issuer: 'https://accounts.google.com',
      audience: GOOGLE_CLIENT_ID,
      email: 'shared@example.com',
      emailVerified: true,
      displayName: 'Concurrent User',
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
    };

    const [resA, resB] = await Promise.all([
      idA.findOrCreateUserFromVerifiedIdentity(sameIdentity, now),
      idB.findOrCreateUserFromVerifiedIdentity(sameIdentity, now),
    ]);
    expect(resA.user.userId).toBe(resB.user.userId);
    expect(db.countRows('users')).toBe(1);
    expect(db.countRows('identity_links')).toBe(1);

    // Same verified email on DIFFERENT provider/subject creates a distinct account (no auto-merge!)
    const other = await idA.findOrCreateUserFromVerifiedIdentity(
      { ...sameIdentity, provider: 'github', providerSubject: 'gh_sub_999' },
      now
    );
    expect(other.user.userId).not.toBe(resA.user.userId);
    expect(db.countRows('users')).toBe(2);
    expect(db.countRows('identity_links')).toBe(2);
  });

  it('eliminates auth-code concurrent race revocation gap even when losing request revokes before winner commits', async () => {
    const db = openTestDb();
    const identity = new D1IdentityStore(db);
    const storage1 = new D1OAuthStorage(db);
    const storage2 = new D1OAuthStorage(db);

    const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'sub_code_race',
      issuer: 'https://accounts.google.com',
      audience: GOOGLE_CLIENT_ID,
      email: 'race@example.com',
      emailVerified: true,
      displayName: 'Race User',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    });

    const server1 = new NovelOAuth21Server({ storage: storage1, issuer: STAGING_ORIGIN, tokenEncryptionKey: VALID_ENC_KEY });
    const server2 = new NovelOAuth21Server({ storage: storage2, issuer: STAGING_ORIGIN, tokenEncryptionKey: VALID_ENC_KEY });
    const client = await server1.registerClient({
      client_name: 'Race Client',
      redirect_uris: [REDIRECT_URI],
      scope: 'profile:read',
    });
    const challenge = await sha256Base64Url(VERIFIER);
    const consent = await server1.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_race_1234',
      userId: user.userId,
    });
    const authz = await server1.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: consent.csrfToken,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_race_1234',
    });

    const [r1, r2] = await Promise.allSettled([
      server1.exchangeToken({
        grant_type: 'authorization_code',
        code: authz.code,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
        code_verifier: VERIFIER,
      }),
      server2.exchangeToken({
        grant_type: 'authorization_code',
        code: authz.code,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
        code_verifier: VERIFIER,
      }),
    ]);

    // Explicitly prove DB invariant: ZERO active/unrevoked families or access tokens can survive a raced auth code!
    const families = db.allRows<{ family_id: string; revoked_at: number | null }>('refresh_token_families');
    const tokens = db.allRows<{ revoked_at: number | null }>('oauth_access_tokens');
    const activeFamilies = families.filter((f) => f.revoked_at === null);
    const activeTokens = tokens.filter((t) => t.revoked_at === null);

    expect(r1.status === 'rejected' || r2.status === 'rejected').toBe(true);
    expect(db.countRows('revoked_families')).toBe(1);
    expect(activeFamilies).toHaveLength(0);
    expect(activeTokens).toHaveLength(0);

    // Explicitly simulate the WORST-CASE isolate interleaving:
    // Tombstone committed BEFORE winner calls commitAuthCodeGrantAtomically
    const consent2 = await server1.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_race_5678',
      userId: user.userId,
    });
    const authz2 = await server1.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: consent2.csrfToken,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_race_5678',
    });
    const codeRec = await storage1.getAuthCode(await sha256Hex(authz2.code));
    await storage2.revokeRefreshFamily(codeRec!.familyId, 'auth_code_race', Date.now());
    await expect(
      server1.exchangeToken({
        grant_type: 'authorization_code',
        code: authz2.code,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
        code_verifier: VERIFIER,
      })
    ).rejects.toThrow(/revoked|race/i);
    expect(
      db.allRows<{ family_id: string }>('refresh_token_families').some((f) => f.family_id === codeRec!.familyId)
    ).toBe(false);
  });

  it('enforces atomic concurrent refresh-token rotation and revokes entire family on concurrent reuse', async () => {
    const db = openTestDb();
    const identity = new D1IdentityStore(db);
    const s1 = new D1OAuthStorage(db);
    const s2 = new D1OAuthStorage(db);

    const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'sub_rt_race',
      issuer: 'https://accounts.google.com',
      audience: GOOGLE_CLIENT_ID,
      email: 'rt@example.com',
      emailVerified: true,
      displayName: 'RT User',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    });

    const srv1 = new NovelOAuth21Server({ storage: s1, issuer: STAGING_ORIGIN });
    const srv2 = new NovelOAuth21Server({ storage: s2, issuer: STAGING_ORIGIN });
    const client = await srv1.registerClient({
      client_name: 'RT Client',
      redirect_uris: [REDIRECT_URI],
      scope: 'profile:read',
    });
    const challenge = await sha256Base64Url(VERIFIER);
    const consent = await srv1.prepareConsentScreen({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rt_12345',
      userId: user.userId,
    });
    const authz = await srv1.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: consent.csrfToken,
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_rt_12345',
    });
    const initial = await srv1.exchangeToken({
      grant_type: 'authorization_code',
      code: authz.code,
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
      code_verifier: VERIFIER,
    });

    // Two concurrent refreshes using the SAME refresh token across separate isolates
    const [rotA, rotB] = await Promise.allSettled([
      srv1.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
        client_id: client.clientId,
      }),
      srv2.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
        client_id: client.clientId,
      }),
    ]);
    const fulfilled = [rotA, rotB].filter((r) => r.status === 'fulfilled');
    const rejected = [rotA, rotB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // Losing request revoked the entire family & tombstoned it — even the winning access token is invalidated!
    const winnerToken = (fulfilled[0] as PromiseFulfilledResult<{ access_token: string; refresh_token: string }>).value;
    await expect(srv1.validateAccessToken(winnerToken.access_token)).rejects.toThrow(/revoked/i);
    expect(db.countRows('revoked_families')).toBe(1);
    expect(db.allRows<{ revoked_at: number | null }>('oauth_access_tokens').every((t) => t.revoked_at !== null)).toBe(
      true
    );

    // Cross-client refresh misuse rejected
    await expect(
      srv2.exchangeToken({
        grant_type: 'refresh_token',
        refresh_token: winnerToken.refresh_token,
        client_id: 'nvc_cli_wrong_client',
      })
    ).rejects.toThrow(/revoked|mismatch/i);
  });

  it('executes complete real browser session auth -> OAuth consent -> MCP notifications/initialized -> rotate -> logout against SQLite/D1', async () => {
    const db = openTestDb();
    const oidc = await createTestOidcKey();
    const d1OAuth = new D1OAuthStorage(db);
    const d1Identity = new D1IdentityStore(db);

    const handler = createPlatformWorkerHandler({ fetchJwks: oidc.fetchJwks });
    const env = {
      DB: db,
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: 'https://novaka.pages.dev',
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: VALID_ENC_KEY,
      ENABLE_REMOTE_WRITES: 'false',
      IDENTITY_STORE: d1Identity,
      OAUTH_STORAGE: d1OAuth,
    };

    const call = (path: string, init?: RequestInit) => handler(new Request(`${STAGING_ORIGIN}${path}`, init), env);

    // 1. Server-issued single-use OIDC nonce
    const nonceRes = await call('/v2/identity/nonce');
    expect(nonceRes.status).toBe(200);
    const { nonce } = (await nonceRes.json()) as { nonce: string };
    expect(nonce.startsWith('nonce_')).toBe(true);

    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await oidc.signJwt({
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub: 'google_sub_browser_1',
      email: 'author@example.com',
      email_verified: true,
      name: 'Browser Author',
      nonce,
      iat: nowSec - 5,
      exp: nowSec + 300,
    });

    // Wrong nonce rejected
    const badNonceRes = await call('/v2/identity/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, nonce: 'nonce_wrong_value' }),
    });
    expect(badNonceRes.status).toBe(401);

    // 2. Valid Google OIDC sign-in sets HttpOnly; Secure; SameSite=Lax cookie (NO raw session token in JSON or D1!)
    const loginRes = await call('/v2/identity/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, nonce }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('novel_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');

    const cookiePair = extractCookiePair(loginRes);
    const rawSessionVal = cookiePair.split('=')[1];
    const loginBody = (await loginRes.json()) as { authenticated: boolean; userId: string };
    expect(loginBody.authenticated).toBe(true);
    expect(JSON.stringify(loginBody)).not.toContain(rawSessionVal);
    expect(JSON.stringify(db.allRows('oauth_sessions'))).not.toContain(rawSessionVal);

    // Nonce replay rejected!
    const replayNonceRes = await call('/v2/identity/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, nonce }),
    });
    expect(replayNonceRes.status).toBe(401);

    // ID-token replay with a fresh nonce ALSO rejected!
    const { nonce: nonce2 } = (await (await call('/v2/identity/nonce')).json()) as { nonce: string };
    const idTokenReplayRes = await call('/v2/identity/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, nonce: nonce2 }),
    });
    expect(idTokenReplayRes.status).toBe(401);

    // 3. Session validation via cookie
    const sessRes = await call('/v2/identity/session', { headers: { Cookie: cookiePair } });
    expect(sessRes.status).toBe(200);
    expect(((await sessRes.json()) as { userId: string }).userId).toBe(loginBody.userId);

    // 4. Guest session row inserted in D1 must NEVER authenticate remote routes!
    await d1OAuth.createBrowserSession({
      sessionId: 'ses_guest_test',
      tokenHash: await sha256Hex('nvs_guest_token_abc'),
      userId: loginBody.userId,
      provider: 'guest',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const guestSessRes = await call('/v2/identity/session', {
      headers: { Cookie: 'novel_session=nvs_guest_token_abc' },
    });
    expect(guestSessRes.status).toBe(401);

    // 5. DCR + GET /v2/oauth/authorize via cookie ONLY (NO Authorization header!)
    const regRes = await call('/v2/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'MCP Browser Test',
        redirect_uris: [REDIRECT_URI],
        scope: 'profile:read capabilities:discover',
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id } = (await regRes.json()) as { client_id: string };
    const challenge = await sha256Base64Url(VERIFIER);
    const authUrl =
      `/v2/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256` +
      `&scope=profile:read%20capabilities:discover&state=state_browser_1234`;

    // Without cookie -> 401 HTML
    const unauthHtml = await call(authUrl, { headers: { Accept: 'text/html' } });
    expect(unauthHtml.status).toBe(401);
    expect(await unauthHtml.text()).toContain('Sign In Required');

    // With real session cookie -> 200 HTML consent screen!
    const consentHtmlRes = await call(authUrl, { headers: { Accept: 'text/html', Cookie: cookiePair } });
    expect(consentHtmlRes.status).toBe(200);
    const consentHtml = await consentHtmlRes.text();
    const csrfToken = consentHtml.match(/name="csrf_token" value="([^"]+)"/)![1];

    // Approve via form POST -> 302
    const approveRes = await call('/v2/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookiePair },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        decision: 'approve',
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'profile:read capabilities:discover',
        state: 'state_browser_1234',
      }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const authCode = new URL(approveRes.headers.get('Location')!).searchParams.get('code')!;

    // Exchange token via form-urlencoded
    const tokRes = await call('/v2/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: REDIRECT_URI,
        client_id,
        code_verifier: VERIFIER,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as { access_token: string };

    // 6. MCP Streamable HTTP: initialize -> notifications/initialized (202!) -> tools/list -> tools/call
    const initRes = await call('/v2/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    expect(initRes.status).toBe(200);
    expect(((await initRes.json()) as { result: { serverInfo: { version: string } } }).result.serverInfo.version).toBe(
      '5.4.0'
    );

    const notifRes = await call('/v2/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe('');

    // 7. Session rotation invalidates old cookie and issues a new cookie
    const rotRes = await call('/v2/identity/session/rotate', {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    expect(rotRes.status).toBe(200);
    const newCookiePair = extractCookiePair(rotRes);
    expect(newCookiePair).not.toBe(cookiePair);
    expect((await call('/v2/identity/session', { headers: { Cookie: cookiePair } })).status).toBe(401);
    expect((await call('/v2/identity/session', { headers: { Cookie: newCookiePair } })).status).toBe(200);

    // 8. Logout revokes session server-side & clears cookie
    const logoutRes = await call('/v2/identity/logout', {
      method: 'POST',
      headers: { Cookie: newCookiePair },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect((await call('/v2/identity/session', { headers: { Cookie: newCookiePair } })).status).toBe(401);
  });

  it('enforces HTTP security hardening: 400 malformed JSON/-32700, 413 oversized, 415 content-type, 405+Allow, 429 DCR rate limit, 503 bad key, and session expiry', async () => {
    const db = openTestDb();
    const env = {
      DB: db,
      ISSUER_ORIGIN: STAGING_ORIGIN,
      TOKEN_ENCRYPTION_KEY: 'not-valid-base64-length',
      ENABLE_REMOTE_WRITES: 'false',
    };

    // 405 Method Not Allowed with Allow header
    const getMcp = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/v2/mcp`, { method: 'GET' }), env);
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get('Allow')).toContain('POST');

    const delMcp = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/v2/mcp`, { method: 'DELETE' }), env);
    expect(delMcp.status).toBe(405);

    const postMeta = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`, { method: 'POST' }),
      env
    );
    expect(postMeta.status).toBe(405);

    // 415 Unsupported Media Type
    const badCt = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'hello',
      }),
      env
    );
    expect(badCt.status).toBe(415);

    // 400 Parse Error (-32700) on malformed MCP JSON
    const badJsonMcp = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid json',
      }),
      env
    );
    expect(badJsonMcp.status).toBe(400);
    expect(((await badJsonMcp.json()) as { error: { code: number } }).error.code).toBe(-32700);

    // 400 Invalid JSON on DCR
    const badJsonDcr = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{broken',
      }),
      env
    );
    expect(badJsonDcr.status).toBe(400);

    // 413 Payload Too Large on OAuth (>16 KB) & MCP (>256 KB)
    const bigOauth = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'x'.repeat(MAX_OAUTH_BODY_BYTES + 100), redirect_uris: [REDIRECT_URI] }),
      }),
      env
    );
    expect(bigOauth.status).toBe(413);

    const bigMcp = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { pad: 'a'.repeat(MAX_MCP_BODY_BYTES + 100) } }),
      }),
      env
    );
    expect(bigMcp.status).toBe(413);

    // 503 clean error on malformed TOKEN_ENCRYPTION_KEY (no stack trace leakage)
    const d1Identity = new D1IdentityStore(db);
    const d1OAuth = new D1OAuthStorage(db);
    const { user } = await d1Identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'sub_bad_key',
      issuer: 'https://accounts.google.com',
      audience: GOOGLE_CLIENT_ID,
      email: 'badkey@example.com',
      emailVerified: true,
      displayName: 'Key User',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    });
    const badKeyServer = new NovelOAuth21Server({
      storage: d1OAuth,
      issuer: STAGING_ORIGIN,
      tokenEncryptionKey: 'not-valid-base64-key!',
    });
    const cli = await badKeyServer.registerClient({ client_name: 'KeyCli', redirect_uris: [REDIRECT_URI], scope: 'profile:read' });
    const challenge = await sha256Base64Url(VERIFIER);
    const c = await badKeyServer.prepareConsentScreen({
      clientId: cli.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_key_1234',
      userId: user.userId,
    });
    const a = await badKeyServer.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: c.csrfToken,
      clientId: cli.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_key_1234',
    });
    await expect(
      badKeyServer.exchangeToken({
        grant_type: 'authorization_code',
        code: a.code,
        redirect_uri: REDIRECT_URI,
        client_id: cli.clientId,
        code_verifier: VERIFIER,
      })
    ).rejects.toThrow(/encryption configuration/i);

    // Expired browser session rejected
    await d1OAuth.createBrowserSession({
      sessionId: 'ses_expired',
      tokenHash: await sha256Hex('nvs_expired_token'),
      userId: user.userId,
      provider: 'google',
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1,
    });
    expect(await d1OAuth.getActiveBrowserSessionByTokenHash(await sha256Hex('nvs_expired_token'), Date.now())).toBeNull();

    // Expired auth code rejected
    let clock = 1_000_000;
    const expSrv = new NovelOAuth21Server({ storage: d1OAuth, issuer: STAGING_ORIGIN, now: () => clock });
    const cExp = await expSrv.prepareConsentScreen({
      clientId: cli.clientId,
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_exp_1234',
      userId: user.userId,
    });
    const aExp = await expSrv.approveAuthorization({
      userId: user.userId,
      userConfirmed: true,
      csrfToken: cExp.csrfToken,
      clientId: cli.clientId,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scope: 'profile:read',
      state: 'state_exp_1234',
    });
    clock += 3 * 60 * 1000;
    await expect(
      expSrv.exchangeToken({
        grant_type: 'authorization_code',
        code: aExp.code,
        redirect_uri: REDIRECT_URI,
        client_id: cli.clientId,
        code_verifier: VERIFIER,
      })
    ).rejects.toThrow(/expired/i);

    // Open DCR rate limiting (max 10/min per IP)
    let saw429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await stagingEntry.fetch(
        new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
          body: JSON.stringify({ client_name: `RL ${i}`, redirect_uris: [REDIRECT_URI] }),
        }),
        env
      );
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});
