import { D1IdentityStore } from './identity/identityStore.ts';
import { D1DatabaseLike } from './identity/identityTypes.ts';
import { D1OAuthStorage } from './oauth/d1OAuthStorage.ts';
import {
  createPlatformWorkerHandler,
  PlatformWorkerEnv,
  resolveBrowserSessionFromCookie,
} from './platformWorker.ts';

export interface StagingCloudflareEnv extends PlatformWorkerEnv {
  DB?: D1DatabaseLike;
  ENVIRONMENT?: string;
}

const handler = createPlatformWorkerHandler();

/**
 * Isolated Cloudflare Workers entrypoint for STAGING (`novel-agent-mcp-staging`).
 * - Strictly fails closed (HTTP 503) if the durable D1 `DB` binding is missing;
 *   never falls back to RAM-only storage on staging or hosted edge.
 * - Uses D1 exclusively (no unused KV dependency).
 * - Resolves browser authentication strictly from verified HttpOnly `novel_session`
 *   cookies stored as SHA-256 hashes in D1 `oauth_sessions`.
 * - Keeps ENABLE_REMOTE_WRITES hard-disabled unless explicitly overridden.
 * - Never touches production `wrangler.jsonc` or legacy `worker/mcpWorker.ts`.
 */
export default {
  async fetch(request: Request, env: StagingCloudflareEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      if (request.method !== 'GET') {
        return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
          status: 405,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Allow: 'GET',
            'Cache-Control': 'no-store',
          },
        });
      }
      const ok = Boolean(env.DB);
      return new Response(
        JSON.stringify({
          service: 'novel-agent-mcp-staging',
          environment: env.ENVIRONMENT ?? 'staging',
          status: ok ? 'ok' : 'misconfigured_missing_d1',
          d1Configured: Boolean(env.DB),
          googleOAuthConfigured: Boolean(env.GOOGLE_OAUTH_CLIENT_ID),
          tokenEncryptionConfigured: Boolean(env.TOKEN_ENCRYPTION_KEY),
          remoteWritesEnabled: env.ENABLE_REMOTE_WRITES === 'true',
        }),
        {
          status: ok ? 200 : 503,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
          },
        }
      );
    }

    if (!env.DB) {
      return new Response(
        JSON.stringify({
          error: 'staging_storage_unavailable',
          message: 'Durable D1 binding (DB) is required; in-memory fallback is disabled on staging.',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }
      );
    }

    const d1OAuth = new D1OAuthStorage(env.DB);
    const d1Identity = new D1IdentityStore(env.DB);

    return handler(request, {
      ...env,
      ENABLE_REMOTE_WRITES: env.ENABLE_REMOTE_WRITES === 'true' ? 'true' : 'false',
      IDENTITY_STORE: d1Identity,
      OAUTH_STORAGE: d1OAuth,
      // Real staging session resolver: strictly validates HttpOnly novel_session cookie against D1
      RESOLVE_AUTHENTICATED_USER:
        env.RESOLVE_AUTHENTICATED_USER ??
        (async (req: Request) => {
          const session = await resolveBrowserSessionFromCookie(req, d1OAuth);
          return session?.userId ?? null;
        }),
    });
  },
};
