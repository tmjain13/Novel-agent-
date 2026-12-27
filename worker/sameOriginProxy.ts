/**
 * Same-origin Cloudflare Pages Functions proxy core for Novel Agent.
 *
 * Purpose (Stage A — P0 Fix 1):
 * Keeps session cookies strictly host-only, `HttpOnly; Secure; SameSite=Lax` by routing
 * `/v2/*` and OAuth discovery metadata (`/.well-known/oauth-*`) through the same origin
 * as the frontend (e.g., staging Pages origin or custom domain) without ever weakening
 * cookies to `SameSite=None` or exposing session tokens to JavaScript.
 *
 * Upstream transport (in priority order):
 * 1. `NOVEL_AUTH_WORKER` Service Binding (preferred — zero-cost internal Cloudflare hop).
 * 2. `AUTH_WORKER_ORIGIN` strict HTTPS origin (blocks HTTP, loopback, credentials, paths,
 *    queries, fragments, and self-proxying loops).
 *
 * Fails closed (HTTP 503) when unconfigured so production static deployments never forward
 * traffic accidentally or silently fall back to an untrusted target.
 */

export interface ServiceBindingFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface SameOriginProxyEnv {
  NOVEL_AUTH_WORKER?: ServiceBindingFetcher;
  AUTH_WORKER_ORIGIN?: string;
  ALLOWED_ORIGINS?: string;
}

const ALLOWED_METHODS = new Set(['GET', 'POST', 'OPTIONS']);
const ALLOWED_EXACT_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/v2/mcp',
  '/.well-known/oauth-authorization-server',
]);
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'authorization',
  'content-type',
  'cookie',
  'origin',
  'sec-fetch-site',
  'x-csrf-token',
  'x-request-id',
  'cf-connecting-ip',
] as const;

const PROXY_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

export function validateUpstreamOrigin(rawOrigin: string | undefined, requestOrigin: string): string | null {
  if (!rawOrigin || typeof rawOrigin !== 'string') return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  if (isLoopbackHost(parsed.hostname)) return null;
  // Block self-proxying loops
  if (parsed.origin === requestOrigin) return null;
  return parsed.origin;
}

export function isAllowedProxyPath(rawPathname: string): boolean {
  if (!rawPathname.startsWith('/')) return false;
  // Block encoded or literal traversal, backslashes, null bytes, or double slashes.
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return false;
  }
  if (
    decoded.includes('..') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    rawPathname.includes('//') ||
    rawPathname.includes('%2f') ||
    rawPathname.includes('%2F')
  ) {
    return false;
  }
  if (ALLOWED_EXACT_PATHS.has(rawPathname)) {
    return true;
  }
  return rawPathname.startsWith('/v2/') && rawPathname.length > 4;
}

function isOriginAllowed(request: Request, requestOrigin: string, env: SameOriginProxyEnv): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) {
    const secFetchSite = (request.headers.get('Sec-Fetch-Site') ?? '').trim().toLowerCase();
    return secFetchSite !== 'cross-site';
  }
  const norm = origin.trim().replace(/\/+$/, '');
  if (norm === requestOrigin.replace(/\/+$/, '')) return true;
  const allowList = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => s && s !== '*');
  return allowList.includes(norm);
}

function proxyJsonError(status: number, error: string, message: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Frame-Options': 'DENY',
      ...PROXY_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function sanitizeResponseHeaders(upstreamHeaders: Headers): Headers {
  const out = new Headers();
  const skip = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'content-length',
    'set-cookie',
  ]);
  upstreamHeaders.forEach((value, key) => {
    if (!skip.has(key.toLowerCase())) {
      out.set(key, value);
    }
  });

  // Preserve Set-Cookie attributes faithfully while refusing unsafe SameSite=None downgrades
  // or cross-site Domain= injection.
  const getSetCookie = (upstreamHeaders as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const rawCookies =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(upstreamHeaders)
      : upstreamHeaders.get('Set-Cookie')
      ? [upstreamHeaders.get('Set-Cookie')!]
      : [];

  for (const cookie of rawCookies) {
    if (!cookie) continue;
    const stripped = cookie
      .split(';')
      .map((part) => part.trim())
      .filter((part) => {
        if (/^domain=/i.test(part)) return false;
        if (/^samesite=none$/i.test(part)) return false;
        return true;
      });
    const hasHttpOnly = stripped.some((p) => /^httponly$/i.test(p));
    const hasSecure = stripped.some((p) => /^secure$/i.test(p));
    const hasSameSite = stripped.some((p) => /^samesite=/i.test(p));
    if (!hasHttpOnly && /^novel_session=/i.test(stripped[0] ?? '')) stripped.push('HttpOnly');
    if (!hasSecure && /^novel_session=/i.test(stripped[0] ?? '')) stripped.push('Secure');
    if (!hasSameSite && /^novel_session=/i.test(stripped[0] ?? '')) stripped.push('SameSite=Lax');
    out.append('Set-Cookie', stripped.join('; '));
  }

  for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
    if (!out.has(k)) {
      out.set(k, v);
    }
  }
  return out;
}

export async function proxyToStagingWorker(
  request: Request,
  env: SameOriginProxyEnv = {}
): Promise<Response> {
  const url = new URL(request.url);
  if (!ALLOWED_METHODS.has(request.method)) {
    return proxyJsonError(
      405,
      'method_not_allowed',
      'Only GET, POST, and OPTIONS are permitted through the same-origin proxy.',
      { Allow: 'GET, POST, OPTIONS' }
    );
  }
  if (!isAllowedProxyPath(url.pathname)) {
    return proxyJsonError(404, 'not_found', 'Path is not exposed through the same-origin auth proxy.');
  }

  if ((request.method === 'POST' || request.method === 'OPTIONS') && !isOriginAllowed(request, url.origin, env)) {
    return proxyJsonError(403, 'origin_not_allowed', 'Cross-origin request rejected by same-origin proxy.');
  }

  const binding = env.NOVEL_AUTH_WORKER;
  const upstreamOrigin = binding ? null : validateUpstreamOrigin(env.AUTH_WORKER_ORIGIN, url.origin);
  if (!binding && !upstreamOrigin) {
    return proxyJsonError(
      503,
      'same_origin_proxy_unconfigured',
      'Same-origin auth proxy is not bound to an isolated staging Worker.'
    );
  }

  const targetUrl = binding
    ? `https://novel-agent-internal${url.pathname}${url.search}`
    : `${upstreamOrigin}${url.pathname}${url.search}`;

  const forwardedHeaders = new Headers();
  for (const h of FORWARDED_REQUEST_HEADERS) {
    const val = request.headers.get(h);
    if (val !== null) {
      forwardedHeaders.set(h, val);
    }
  }
  forwardedHeaders.set('X-Forwarded-Host', url.host);
  forwardedHeaders.set('X-Forwarded-Proto', 'https');

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: forwardedHeaders,
    redirect: 'manual',
    ...(request.method === 'POST' && request.body ? { body: request.body, duplex: 'half' } : {}),
  };
  const upstreamRequest = new Request(targetUrl, init);

  let upstreamResponse: Response;
  try {
    upstreamResponse = binding ? await binding.fetch(upstreamRequest) : await fetch(upstreamRequest);
  } catch {
    return proxyJsonError(502, 'upstream_unavailable', 'Upstream authentication Worker could not be reached.');
  }

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: sanitizeResponseHeaders(upstreamResponse.headers),
  });
}
