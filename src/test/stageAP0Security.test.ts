import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1IdentityStore } from '../../worker/identity/identityStore.ts';
import {
  BoundedMemoryRateLimiter,
  RemoteMcpPlatformServer,
  sanitizeAuditAction,
  sanitizeRequestId,
} from '../../worker/mcp/remoteMcpPlatform.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { NovelOAuth21Server } from '../../worker/oauth/oauthServer.ts';
import { sha256Base64Url } from '../../worker/oauth/oauthStorage.ts';
import { createPlatformWorkerHandler } from '../../worker/platformWorker.ts';
import {
  isAllowedProxyPath,
  proxyToStagingWorker,
  validateUpstreamOrigin,
} from '../../worker/sameOriginProxy.ts';
import stagingEntry from '../../worker/stagingEntry.ts';
import { isCrossSiteOriginPair } from '../services/identity/authService.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';

const PAGES_ORIGIN = 'https://novaka.pages.dev';
const WORKER_ORIGIN = 'https://novel-agent-mcp-staging.example.workers.dev';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const PKCE_VERIFIER = 'stage_a_pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz';

const openDbs: LocalSqliteD1[] = [];
function openDb(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

async function issueValidToken(
  oauth: NovelOAuth21Server,
  identity: D1IdentityStore,
  subject: string,
  scope = 'profile:read capabilities:discover'
) {
  const now = Date.now();
  const { user } = await identity.findOrCreateUserFromVerifiedIdentity({
    provider: 'google',
    providerSubject: subject,
    issuer: 'https://accounts.google.com',
    audience: 'stagea-client.apps.googleusercontent.com',
    email: `${subject}@example.com`,
    emailVerified: true,
    displayName: 'Stage A Author',
    issuedAt: now - 1000,
    expiresAt: now + 300_000,
  });
  const client = await oauth.registerClient({
    client_name: 'Stage A Client',
    redirect_uris: [REDIRECT_URI],
    scope,
  });
  const challenge = await sha256Base64Url(PKCE_VERIFIER);
  const consent = await oauth.prepareConsentScreen({
    clientId: client.clientId,
    redirectUri: REDIRECT_URI,
    responseType: 'code',
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    scope,
    state: 'stage_a_state_1234',
    userId: user.userId,
  });
  const authz = await oauth.approveAuthorization({
    userId: user.userId,
    userConfirmed: true,
    csrfToken: consent.csrfToken,
    clientId: client.clientId,
    redirectUri: REDIRECT_URI,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    scope,
    state: 'stage_a_state_1234',
  });
  const tokens = await oauth.exchangeToken({
    grant_type: 'authorization_code',
    code: authz.code,
    redirect_uri: REDIRECT_URI,
    client_id: client.clientId,
    code_verifier: PKCE_VERIFIER,
  });
  return { user, client, tokens };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

describe('Stage A — P0 Fix 1: Same-Origin Proxy Architecture & Security Boundaries', () => {
  it('fails closed (503) when unconfigured and strictly validates upstream origins and allowed paths', async () => {
    const res = await proxyToStagingWorker(new Request(`${PAGES_ORIGIN}/v2/identity/session`), {});
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('same_origin_proxy_unconfigured');

    // Upstream origin validation blocks HTTP, loopback, creds, path/query/fragment, and self-loop
    expect(validateUpstreamOrigin('http://insecure.workers.dev', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://127.0.0.1:8787', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://localhost:8787', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://user:pass@staging.workers.dev', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://staging.workers.dev/sub', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://staging.workers.dev?a=1', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://novaka.pages.dev', PAGES_ORIGIN)).toBeNull();
    expect(validateUpstreamOrigin('https://novel-agent-mcp-staging.example.workers.dev/', PAGES_ORIGIN)).toBe(
      WORKER_ORIGIN
    );

    // Path allowlist blocks arbitrary routes and traversal
    expect(isAllowedProxyPath('/v2/identity/session')).toBe(true);
    expect(isAllowedProxyPath('/v2/mcp')).toBe(true);
    expect(isAllowedProxyPath('/.well-known/oauth-protected-resource')).toBe(true);
    expect(isAllowedProxyPath('/.well-known/oauth-authorization-server')).toBe(true);
    expect(isAllowedProxyPath('/v2/../secret')).toBe(false);
    expect(isAllowedProxyPath('/v2/%2e%2e/secret')).toBe(false);
    expect(isAllowedProxyPath('/v2/foo%2fbar')).toBe(false);
    expect(isAllowedProxyPath('/v2/foo//bar')).toBe(false);
    expect(isAllowedProxyPath('/api/other')).toBe(false);
    expect(isAllowedProxyPath('/.well-known/other')).toBe(false);

    // Disallowed method -> 405 + Allow
    const delRes = await proxyToStagingWorker(new Request(`${PAGES_ORIGIN}/v2/mcp`, { method: 'DELETE' }), {
      AUTH_WORKER_ORIGIN: WORKER_ORIGIN,
    });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('Allow')).toContain('POST');

    // Disallowed cross-origin POST -> 403
    const csrfRes = await proxyToStagingWorker(
      new Request(`${PAGES_ORIGIN}/v2/identity/logout`, {
        method: 'POST',
        headers: { Origin: 'https://evil.attacker.example' },
      }),
      { AUTH_WORKER_ORIGIN: WORKER_ORIGIN }
    );
    expect(csrfRes.status).toBe(403);
  });

  it('proxies via Service Binding, preserves host-only HttpOnly; Secure; SameSite=Lax cookies, strips unsafe cookie overrides, and passes 302 redirects manually', async () => {
    let capturedReq: Request | null = null;
    const binding = {
      fetch: async (req: Request) => {
        capturedReq = req;
        if (new URL(req.url).pathname === '/v2/oauth/authorize') {
          return new Response(null, {
            status: 302,
            headers: {
              Location: 'https://chatgpt.com/connector_platform_oauth_redirect?code=abc&state=xyz',
            },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'novel_session=nvs_tok123; Path=/; Domain=evil.test; HttpOnly; Secure; SameSite=None',
          },
        });
      },
    };

    const res = await proxyToStagingWorker(
      new Request(`${PAGES_ORIGIN}/v2/identity/session`, {
        method: 'GET',
        headers: {
          Cookie: 'novel_session=nvs_in',
          'X-Request-Id': 'corr-123',
          'X-Unlisted-Secret': 'must-not-forward',
        },
      }),
      { NOVEL_AUTH_WORKER: binding }
    );
    expect(res.status).toBe(200);
    expect(capturedReq!.headers.get('Cookie')).toBe('novel_session=nvs_in');
    expect(capturedReq!.headers.get('X-Unlisted-Secret')).toBeNull();
    expect(capturedReq!.headers.get('X-Forwarded-Host')).toBe('novaka.pages.dev');
    expect(capturedReq!.headers.get('X-Forwarded-Proto')).toBe('https');
    expect(capturedReq!.redirect).toBe('manual');

    // Cookie stays HttpOnly, Secure, SameSite=Lax, and host-only (Domain & SameSite=None stripped)
    const setCookie = res.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toMatch(/SameSite=None/i);
    expect(setCookie).not.toMatch(/Domain=/i);

    // 302 redirect is returned directly without server-side following
    const redir = await proxyToStagingWorker(
      new Request(`${PAGES_ORIGIN}/v2/oauth/authorize`, { method: 'GET' }),
      { NOVEL_AUTH_WORKER: binding }
    );
    expect(redir.status).toBe(302);
    expect(redir.headers.get('Location')).toContain('chatgpt.com');
  });

  it('prevents Pages Functions from intercepting static assets and prevents SW from caching /v2/* or /_routes.json', () => {
    const routes = JSON.parse(readFileSync(resolve('public/_routes.json'), 'utf8')) as {
      version: number;
      include: string[];
    };
    expect(routes.version).toBe(1);
    expect(routes.include).toEqual([
      '/v2/*',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/v2/mcp',
      '/.well-known/oauth-authorization-server',
    ]);

    const sw = readFileSync(resolve('public/sw.js'), 'utf8');
    expect(sw).toContain("url.pathname.startsWith('/v2/')");
    expect(sw).toContain("url.pathname.startsWith('/.well-known/')");

    const viteCfg = readFileSync(resolve('vite.config.ts'), 'utf8');
    expect(viteCfg).toContain("rel !== '/_routes.json'");
  });
});

describe('Stage A — P0 Fix 2: Unauthenticated MCP D1 Write Protection', () => {
  it('bounds memory keys in BoundedMemoryRateLimiter and sanitizes audit actions & request IDs', () => {
    const limiter = new BoundedMemoryRateLimiter({
      maxKeys: 3,
      windowMs: 60_000,
      maxPerBucket: 2,
      maxGlobal: 100,
    });
    const now = 1_000_000;
    expect(limiter.check('k1', now).allowed).toBe(true);
    expect(limiter.check('k2', now).allowed).toBe(true);
    expect(limiter.check('k3', now).allowed).toBe(true);
    // Overflow keys fold into fixed __overflow__ bucket (bounded map size <= maxKeys + 1)
    expect(limiter.check('k4', now).allowed).toBe(true);
    expect(limiter.check('k5', now).allowed).toBe(true);
    expect(limiter.check('k6', now).allowed).toBe(false);
    expect(limiter.getTrackedKeyCount()).toBeLessThanOrEqual(4);

    expect(sanitizeAuditAction('tools/call\r\n<script>' + 'x'.repeat(200)).length).toBeLessThanOrEqual(64);
    expect(sanitizeAuditAction('tools/call\r\n<script>')).not.toContain('\n');
    expect(sanitizeRequestId('bad\r\nid with spaces').startsWith('req_')).toBe(true);
    expect(sanitizeRequestId('valid_req-1.2')).toBe('valid_req-1.2');
  });

  it('prevents D1 audit_metadata write amplification under missing, malformed, invalid, expired, wrong-audience, repeated, and concurrent attacks', async () => {
    const db = openDb();
    const identity = new D1IdentityStore(db);
    const oauthStorage = new D1OAuthStorage(db);
    let clock = 10_000_000;

    const oauth = new NovelOAuth21Server({
      storage: oauthStorage,
      issuer: WORKER_ORIGIN,
      now: () => clock,
    });
    const mcp = new RemoteMcpPlatformServer({
      oauth,
      storage: oauthStorage,
      identityStore: identity,
      enableRemoteWrites: false,
      unauthRateLimitPerBucket: 15,
      unauthGlobalLimitPerWindow: 200,
      unauthAuditIntervalMs: 60_000,
      maxUnauthAuditWritesPerWindow: 1,
      now: () => clock,
    });

    const { user, tokens } = await issueValidToken(oauth, identity, 'sub_stage_a_valid');
    const initialAuditCount = db.countRows('audit_metadata');

    // 1. Missing Authorization header
    const missing = await mcp.handleJsonRpc({
      bearerToken: '',
      request: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      clientBucketKey: 'bucket_a',
    });
    expect(missing.httpStatus).toBe(401);

    // 2. Malformed bearer token
    const malformed = await mcp.handleJsonRpc({
      bearerToken: 'bad tok!',
      request: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      clientBucketKey: 'bucket_a',
    });
    expect(malformed.httpStatus).toBe(401);

    // 3. Invalid bearer token (well-formed but unknown)
    const bogusToken = 'nvc_at_bogus_secret_token_never_store_in_audit';
    const invalid = await mcp.handleJsonRpc({
      bearerToken: bogusToken,
      request: { jsonrpc: '2.0', id: 3, method: 'tools/list\r\n' + 'z'.repeat(300) },
      clientBucketKey: 'bucket_a',
    });
    expect(invalid.httpStatus).toBe(401);

    // 4. Wrong audience with valid token
    const wrongAud = await mcp.handleJsonRpc({
      bearerToken: tokens.access_token,
      expectedAudience: 'https://other-service.example/mcp',
      request: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      clientBucketKey: 'bucket_a',
    });
    expect(wrongAud.httpStatus).toBe(403);

    // 5. Flood of 120 repeated + 50 concurrent unauthenticated requests across rotating buckets
    for (let i = 0; i < 120; i++) {
      await mcp.handleJsonRpc({
        bearerToken: `nvc_at_attacker_spam_token_${String(i).padStart(8, '0')}`,
        request: { jsonrpc: '2.0', id: i, method: 'tools/list' },
        clientBucketKey: `attacker_${i}`,
      });
    }
    const concurrentRes = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        mcp.handleJsonRpc({
          bearerToken: `nvc_at_concurrent_probe_${String(i).padStart(8, '0')}`,
          request: { jsonrpc: '2.0', id: i, method: 'tools/list' },
          clientBucketKey: 'same_burst_bucket',
        })
      )
    );
    expect(concurrentRes.some((r) => r.httpStatus === 429)).toBe(true);

    // KEY INVARIANT: 174 adversarial unauthenticated requests wrote AT MOST 1 sampled audit row!
    const afterSpamAuditCount = db.countRows('audit_metadata');
    expect(afterSpamAuditCount - initialAuditCount).toBeLessThanOrEqual(1);

    // Telemetry accurately counted rejections in RAM with zero secrets
    const telemetry = mcp.getUnauthRejectionTelemetry();
    expect(telemetry.totalRejected).toBeGreaterThanOrEqual(120);
    expect(telemetry.sampledAuditWrites).toBe(1);

    // Audit metadata contains zero raw bearer tokens, zero raw IPs, bounded sanitized action
    const auditDump = JSON.stringify(db.allRows('audit_metadata'));
    expect(auditDump).not.toContain(bogusToken);
    expect(auditDump).not.toContain('attacker_spam_token');
    expect(auditDump).not.toContain('z'.repeat(100));

    // 6. Expired token (advance clock past 15-min access token expiry)
    clock += 16 * 60 * 1000;
    const expired = await mcp.handleJsonRpc({
      bearerToken: tokens.access_token,
      request: { jsonrpc: '2.0', id: 99, method: 'tools/list' },
      clientBucketKey: 'bucket_expired',
    });
    expect(expired.httpStatus).toBe(401);

    // 7. Authenticated valid request still succeeds and IS audited
    const fresh = await issueValidToken(oauth, identity, 'sub_stage_a_valid_2');
    const okRes = await mcp.handleJsonRpc({
      bearerToken: fresh.tokens.access_token,
      request: { jsonrpc: '2.0', id: 100, method: 'tools/list' },
      clientBucketKey: 'bucket_valid',
    });
    expect(okRes.httpStatus).toBe(200);
    const userAudits = await oauthStorage.listAuditForUser(fresh.user.userId);
    expect(userAudits.some((a) => a.action === 'mcp:tools/list' && a.outcome === 'completed')).toBe(true);
    expect(JSON.stringify(userAudits)).not.toContain(fresh.tokens.access_token);
    expect(user.userId).not.toBe(fresh.user.userId);
  });

  it('fast-rejects missing Authorization header in platformWorker without touching D1 audit_metadata or rate_limits, and hashes rate-limit IP keys', async () => {
    const db = openDb();
    const handler = createPlatformWorkerHandler();
    const env = {
      IDENTITY_STORE: new D1IdentityStore(db),
      OAUTH_STORAGE: new D1OAuthStorage(db),
      ISSUER_ORIGIN: WORKER_ORIGIN,
      ALLOWED_ORIGINS: PAGES_ORIGIN,
      ENABLE_REMOTE_WRITES: 'false',
    };

    const rawIp = '198.51.100.42';
    // 65 missing-token requests -> 401 then 429, ZERO D1 audit rows, ZERO D1 rate_limits rows!
    const statuses: number[] = [];
    for (let i = 0; i < 65; i++) {
      const res = await handler(
        new Request(`${WORKER_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': rawIp,
            'X-Request-Id': `stage-a-probe-${i}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' }),
        }),
        env
      );
      statuses.push(res.status);
    }
    expect(statuses[0]).toBe(401);
    expect(statuses.includes(429)).toBe(true);
    expect(db.countRows('audit_metadata')).toBe(0);
    expect(db.countRows('rate_limits')).toBe(0);

    // Nonce endpoint uses D1 rate limit, but MUST hash client IP (never persist raw IP)
    await handler(
      new Request(`${WORKER_ORIGIN}/v2/identity/nonce`, {
        headers: { 'CF-Connecting-IP': rawIp },
      }),
      env
    );
    expect(JSON.stringify(db.allRows('rate_limits'))).not.toContain(rawIp);

    // Cross-origin POST /v2/oauth/authorize rejected with 403
    const crossAuthz = await handler(
      new Request(`${WORKER_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: { Origin: 'https://evil.attacker.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env
    );
    expect(crossAuthz.status).toBe(403);
  });
});

describe('Stage A — P0 Fix 3 & 4: GIS CSP & Staging Config Safety', () => {
  it('allows exact least-privilege Google Identity Services CSP sources without unsafe-eval or wildcards', () => {
    const headers = readFileSync(resolve('public/_headers'), 'utf8');
    const cspLine = headers
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('Content-Security-Policy:'));
    expect(cspLine).toBeTruthy();

    expect(cspLine).toContain("default-src 'self'");
    expect(cspLine).toContain("script-src 'self' https://accounts.google.com/gsi/client");
    expect(cspLine).toContain("frame-src 'self' https://accounts.google.com/gsi/");
    expect(cspLine).toContain('https://accounts.google.com/gsi/style');
    expect(cspLine).toContain('https://fonts.googleapis.com');
    expect(cspLine).toContain('https://fonts.gstatic.com');
    expect(cspLine).toContain("frame-ancestors 'none'");
    expect(cspLine).toContain("object-src 'none'");
    expect(cspLine).toContain("base-uri 'self'");
    expect(cspLine).toContain("form-action 'self'");
    expect(cspLine).not.toContain('unsafe-eval');
    expect(cspLine).not.toMatch(/\s\*(?:;|$)/);
    expect(headers).toContain('Cross-Origin-Opener-Policy: same-origin-allow-popups');
    expect(headers).toContain('X-Content-Type-Options: nosniff');
  });

  it('keeps staging config strictly isolated, remote writes disabled, and production files untouched', async () => {
    const stagingCfg = readFileSync(resolve('wrangler.staging.jsonc'), 'utf8');
    const prodCfg = readFileSync(resolve('wrangler.jsonc'), 'utf8');

    expect(stagingCfg).toContain('"main": "worker/stagingEntry.ts"');
    expect(stagingCfg).toContain('"ENVIRONMENT": "staging"');
    expect(stagingCfg).toContain('"ENABLE_REMOTE_WRITES": "false"');
    expect(stagingCfg).toContain('<PROVISIONED_STAGING_D1_DATABASE_ID>');
    expect(stagingCfg).not.toContain('worker/mcpWorker.ts');
    expect(stagingCfg).not.toContain('MCP_KV');

    expect(prodCfg).toContain('"main": "worker/mcpWorker.ts"');
    expect(prodCfg).toContain('"ENABLE_REMOTE_WRITES": "false"');

    // Missing D1 binding fails closed (503) with zero RAM fallback
    const noDb = await stagingEntry.fetch(new Request(`${WORKER_ORIGIN}/v2/identity/nonce`), {});
    expect(noDb.status).toBe(503);
    expect(((await noDb.json()) as { error: string }).error).toBe('staging_storage_unavailable');

    // Missing Google client ID fails closed (503) even when D1 is attached
    const db = openDb();
    const noGoogle = await stagingEntry.fetch(
      new Request(`${WORKER_ORIGIN}/v2/identity/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: 'a.b.c', nonce: 'nonce_123' }),
      }),
      { DB: db, ENABLE_REMOTE_WRITES: 'false' }
    );
    expect(noGoogle.status).toBe(503);
    expect(((await noGoogle.json()) as { error: string }).error).toBe('google_oauth_not_configured');
  });
});

describe('Stage A — Conservative Cross-Site Origin Detection (No Homemade PSL)', () => {
  it('classifies multi-label public suffixes, HTTP vs HTTPS, IPs, and invalid origins conservatively', () => {
    // Different workers.dev / pages.dev / co.uk subdomains MUST be cross-site (true)
    expect(isCrossSiteOriginPair('https://a.workers.dev', 'https://b.workers.dev')).toBe(true);
    expect(isCrossSiteOriginPair('https://novaka.pages.dev', 'https://other.pages.dev')).toBe(true);
    expect(isCrossSiteOriginPair('https://app.co.uk', 'https://evil.co.uk')).toBe(true);

    // Same origin is guaranteed same-site (false)
    expect(isCrossSiteOriginPair('https://novaka.pages.dev', 'https://novaka.pages.dev')).toBe(false);

    // Different subdomains of an explicitly declared known same-site custom domain
    expect(
      isCrossSiteOriginPair('https://app.mycustomdomain.example', 'https://auth.mycustomdomain.example', {
        knownSameSiteDomains: ['mycustomdomain.example'],
      })
    ).toBe(false);
    // Without explicit declaration, conservatively warns (true)
    expect(isCrossSiteOriginPair('https://app.mycustomdomain.example', 'https://auth.mycustomdomain.example')).toBe(
      true
    );
    // Does not falsely match suffix-colliding domain (evilmycustomdomain.example)
    expect(
      isCrossSiteOriginPair('https://app.mycustomdomain.example', 'https://evilmycustomdomain.example', {
        knownSameSiteDomains: ['mycustomdomain.example'],
      })
    ).toBe(true);

    // HTTP vs HTTPS is always cross-site (schemeful)
    expect(isCrossSiteOriginPair('http://novaka.pages.dev', 'https://novaka.pages.dev')).toBe(true);
    expect(isCrossSiteOriginPair('http://localhost:3000', 'https://localhost:8787')).toBe(true);

    // Different IP literals are cross-site
    expect(isCrossSiteOriginPair('https://192.0.2.1', 'https://192.0.2.2')).toBe(true);

    // Invalid / missing / non-http(s) origins fail conservatively (true)
    expect(isCrossSiteOriginPair('not-a-url', 'https://novaka.pages.dev')).toBe(true);
    expect(isCrossSiteOriginPair('', 'https://novaka.pages.dev')).toBe(true);
    expect(isCrossSiteOriginPair(null, 'https://novaka.pages.dev')).toBe(true);
    expect(isCrossSiteOriginPair('javascript:alert(1)', 'https://novaka.pages.dev')).toBe(true);
  });
});
