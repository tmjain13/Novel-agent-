import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PRODUCTION_PAGES_ORIGIN,
  createPlatformWorkerHandler,
  isStagingEnvironment,
  normalizeExactOrigin,
  parseAllowedOrigins,
  resolveIssuerOrigin,
} from '../../worker/platformWorker.ts';
import stagingEntry from '../../worker/stagingEntry.ts';
import { onRequest as wellKnownProxy } from '../../functions/.well-known/[[path]].ts';
import { onRequest as v2Proxy } from '../../functions/v2/[[path]].ts';
import { GoogleJwk } from '../../worker/identity/googleOidc.ts';
import { D1IdentityStore, InMemoryIdentityStore } from '../../worker/identity/identityStore.ts';
import { InMemoryOAuthStorage } from '../../worker/oauth/oauthStorage.ts';
import { D1OAuthStorage } from '../../worker/oauth/d1OAuthStorage.ts';
import { createLocalSqliteD1, LocalSqliteD1 } from './helpers/localSqliteD1.ts';
import {
  clearGitHubSessionToken,
  createGitHubConnector,
  setGitHubSessionToken,
} from '../services/connectors/github/githubConnector.ts';
import { PermissionEngine } from '../services/agent/permissionEngine.ts';
import {
  CapabilityAccessMode,
  PermissionDecisionOutcome,
  PermissionLevel,
  POLICY_VERSION,
} from '../services/agent/permissionTypes.ts';
import { resetTaskStoreForTests } from '../services/agent/taskStore.ts';
import { RiskLevel, VerificationStatus } from '../services/agent/contracts.ts';

const openDbs: LocalSqliteD1[] = [];
function openTempSqliteD1(): LocalSqliteD1 {
  const db = createLocalSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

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
  const pubJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as GoogleJwk;
  pubJwk.kid = 'stage_e1_kid_1';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';
  const signIdToken = async (payload: Record<string, unknown>) => {
    const h = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'stage_e1_kid_1' }));
    const p = toBase64Url(JSON.stringify(payload));
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`))
    );
    return `${h}.${p}.${toBase64Url(sig)}`;
  };
  return { fetchJwks: async () => [pubJwk], signIdToken };
}

const STAGING_ORIGIN = 'https://staging-preview.example.test';
const STAGING_ORIGIN_2 = 'https://staging-alt.example.test';
const INTERNAL_URL = new URL('https://novel-agent-internal/.well-known/oauth-authorization-server');
const DIRECT_URL = new URL(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`);
const GOOGLE_CLIENT_ID = 'staging-google-client.apps.googleusercontent.com';
const VALID_ENC_KEY = Buffer.alloc(32, 7).toString('base64');

function makeHandler() {
  return createPlatformWorkerHandler({
    identityStore: new InMemoryIdentityStore(),
    oauthStorage: new InMemoryOAuthStorage(),
  });
}

async function sha256Base64Url(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(digest)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

describe('Stage E1/F — Staging Origin Isolation & Fail-Closed Remediation', () => {
  it('1. rejects missing staging ISSUER_ORIGIN', async () => {
    expect(isStagingEnvironment({ ENVIRONMENT: 'staging' })).toBe(true);
    expect(isStagingEnvironment({ ENVIRONMENT: ' STAGING ' })).toBe(true);
    expect(isStagingEnvironment({ ENVIRONMENT: 'production' })).toBe(false);
    expect(isStagingEnvironment({})).toBe(false);

    expect(
      resolveIssuerOrigin(DIRECT_URL, {
        ENVIRONMENT: 'staging',
        ALLOWED_ORIGINS: STAGING_ORIGIN,
      })
    ).toEqual({
      issuer: null,
      error: 'staging_issuer_origin_required',
      status: 503,
    });

    const handler = makeHandler();
    const res = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`),
      { ENVIRONMENT: 'staging', ALLOWED_ORIGINS: STAGING_ORIGIN }
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe('staging_issuer_origin_required');
  });

  it('2. rejects missing staging ALLOWED_ORIGINS without production fallback', async () => {
    expect(
      parseAllowedOrigins({
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: STAGING_ORIGIN,
      })
    ).toEqual({
      origins: [],
      error: 'staging_allowed_origins_required',
      status: 503,
    });

    const handler = makeHandler();
    const res = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`, {
        headers: { Origin: PRODUCTION_PAGES_ORIGIN },
      }),
      { ENVIRONMENT: 'staging', ISSUER_ORIGIN: STAGING_ORIGIN }
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(((await res.json()) as { error: string }).error).toBe('staging_allowed_origins_required');
  });

  it('3. rejects production origin (novaka.pages.dev) in staging ISSUER_ORIGIN and ALLOWED_ORIGINS', async () => {
    for (const badProd of [
      PRODUCTION_PAGES_ORIGIN,
      `${PRODUCTION_PAGES_ORIGIN}/`,
      'HTTPS://NOVAKA.PAGES.DEV:443',
    ]) {
      expect(
        resolveIssuerOrigin(DIRECT_URL, {
          ENVIRONMENT: 'staging',
          ISSUER_ORIGIN: badProd,
          ALLOWED_ORIGINS: STAGING_ORIGIN,
        })
      ).toEqual({
        issuer: null,
        error: 'staging_production_origin_forbidden',
        status: 503,
      });

      expect(
        parseAllowedOrigins({
          ENVIRONMENT: 'staging',
          ISSUER_ORIGIN: STAGING_ORIGIN,
          ALLOWED_ORIGINS: `${STAGING_ORIGIN}, ${badProd}`,
        })
      ).toEqual({
        origins: [],
        error: 'staging_production_origin_forbidden',
        status: 503,
      });
    }

    const handler = makeHandler();
    const res = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`),
      {
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: PRODUCTION_PAGES_ORIGIN,
        ALLOWED_ORIGINS: STAGING_ORIGIN,
      }
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('staging_production_origin_forbidden');
  });

  it('4. blocks production origin in staging CORS and cross-origin POST requests', async () => {
    const handler = makeHandler();
    const opts = await handler(
      new Request(`${STAGING_ORIGIN}/v2/identity/nonce`, {
        method: 'OPTIONS',
        headers: { Origin: PRODUCTION_PAGES_ORIGIN },
      }),
      {
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: STAGING_ORIGIN,
        ALLOWED_ORIGINS: STAGING_ORIGIN,
      }
    );
    expect(opts.status).toBe(403);
    expect(opts.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const post = await handler(
      new Request(`${STAGING_ORIGIN}/v2/identity/logout`, {
        method: 'POST',
        headers: { Origin: PRODUCTION_PAGES_ORIGIN },
      }),
      {
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: STAGING_ORIGIN,
        ALLOWED_ORIGINS: STAGING_ORIGIN,
      }
    );
    expect(post.status).toBe(403);
    expect(post.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('5. rejects HTTP, wildcard, placeholder, path, query, and credentialed origins in staging', () => {
    const badValues = [
      '<PROVISIONED_STAGING_PAGES_ORIGIN>',
      '*',
      'http://staging-preview.example.test',
      'https://staging-preview.example.test/api',
      'https://staging-preview.example.test?foo=1',
      'https://staging-preview.example.test#frag',
      'https://user:pass@staging-preview.example.test',
      'https://*.example.test',
      'not-a-url',
    ];
    for (const bad of badValues) {
      expect(normalizeExactOrigin(bad, { requireHttps: true })).toBeNull();
      expect(
        resolveIssuerOrigin(DIRECT_URL, {
          ENVIRONMENT: 'staging',
          ISSUER_ORIGIN: bad,
          ALLOWED_ORIGINS: STAGING_ORIGIN,
        }).error
      ).toBe('staging_issuer_origin_invalid');
      expect(
        parseAllowedOrigins({
          ENVIRONMENT: 'staging',
          ISSUER_ORIGIN: STAGING_ORIGIN,
          ALLOWED_ORIGINS: bad,
        }).error
      ).toBe('staging_allowed_origins_invalid');
    }
  });

  it('6. accepts valid staging origin and emits exact OAuth & protected resource metadata URLs', async () => {
    const handler = makeHandler();
    const env = {
      ENVIRONMENT: 'staging',
      ISSUER_ORIGIN: `${STAGING_ORIGIN}/`,
      ALLOWED_ORIGINS: `${STAGING_ORIGIN}/`,
      ENABLE_REMOTE_WRITES: 'false',
    };

    const asRes = await handler(new Request(INTERNAL_URL.toString(), { headers: { Origin: STAGING_ORIGIN } }), env);
    expect(asRes.status).toBe(200);
    expect(asRes.headers.get('Access-Control-Allow-Origin')).toBe(STAGING_ORIGIN);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      revocation_endpoint: string;
    };
    expect(asMeta.issuer).toBe(STAGING_ORIGIN);
    expect(asMeta.authorization_endpoint).toBe(`${STAGING_ORIGIN}/v2/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${STAGING_ORIGIN}/v2/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${STAGING_ORIGIN}/v2/oauth/register`);
    expect(asMeta.revocation_endpoint).toBe(`${STAGING_ORIGIN}/v2/oauth/revoke`);

    const prRes = await handler(
      new Request('https://novel-agent-internal/.well-known/oauth-protected-resource/v2/mcp', {
        headers: { Origin: STAGING_ORIGIN },
      }),
      env
    );
    expect(prRes.status).toBe(200);
    const prMeta = (await prRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prMeta.resource).toBe(`${STAGING_ORIGIN}/v2/mcp`);
    expect(prMeta.authorization_servers).toEqual([STAGING_ORIGIN]);
  });

  it('7. supports multiple explicitly configured HTTPS staging origins', async () => {
    const parsed = parseAllowedOrigins({
      ENVIRONMENT: 'staging',
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: `  ${STAGING_ORIGIN}/ , ${STAGING_ORIGIN_2}:443 , ${STAGING_ORIGIN} `,
    });
    expect(parsed).toEqual({
      origins: [STAGING_ORIGIN, STAGING_ORIGIN_2],
      error: null,
      status: 200,
    });

    const handler = makeHandler();
    const res = await handler(
      new Request(`${STAGING_ORIGIN}/v2/identity/nonce`, {
        method: 'OPTIONS',
        headers: { Origin: STAGING_ORIGIN_2 },
      }),
      {
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: STAGING_ORIGIN,
        ALLOWED_ORIGINS: `${STAGING_ORIGIN}, ${STAGING_ORIGIN_2}`,
      }
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(STAGING_ORIGIN_2);
  });

  it('8. enforces exact-origin matching and rejects Service Binding without explicit ISSUER_ORIGIN', async () => {
    const handler = makeHandler();
    const env = {
      ENVIRONMENT: 'staging',
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: STAGING_ORIGIN,
    };
    for (const spoof of [
      `${STAGING_ORIGIN}.evil.test`,
      `${STAGING_ORIGIN}:8443`,
      STAGING_ORIGIN.replace('https://', 'http://'),
    ]) {
      const res = await handler(
        new Request(`${STAGING_ORIGIN}/v2/identity/nonce`, {
          method: 'OPTIONS',
          headers: { Origin: spoof },
        }),
        env
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }

    const internalStagingMissing = await handler(new Request(INTERNAL_URL.toString()), {
      ENVIRONMENT: 'staging',
      ALLOWED_ORIGINS: STAGING_ORIGIN,
    });
    expect(internalStagingMissing.status).toBe(503);

    const internalNonStagingMissing = await handler(new Request(INTERNAL_URL.toString()), {});
    expect(internalNonStagingMissing.status).toBe(503);
    expect(((await internalNonStagingMissing.json()) as { error: string }).error).toBe('issuer_origin_required');
  });

  it('9. keeps wrangler.staging.jsonc free of production origin, unprovisioned, and remote writes disabled', async () => {
    const cfgUrl = new URL('../../wrangler.staging.jsonc', import.meta.url);
    const raw = readFileSync(fileURLToPath(cfgUrl), 'utf8');
    expect(raw).not.toContain('novaka.pages.dev');
    const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
    const parsed = JSON.parse(stripped) as {
      vars: Record<string, string>;
      d1_databases?: unknown[];
      crons?: unknown;
    };
    expect(parsed.vars.ENVIRONMENT).toBe('staging');
    expect(parsed.vars.ISSUER_ORIGIN).toBe('<PROVISIONED_STAGING_PAGES_ORIGIN>');
    expect(parsed.vars.ALLOWED_ORIGINS).toBe('<PROVISIONED_STAGING_PAGES_ORIGIN>');
    expect(parsed.vars.ENABLE_REMOTE_WRITES).toBe('false');
    expect(parsed.d1_databases).toBeUndefined();
    expect(parsed.crons).toBeUndefined();

    // Literal placeholders must fail closed at runtime with 503
    const handler = makeHandler();
    const res = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`),
      {
        ENVIRONMENT: 'staging',
        ISSUER_ORIGIN: '<PROVISIONED_STAGING_PAGES_ORIGIN>',
        ALLOWED_ORIGINS: '<PROVISIONED_STAGING_PAGES_ORIGIN>',
        ENABLE_REMOTE_WRITES: 'false',
      }
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('staging_issuer_origin_invalid');
  });

  it('10. routes Pages Functions endpoints to JSON (never SPA HTML) and preserves production defaults', async () => {
    const routesUrl = new URL('../../public/_routes.json', import.meta.url);
    const routes = JSON.parse(readFileSync(fileURLToPath(routesUrl), 'utf8')) as {
      include: string[];
      exclude: string[];
    };
    expect(routes.include).toContain('/v2/*');
    expect(routes.include).toContain('/.well-known/oauth-authorization-server');
    expect(routes.include).toContain('/.well-known/oauth-protected-resource');
    expect(routes.include).toContain('/.well-known/oauth-protected-resource/v2/mcp');

    const db = openTempSqliteD1();
    const workerEnv = {
      DB: db,
      ENVIRONMENT: 'staging',
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: STAGING_ORIGIN,
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: VALID_ENC_KEY,
      ENABLE_REMOTE_WRITES: 'false',
    };
    const proxyEnv = {
      ALLOWED_ORIGINS: STAGING_ORIGIN,
      NOVEL_AUTH_WORKER: {
        fetch: (req: Request) => stagingEntry.fetch(req, workerEnv),
      },
    };

    const asRes = await wellKnownProxy({
      request: new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`),
      env: proxyEnv,
    });
    expect(asRes.status).toBe(200);
    expect(asRes.headers.get('Content-Type')).toContain('application/json');

    const prRes = await wellKnownProxy({
      request: new Request(`${STAGING_ORIGIN}/.well-known/oauth-protected-resource/v2/mcp`),
      env: proxyEnv,
    });
    expect(prRes.status).toBe(200);
    expect(prRes.headers.get('Content-Type')).toContain('application/json');

    const nonceRes = await v2Proxy({
      request: new Request(`${STAGING_ORIGIN}/v2/identity/nonce`),
      env: proxyEnv,
    });
    expect(nonceRes.status).toBe(200);
    expect(nonceRes.headers.get('Content-Type')).toContain('application/json');

    const sessionRes = await v2Proxy({
      request: new Request(`${STAGING_ORIGIN}/v2/identity/session`),
      env: proxyEnv,
    });
    expect(sessionRes.status).toBe(401);
    expect(sessionRes.headers.get('Content-Type')).toContain('application/json');

    const healthRes = await stagingEntry.fetch(new Request(`${STAGING_ORIGIN}/health`), workerEnv);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status: string; remoteWritesEnabled: boolean };
    expect(healthJson.status).toBe('ok');
    expect(healthJson.remoteWritesEnabled).toBe(false);

    // Production origin behavior unchanged when ENVIRONMENT is not staging
    expect(parseAllowedOrigins({})).toEqual({
      origins: [PRODUCTION_PAGES_ORIGIN],
      error: null,
      status: 200,
    });
  });
});

describe('End-to-End Local Trial — Discovery, Auth, Read-Only GitHub Task & Write Denial', () => {
  it('completes OAuth/MCP discovery, Google OIDC, PKCE consent, MCP tool discovery, GitHub read-only inspection, and write denials locally', async () => {
    const db = openTempSqliteD1();
    const oidc = await createTestOidcKey();
    const d1Identity = new D1IdentityStore(db);
    const d1OAuth = new D1OAuthStorage(db);
    const handler = createPlatformWorkerHandler({
      identityStore: d1Identity,
      oauthStorage: d1OAuth,
      fetchJwks: oidc.fetchJwks,
    });

    const workerEnv = {
      DB: db,
      ENVIRONMENT: 'staging',
      ISSUER_ORIGIN: STAGING_ORIGIN,
      ALLOWED_ORIGINS: STAGING_ORIGIN,
      GOOGLE_OAUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
      TOKEN_ENCRYPTION_KEY: VALID_ENC_KEY,
      ENABLE_REMOTE_WRITES: 'false',
      IDENTITY_STORE: d1Identity,
      OAUTH_STORAGE: d1OAuth,
    };

    // 1. OAuth & MCP Discovery
    const prMetaRes = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-protected-resource/v2/mcp`),
      workerEnv
    );
    expect(prMetaRes.status).toBe(200);
    const prMeta = (await prMetaRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prMeta.resource).toBe(`${STAGING_ORIGIN}/v2/mcp`);
    expect(prMeta.authorization_servers).toEqual([STAGING_ORIGIN]);

    const asMetaRes = await handler(
      new Request(`${STAGING_ORIGIN}/.well-known/oauth-authorization-server`),
      workerEnv
    );
    expect(asMetaRes.status).toBe(200);

    // 2. Google OIDC Sign-In -> HttpOnly Cookie Session
    const nonceRes = await handler(new Request(`${STAGING_ORIGIN}/v2/identity/nonce`), workerEnv);
    const { nonce } = (await nonceRes.json()) as { nonce: string };
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await oidc.signIdToken({
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub: 'sub_trial_user_1',
      email: 'trial@example.com',
      email_verified: true,
      name: 'Trial Owner',
      nonce,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });

    const loginRes = await handler(
      new Request(`${STAGING_ORIGIN}/v2/identity/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: STAGING_ORIGIN },
        body: JSON.stringify({ idToken, nonce }),
      }),
      workerEnv
    );
    expect(loginRes.status).toBe(200);
    const sessionCookie = (loginRes.headers.get('Set-Cookie') ?? '').split(';')[0];
    expect(sessionCookie).toMatch(/^novel_session=/);

    const resolveSessionUser = async (req: Request) => {
      const sRes = await handler(
        new Request(`${STAGING_ORIGIN}/v2/identity/session`, {
          headers: { Cookie: req.headers.get('Cookie') ?? '' },
        }),
        workerEnv
      );
      if (!sRes.ok) return null;
      const body = (await sRes.json()) as { userId?: string };
      return body.userId ?? null;
    };
    const authedEnv = { ...workerEnv, RESOLVE_AUTHENTICATED_USER: resolveSessionUser };

    // 3. DCR + PKCE Consent + Token Exchange
    const dcrRes = await handler(
      new Request(`${STAGING_ORIGIN}/v2/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: STAGING_ORIGIN },
        body: JSON.stringify({
          client_name: 'External AI Trial Host',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          scope: 'profile:read capabilities:discover tasks:read tasks:submit',
        }),
      }),
      authedEnv
    );
    expect(dcrRes.status).toBe(201);
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    const verifier = 'trial_pkce_verifier_at_least_43_chars_long_123456';
    const challenge = await sha256Base64Url(verifier);
    const authzUrl =
      `${STAGING_ORIGIN}/v2/oauth/authorize?response_type=code` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent('https://chatgpt.com/connector_platform_oauth_redirect')}` +
      `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256` +
      `&scope=${encodeURIComponent('profile:read capabilities:discover tasks:read tasks:submit')}` +
      `&state=trial_state_1234` +
      `&resource=${encodeURIComponent(`${STAGING_ORIGIN}/v2/mcp`)}`;

    const previewRes = await handler(
      new Request(authzUrl, { headers: { Accept: 'text/html', Cookie: sessionCookie } }),
      authedEnv
    );
    expect(previewRes.status).toBe(200);
    const consentHtml = await previewRes.text();
    const csrfToken = consentHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1] ?? '';
    expect(csrfToken).toMatch(/^csrf_/);

    const approveRes = await handler(
      new Request(`${STAGING_ORIGIN}/v2/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: sessionCookie,
          Origin: STAGING_ORIGIN,
        },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          decision: 'approve',
          client_id: clientId,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'profile:read capabilities:discover tasks:read tasks:submit',
          state: 'trial_state_1234',
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }).toString(),
      }),
      authedEnv
    );
    expect(approveRes.status).toBe(302);
    const code = new URL(approveRes.headers.get('Location')!).searchParams.get('code')!;

    const tokRes = await handler(
      new Request(`${STAGING_ORIGIN}/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          client_id: clientId,
          code_verifier: verifier,
          resource: `${STAGING_ORIGIN}/v2/mcp`,
        }).toString(),
      }),
      authedEnv
    );
    expect(tokRes.status).toBe(200);
    const { access_token: accessToken } = (await tokRes.json()) as { access_token: string };

    // 4. MCP Tool Discovery + Remote Write Denial (ENABLE_REMOTE_WRITES=false)
    const mcpCall = (id: number, method: string, params?: Record<string, unknown>) =>
      handler(
        new Request(`${STAGING_ORIGIN}/v2/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
        authedEnv
      );

    const toolsRes = await mcpCall(1, 'tools/list');
    expect(toolsRes.status).toBe(200);
    const toolsBody = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(toolsBody.result.tools.map((t) => t.name)).toContain('novel.capabilities.list');

    const deniedWriteRes = await mcpCall(2, 'tools/call', {
      name: 'novel.tasks.submit_write',
      arguments: { summary: 'Attempt unapproved remote write' },
    });
    expect(deniedWriteRes.status).toBe(403);
    const deniedWrite = (await deniedWriteRes.json()) as { error: { code: number; message: string } };
    expect(deniedWrite.error.message).toMatch(/disabled/i);

    // 5. Read-Only GitHub Connector Operation + Permission Engine Write Denial (mocked GitHub API)
    try {
      setGitHubSessionToken('ghp_trialMockTokenValue1234567890');
      const mockFetch: typeof fetch = async (input) => {
        const u = typeof input === 'string' ? input : input.toString();
        if (u.endsWith('/user')) {
          return new Response(
            JSON.stringify({ login: 'tmjain13', id: 1, html_url: 'https://github.com/tmjain13' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (u.endsWith('/repos/tmjain13/Novel-agent-')) {
          return new Response(
            JSON.stringify({
              full_name: 'tmjain13/Novel-agent-',
              owner: { login: 'tmjain13' },
              name: 'Novel-agent-',
              private: false,
              default_branch: 'main',
              description: 'Novel agent',
              html_url: 'https://github.com/tmjain13/Novel-agent-',
              updated_at: '2026-12-27T05:51:40Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (u.includes('/repos/tmjain13/Novel-agent-/branches')) {
          return new Response(
            JSON.stringify([{ name: 'fix/staging-isolation-ci-hardening', protected: false }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (u.includes('/repos/tmjain13/Novel-agent-/commits')) {
          return new Response(
            JSON.stringify([
              {
                sha: '7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9',
                commit: {
                  message: 'feat(oauth): add support for OAuth authentication transactions',
                  author: { name: 'tmjain13', date: '2026-12-27T05:51:40Z' },
                },
                html_url: 'https://github.com/tmjain13/Novel-agent-/commit/7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('Not Found', { status: 404 });
      };

      const gh = createGitHubConnector({
        allowedRepos: ['tmjain13/Novel-agent-'],
        fetchImpl: mockFetch,
      });
      const connectStatus = await gh.connect();
      expect(connectStatus.healthy).toBe(true);

      const readGrant = {
        decision: PermissionDecisionOutcome.Allow,
        reason: 'Approved read-only repository inspection',
        matchedGrant: null,
        requiredPermission: PermissionLevel.Read,
        requestedCapability: 'github.repo.get_repository',
        riskLevel: RiskLevel.Low,
        expiresAt: Date.now() + 60_000,
        approvalReference: null,
        policyVersion: POLICY_VERSION,
      };
      const controller = new AbortController();

      const repoExec = await gh.execute({
        taskId: 'trial_task_1',
        stepId: 'step_repo',
        userId: 'sub_trial_user_1',
        clientId,
        capabilityId: 'github.repo.get_repository',
        operation: 'get_repository',
        resource: 'repo:tmjain13/Novel-agent-',
        input: { owner: 'tmjain13', repo: 'Novel-agent-' },
        permissionDecision: readGrant,
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'trial_repo_1',
      });
      const repoVer = await gh.verify!(
        {
          taskId: 'trial_task_1',
          stepId: 'step_repo',
          userId: 'sub_trial_user_1',
          clientId,
          capabilityId: 'github.repo.get_repository',
          operation: 'get_repository',
          resource: 'repo:tmjain13/Novel-agent-',
          input: {},
          permissionDecision: readGrant,
          signal: controller.signal,
          timeoutMs: 5000,
          idempotencyKey: 'trial_repo_1',
        },
        repoExec
      );
      expect(repoVer.outcome).toBe(VerificationStatus.Completed);
      expect(repoExec.envelope.trust).toBe('untrusted');
      expect((repoExec.raw as { full_name: string; default_branch: string }).full_name).toBe(
        'tmjain13/Novel-agent-'
      );
      expect((repoExec.raw as { default_branch: string }).default_branch).toBe('main');

      const commitsExec = await gh.execute({
        taskId: 'trial_task_1',
        stepId: 'step_commits',
        userId: 'sub_trial_user_1',
        clientId,
        capabilityId: 'github.repo.list_commits',
        operation: 'list_commits',
        resource: 'repo:tmjain13/Novel-agent-',
        input: { owner: 'tmjain13', repo: 'Novel-agent-', perPage: 1 },
        permissionDecision: readGrant,
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'trial_commits_1',
      });
      const commitsVer = await gh.verify!(
        {
          taskId: 'trial_task_1',
          stepId: 'step_commits',
          userId: 'sub_trial_user_1',
          clientId,
          capabilityId: 'github.repo.list_commits',
          operation: 'list_commits',
          resource: 'repo:tmjain13/Novel-agent-',
          input: {},
          permissionDecision: readGrant,
          signal: controller.signal,
          timeoutMs: 5000,
          idempotencyKey: 'trial_commits_1',
        },
        commitsExec
      );
      expect(commitsVer.outcome).toBe(VerificationStatus.Completed);
      expect((commitsExec.raw as { commits: Array<{ sha: string }> }).commits[0].sha).toBe(
        '7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9'
      );

      // Permission engine denies unapproved GitHub write capability
      resetTaskStoreForTests();
      const pe = new PermissionEngine();
      const writeDecision = await pe.evaluatePermission({
        userId: 'sub_trial_user_1',
        clientId,
        connectorId: 'github.rest',
        capabilityId: 'github.repo.update_file',
        action: 'update_file',
        accessMode: CapabilityAccessMode.Write,
        resource: 'tmjain13/Novel-agent-',
        requestedRiskLevel: RiskLevel.High,
        reversible: true,
      });
      expect(writeDecision.decision).not.toBe(PermissionDecisionOutcome.Allow);
    } finally {
      clearGitHubSessionToken();
    }
  });
});
