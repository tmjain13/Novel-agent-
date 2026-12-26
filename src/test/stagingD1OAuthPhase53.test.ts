import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { sha256Base64Url } from '../../worker/oauth/oauthStorage.ts';
import { createPlatformWorkerHandler } from '../../worker/platformWorker.ts';
import stagingEntry from '../../worker/stagingEntry.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const STAGING_ORIGIN = 'https://novel-agent-mcp-staging.example.workers.dev';
const VERIFIER = 'staging_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';

const openDbs: LocalSqliteD1[] = [];
function createTestDb(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('Phase 5.3 — Cloudflare Staging Readiness & Durable D1 OAuth 2.1 (Local SQLite/D1)', () => {
  it('staging config is isolated from production, keeps remote writes disabled, removes unused KV, and invents zero IDs', () => {
    const stagingRaw = readFileSync(resolve('wrangler.staging.jsonc'), 'utf8');
    const prodRaw = readFileSync(resolve('wrangler.jsonc'), 'utf8');
    const schemaRaw = readFileSync(resolve('worker/db/schema.sql'), 'utf8');

    expect(stagingRaw).toContain('"name": "novel-agent-mcp-staging"');
    expect(stagingRaw).toContain('"main": "worker/stagingEntry.ts"');
    expect(stagingRaw).toContain('"ENABLE_REMOTE_WRITES": "false"');
    expect(stagingRaw).toContain('<PROVISIONED_STAGING_D1_DATABASE_ID>');
    expect(stagingRaw).not.toContain('MCP_KV');
    expect(stagingRaw).not.toContain('kv_namespaces');
    expect(stagingRaw).not.toContain('worker/mcpWorker.ts');

    expect(prodRaw).toContain('"main": "worker/mcpWorker.ts"');
    expect(prodRaw).toContain('"ENABLE_REMOTE_WRITES": "false"');

    for (const table of [
      'oauth_access_tokens',
      'used_refresh_hashes',
      'oauth_csrf_tokens',
      'rate_limits',
      'refresh_token_families',
      'oauth_authorization_codes',
      'oauth_clients',
      'oauth_sessions',
      'oidc_nonces',
      'used_id_tokens',
      'revoked_families',
      'audit_metadata',
    ]) {
      expect(schemaRaw).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(schemaRaw).toContain('encrypted_refresh_meta TEXT');
  });

  it('stagingEntry fails closed with HTTP 503 when D1 binding is missing', async () => {
    const healthRes = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/health`), {});
    expect(healthRes.status).toBe(503);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody.status).toBe('misconfigured_missing_d1');
    expect(healthBody.d1Configured).toBe(false);
    expect(healthBody.remoteWritesEnabled).toBe(false);

    const apiRes = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`), {});
    expect(apiRes.status).toBe(503);
    const apiBody = (await apiRes.json()) as Record<string, unknown>;
    expect(apiBody.error).toBe('staging_storage_unavailable');
  });

  it('stagingEntry /health reports configured bindings safely without exposing secrets or unused KV', async () => {
    const db = createTestDb();
    const res = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/health`), {
      DB: db,
      TOKEN_ENCRYPTION_KEY: btoa('0123456789abcdef0123456789abcdef'),
      GOOGLE_OAUTH_CLIENT_ID: 'staging-client.apps.googleusercontent.com',
      ENABLE_REMOTE_WRITES: 'false',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      service: 'novel-agent-mcp-staging',
      environment: 'staging',
      status: 'ok',
      d1Configured: true,
      googleOAuthConfigured: true,
      tokenEncryptionConfigured: true,
      remoteWritesEnabled: false,
    });
  });

  it('executes full durable D1 OAuth 2.1 + ChatGPT form-urlencoded flow across fresh Worker isolates', async () => {
    const db = createTestDb();
    const identity = new D1IdentityStore(db);
    const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'google-sub-staging-001',
      email: 'reader@example.com',
      emailVerified: true,
      displayName: 'Staging Reader',
      issuer: 'https://accounts.google.com',
      audience: 'staging-client.apps.googleusercontent.com',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 3600_000,
    });

    const env = {
      DB: db,
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: 'https://novaka.pages.dev',
      TOKEN_ENCRYPTION_KEY: btoa('0123456789abcdef0123456789abcdef'),
      ENABLE_REMOTE_WRITES: 'false',
      RESOLVE_AUTHENTICATED_USER: async (req: Request) =>
        req.headers.get('X-Test-Session') === 'valid-session' ? user.userId : null,
    };

    // 1. Metadata discovery (RFC 9728 + RFC 8414)
    const prmRes = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/.well-known/oauth-protected-resource`), env);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe(`${STAGING_ORIGIN}/v2/mcp`);
    expect(prm.authorization_servers).toEqual([STAGING_ORIGIN]);

    // 2. Dynamic Client Registration
    const dcrRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'ChatGPT <script>alert(1)</script>',
          client_uri: 'https://chatgpt.com',
          redirect_uris: [REDIRECT_URI],
          scope: 'profile:read capabilities:discover tasks:read',
        }),
      }),
      env
    );
    expect(dcrRes.status).toBe(201);
    const dcr = (await dcrRes.json()) as { client_id: string };
    const challenge = await sha256Base64Url(VERIFIER);

    const authUrl = new URL(`${STAGING_ORIGIN}/v2/oauth/authorize`);
    authUrl.searchParams.set('client_id', dcr.client_id);
    authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('scope', 'profile:read capabilities:discover');
    authUrl.searchParams.set('state', 'state_staging_12345');
    authUrl.searchParams.set('resource', `${STAGING_ORIGIN}/v2/mcp`);

    // 3. Unauthenticated GET /v2/oauth/authorize fails closed 401 (never trusts query user_id)
    authUrl.searchParams.set('user_id', user.userId);
    const unauthGet = await stagingEntry.fetch(new Request(authUrl.toString()), env);
    expect(unauthGet.status).toBe(401);

    // 4. Authenticated HTML consent screen escapes client name & sets anti-clickjacking headers
    const htmlRes = await stagingEntry.fetch(
      new Request(authUrl.toString(), {
        headers: { Accept: 'text/html', 'X-Test-Session': 'valid-session' },
      }),
      env
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('X-Frame-Options')).toBe('DENY');
    expect(htmlRes.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const html = await htmlRes.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    const csrfMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    expect(csrfMatch?.[1]).toBeTruthy();
    const csrfToken = csrfMatch![1];

    // 5. Bad CSRF rejected with 403
    const badCsrfRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-Session': 'valid-session' },
        body: JSON.stringify({
          csrf_token: 'csrf_forged_token',
          decision: 'approve',
          client_id: dcr.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_staging_12345',
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }),
      }),
      env
    );
    expect(badCsrfRes.status).toBe(403);

    // 6. Form POST denial redirects cleanly with error=access_denied
    const denyRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Test-Session': 'valid-session',
        },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          decision: 'deny',
          client_id: dcr.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_staging_12345',
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }).toString(),
      }),
      env
    );
    expect(denyRes.status).toBe(302);
    expect(denyRes.headers.get('Location')).toBe(`${REDIRECT_URI}?error=access_denied&state=state_staging_12345`);

    // 7. Reusing consumed CSRF token fails closed 403 (single-use in D1!)
    const reusedCsrf = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-Session': 'valid-session' },
        body: JSON.stringify({
          csrf_token: csrfToken,
          decision: 'approve',
          client_id: dcr.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_staging_12345',
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }),
      }),
      env
    );
    expect(reusedCsrf.status).toBe(403);

    // 8. Fresh consent JSON -> Approve via HTML form POST -> 302 with code
    const consentJsonRes = await stagingEntry.fetch(
      new Request(`${authUrl.toString()}&format=json`, {
        headers: { Accept: 'application/json', 'X-Test-Session': 'valid-session' },
      }),
      env
    );
    expect(consentJsonRes.status).toBe(200);
    const consentJson = (await consentJsonRes.json()) as { csrfToken: string };

    const approveRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Test-Session': 'valid-session',
        },
        body: new URLSearchParams({
          csrf_token: consentJson.csrfToken,
          decision: 'approve',
          client_id: dcr.client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover',
          state: 'state_staging_12345',
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }).toString(),
      }),
      env
    );
    expect(approveRes.status).toBe(302);
    const redirectLocation = new URL(approveRes.headers.get('Location')!);
    const authCode = redirectLocation.searchParams.get('code')!;
    expect(authCode.startsWith('nvc_code_')).toBe(true);

    // 9. Exchange via application/x-www-form-urlencoded (real ChatGPT/Claude RFC 6749 wire format!)
    const tokenRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          redirect_uri: REDIRECT_URI,
          client_id: dcr.client_id,
          code_verifier: VERIFIER,
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }).toString(),
      }),
      env
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; token_type: string };
    expect(tokens.token_type).toBe('Bearer');

    // Confirm raw tokens are NEVER stored in SQLite tables!
    const dump = JSON.stringify([
      db.allRows('oauth_authorization_codes'),
      db.allRows('oauth_access_tokens'),
      db.allRows('refresh_token_families'),
      db.allRows('audit_metadata'),
    ]);
    expect(dump).not.toContain(authCode);
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);

    // 10. Real /v2/mcp acceptance calls using a fresh isolate handler backed by same SQLite DB
    const isolatedHandler = createPlatformWorkerHandler();
    const isolateEnv = {
      ...env,
      IDENTITY_STORE: new D1IdentityStore(db),
      OAUTH_STORAGE: new D1OAuthStorage(db),
    };

    const callMcp = (token: string, body: Record<string, unknown>) =>
      isolatedHandler(
        new Request(`${STAGING_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        isolateEnv
      );

    expect(
      (await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).status
    ).toBe(200);

    const listRes = await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listBody.result.tools.map((t) => t.name)).toEqual([
      'novel.profile.get',
      'novel.capabilities.list',
      'novel.website.headers_status',
    ]);

    const capRes = await callMcp(tokens.access_token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'novel.capabilities.list', arguments: {} },
    });
    expect(capRes.status).toBe(200);
    expect(
      ((await capRes.json()) as { result: { structuredContent: { data: { remoteWritesEnabled: boolean } } } }).result
        .structuredContent.data.remoteWritesEnabled
    ).toBe(false);

    const profRes = await callMcp(tokens.access_token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'novel.profile.get', arguments: {} },
    });
    expect(profRes.status).toBe(200);
    expect(
      ((await profRes.json()) as { result: { structuredContent: { data: { userId: string } } } }).result.structuredContent
        .data.userId
    ).toBe(user.userId);

    // 11. Negative security matrix
    const noToken = await callMcp('', { jsonrpc: '2.0', id: 5, method: 'tools/list' });
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get('WWW-Authenticate')).toContain('/.well-known/oauth-protected-resource');
    expect((await callMcp('nvc_at_forged_invalid', { jsonrpc: '2.0', id: 6, method: 'tools/list' })).status).toBe(401);
    expect(
      (await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'novel.profile.get', arguments: { userId: 'usr_attacker' } } })).status
    ).toBe(400);
    expect(
      (await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'novel.tasks.list', arguments: {} } })).status
    ).toBe(403);
    expect(
      (await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'shell.exec', arguments: {} } })).status
    ).toBe(403);

    // 12. Refresh token rotation & durable reuse detection across fresh D1OAuthStorage instances
    const rotateRes = await isolatedHandler(
      new Request(`${STAGING_ORIGIN}/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: dcr.client_id,
        }).toString(),
      }),
      isolateEnv
    );
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { access_token: string; refresh_token: string };
    expect((await callMcp(tokens.access_token, { jsonrpc: '2.0', id: 10, method: 'tools/list' })).status).toBe(401);
    expect((await callMcp(rotated.access_token, { jsonrpc: '2.0', id: 11, method: 'tools/list' })).status).toBe(200);

    // Replaying old refresh token revokes the entire family!
    const replayRes = await isolatedHandler(
      new Request(`${STAGING_ORIGIN}/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: dcr.client_id,
        }).toString(),
      }),
      isolateEnv
    );
    expect(replayRes.status).toBe(401);
    expect((await callMcp(rotated.access_token, { jsonrpc: '2.0', id: 12, method: 'tools/list' })).status).toBe(401);
  });

  it('supports durable atomic CSRF, form-urlencoded revocation, D1 rate limiting, and parameterized queries', async () => {
    const db = createTestDb();
    const storage1 = new D1OAuthStorage(db);
    const storage2 = new D1OAuthStorage(db);
    const now = Date.now();

    await storage1.saveCsrfToken('csrf_abc_123', 'usr_1', now + 60_000);
    expect(await storage2.consumeCsrfToken('csrf_abc_123', 'usr_wrong', now)).toBe(false);
    expect(await storage2.consumeCsrfToken('csrf_abc_123', 'usr_1', now)).toBe(true);
    expect(await storage1.consumeCsrfToken('csrf_abc_123', 'usr_1', now)).toBe(false);

    await storage1.saveCsrfToken('csrf_expired', 'usr_1', now - 1);
    expect(await storage2.consumeCsrfToken('csrf_expired', 'usr_1', now)).toBe(false);

    expect(await storage1.checkRateLimit('rl:usr_1', 2, 60_000, now)).toBe(true);
    expect(await storage2.checkRateLimit('rl:usr_1', 2, 60_000, now)).toBe(true);
    expect(await storage1.checkRateLimit('rl:usr_1', 2, 60_000, now)).toBe(false);

    const identity = new D1IdentityStore(db);
    const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'google-sub-revoke-002',
      email: 'revoke@example.com',
      emailVerified: true,
      displayName: 'Revoke User',
      issuer: 'https://accounts.google.com',
      audience: 'staging-client.apps.googleusercontent.com',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 3600_000,
    });
    const env = {
      DB: db,
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ENABLE_REMOTE_WRITES: 'false',
      RESOLVE_AUTHENTICATED_USER: async () => user.userId,
    };

    const reg = (await (
      await stagingEntry.fetch(
        new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Claude Test', redirect_uris: [REDIRECT_URI], scope: 'profile:read' }),
        }),
        env
      )
    ).json()) as { client_id: string };

    const challenge = await sha256Base64Url(VERIFIER);
    const cRes = (await (
      await stagingEntry.fetch(
        new Request(
          `${STAGING_ORIGIN}/v2/oauth/authorize?format=json&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=profile:read&state=state_rev_1234`,
          { headers: { Accept: 'application/json' } }
        ),
        env
      )
    ).json()) as { csrfToken: string };

    const aRes = (await (
      await stagingEntry.fetch(
        new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            csrf_token: cRes.csrfToken,
            userConfirmed: true,
            client_id: reg.client_id,
            redirect_uri: REDIRECT_URI,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            scope: 'profile:read',
            state: 'state_rev_1234',
          }),
        }),
        env
      )
    ).json()) as { code: string };

    const tRes = (await (
      await stagingEntry.fetch(
        new Request(`${STAGING_ORIGIN}/v2/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: aRes.code,
            redirect_uri: REDIRECT_URI,
            client_id: reg.client_id,
            code_verifier: VERIFIER,
          }).toString(),
        }),
        env
      )
    ).json()) as { access_token: string };

    const revokeRes = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tRes.access_token }).toString(),
      }),
      env
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: true });

    const afterRevoke = await stagingEntry.fetch(
      new Request(`${STAGING_ORIGIN}/v2/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tRes.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env
    );
    expect(afterRevoke.status).toBe(401);

    for (const q of db.queries) {
      expect(q).not.toContain(tRes.access_token);
      expect(q).not.toContain(aRes.code);
      expect(q).not.toContain('revoke@example.com');
    }
  });
});
