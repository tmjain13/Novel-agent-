import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import { formatSafeToolError } from '../../agent/toolSanitizer';

export interface UrlValidationOptions {
  allowlistHosts?: string[];
  allowHttpForTests?: boolean;
  requireHttps?: boolean;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'metadata',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale / cloud metadata ranges
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isObfuscatedIPv4Host(host: string): boolean {
  // Block single-integer decimal IPs (e.g. 2130706433), hex IPs (0x7f000001), or octal dotted forms (0177.0.0.1)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    if (parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) {
      return true;
    }
  }
  return false;
}

function expandIPv6Groups(host: string): number[] | null {
  if (host.includes('.')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIPv6(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host.includes(':')) return false;
  // Reject IPv6 zone IDs (e.g. fe80::1%25eth0)
  if (host.includes('%')) return true;
  if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }
  // Dotted-quad IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  const v4Mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4Mapped && isPrivateIPv4(v4Mapped[1])) return true;
  // WHATWG URL normalized hex IPv4-mapped / IPv4-compatible IPv6 (e.g. ::ffff:7f00:1, ::ffff:a9fe:a9fe)
  const groups = expandIPv6Groups(host);
  if (groups) {
    const allZeroPrefix = groups.slice(0, 5).every((g) => g === 0);
    const isV4MappedHex = allZeroPrefix && groups[5] === 0xffff;
    const isV4CompatHex = allZeroPrefix && groups[5] === 0;
    if (isV4MappedHex || isV4CompatHex) {
      const a = (groups[6] >> 8) & 0xff;
      const b = groups[6] & 0xff;
      const c = (groups[7] >> 8) & 0xff;
      const d = groups[7] & 0xff;
      if (isPrivateIPv4(`${a}.${b}.${c}.${d}`)) return true;
    }
    // Check ::1 / ::
    if (groups.every((g) => g === 0)) return true;
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
    // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    if ((groups[0] & 0xff00) === 0xff00) return true;
  }
  // Defense-in-depth prefix match for non-canonical IPv6 literals
  if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) return true;
  return false;
}

/**
 * NOTE: Browser/JS fetch() cannot enforce socket-level DNS pinning; DNS rebinding protection
 * cannot be fully guaranteed purely in client-side browser code without a proxy/companion.
 */

export function isHostInAllowlist(hostname: string, allowlist?: string[]): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  const target = hostname.toLowerCase().replace(/\.$/, '');
  return allowlist.some((entry) => {
    const allowed = entry.toLowerCase().trim().replace(/\.$/, '');
    if (!allowed) return false;
    return target === allowed;
  });
}

/**
 * Strict URL validator preventing SSRF, cloud metadata access, private/loopback IPs,
 * obfuscated IP literals, embedded credentials, and non-HTTPS schemes.
 */
export function validateExternalUrl(rawUrl: string, options: UrlValidationOptions = {}): URL {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'Invalid URL: must be a non-empty string up to 2048 characters.',
      { retryable: false }
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      'Invalid URL syntax.',
      { retryable: false }
    );
  }

  const requireHttps = options.requireHttps !== false && !options.allowHttpForTests;
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Blocked insecure protocol "${parsed.protocol}"; HTTPS is required.`,
      { retryable: false }
    );
  }
  if (!requireHttps && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Blocked unsupported protocol "${parsed.protocol}".`,
      { retryable: false }
    );
  }

  if (parsed.username || parsed.password) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'URLs with embedded credentials are not allowed.',
      { retryable: false }
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'URL hostname is missing.', {
      retryable: false,
    });
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    isObfuscatedIPv4Host(hostname) ||
    isPrivateIPv4(hostname) ||
    isPrivateIPv6(hostname)
  ) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Blocked unsafe destination host "${hostname}" (SSRF/private network protection).`,
      { retryable: false }
    );
  }

  if (!isHostInAllowlist(hostname, options.allowlistHosts)) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      `Host "${hostname}" is not in the approved destination allowlist.`,
      { retryable: false }
    );
  }

  return parsed;
}

/**
 * Rejects path traversal attempts including encoded dots/slashes, backslashes, and leading slashes.
 */
export function assertSafeRelativePath(path: string, allowEmpty = false): string {
  if (typeof path !== 'string') {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Path must be a string.', {
      retryable: false,
    });
  }
  const trimmed = path.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Path cannot be empty.', {
      retryable: false,
    });
  }
  if (trimmed.length > 512) {
    throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Path exceeds maximum length.', {
      retryable: false,
    });
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    /%2e%2e|%2f|%5c|%00/i.test(trimmed)
  ) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Unsafe path rejected: "${formatSafeToolError(trimmed, 80)}".`,
      { retryable: false }
    );
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || seg.length === 0)) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Path traversal or empty segment rejected: "${formatSafeToolError(trimmed, 80)}".`,
      { retryable: false }
    );
  }
  return trimmed;
}

/**
 * Simple sliding-window in-memory rate limiter per connector key.
 */
export class SlidingWindowRateLimiter {
  private readonly timestamps = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 30, windowMs = 60_000) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1_000, windowMs);
  }

  checkAndConsume(key: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    const cutoff = now - this.windowMs;
    const list = (this.timestamps.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxRequests) {
      const oldest = list[0];
      const retryAfterMs = Math.max(100, oldest + this.windowMs - now);
      this.timestamps.set(key, list);
      return { allowed: false, retryAfterMs };
    }
    list.push(now);
    this.timestamps.set(key, list);
    return { allowed: true, retryAfterMs: 0 };
  }

  reset(key?: string): void {
    if (key) this.timestamps.delete(key);
    else this.timestamps.clear();
  }
}

/**
 * RAM-only secret vault. Tokens are NEVER written to localStorage, sessionStorage, or IndexedDB.
 */
export class RamTokenVault {
  private readonly secrets = new Map<string, string>();

  set(key: string, secret: string): void {
    const clean = secret.trim();
    if (!clean) {
      this.secrets.delete(key);
      return;
    }
    this.secrets.set(key, clean);
  }

  get(key: string): string | null {
    return this.secrets.get(key) ?? null;
  }

  has(key: string): boolean {
    return this.secrets.has(key);
  }

  delete(key: string): void {
    this.secrets.delete(key);
  }

  clear(): void {
    this.secrets.clear();
  }
}

export function redactSecret(text: string, secret?: string | null): string {
  let out = formatSafeToolError(text, 400);
  if (secret && secret.length >= 6) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  allowlistHosts?: string[];
  allowCrossOriginRedirect?: boolean;
  secretToRedact?: string | null;
  rateLimiter?: SlidingWindowRateLimiter;
  rateLimitKey?: string;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  statusText: string;
  headers: Headers;
  bodyText: string;
  byteLength: number;
  redirectCount: number;
}

const SENSITIVE_REDIRECT_HEADERS = ['authorization', 'proxy-authorization', 'x-api-key', 'cookie'];

export async function safeConnectorFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new ExecutionError(
      ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
      'Fetch API is unavailable in this environment.',
      { retryable: false }
    );
  }

  if (options.rateLimiter && options.rateLimitKey) {
    const rate = options.rateLimiter.checkAndConsume(options.rateLimitKey);
    if (!rate.allowed) {
      throw new ExecutionError(
        ExecutionErrorCode.EXECUTION_TIMEOUT,
        `Rate limit exceeded. Retry after ${Math.ceil(rate.retryAfterMs / 1000)}s.`,
        { retryable: true }
      );
    }
  }

  const maxRedirects = Math.max(0, Math.min(options.maxRedirects ?? 3, 5));
  const maxBytes = Math.max(1_024, Math.min(options.maxResponseBytes ?? 2_000_000, 5_000_000));
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 15_000, 60_000));

  let currentUrl = validateExternalUrl(rawUrl, { allowlistHosts: options.allowlistHosts });
  const initialOrigin = currentUrl.origin;
  let headers: Record<string, string> = { ...(options.headers || {}) };
  let redirectCount = 0;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    while (true) {
      let response: Response;
      try {
        response = await fetchFn(currentUrl.toString(), {
          method: options.method ?? 'GET',
          headers,
          body: options.body,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) {
          throw new ExecutionError(
            options.signal?.aborted
              ? ExecutionErrorCode.EXECUTION_CANCELLED
              : ExecutionErrorCode.EXECUTION_TIMEOUT,
            options.signal?.aborted
              ? 'Request cancelled.'
              : `Request timed out after ${timeoutMs}ms.`,
            { retryable: !options.signal?.aborted }
          );
        }
        throw new ExecutionError(
          ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
          redactSecret(err instanceof Error ? err.message : String(err), options.secretToRedact),
          { retryable: false }
        );
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          throw new ExecutionError(
            ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
            `Redirect response (${response.status}) missing Location header.`,
            { retryable: false }
          );
        }
        redirectCount += 1;
        if (redirectCount > maxRedirects) {
          throw new ExecutionError(
            ExecutionErrorCode.PERMISSION_REQUIRED,
            `Exceeded maximum redirect limit (${maxRedirects}).`,
            { retryable: false }
          );
        }
        const nextUrl = validateExternalUrl(new URL(location, currentUrl).toString(), {
          allowlistHosts: options.allowlistHosts,
        });
        if (nextUrl.origin !== initialOrigin) {
          if (options.allowCrossOriginRedirect === false) {
            throw new ExecutionError(
              ExecutionErrorCode.PERMISSION_REQUIRED,
              `Cross-origin redirect blocked from "${initialOrigin}" to "${nextUrl.origin}".`,
              { retryable: false }
            );
          }
          // Strip credentials before following any cross-origin redirect
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(headers)) {
            if (!SENSITIVE_REDIRECT_HEADERS.includes(k.toLowerCase())) {
              stripped[k] = v;
            }
          }
          headers = stripped;
        }
        currentUrl = nextUrl;
        continue;
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          throw new ExecutionError(
            ExecutionErrorCode.INVALID_TASK,
            `Response size (${declared} bytes) exceeds allowed limit (${maxBytes} bytes).`,
            { retryable: false }
          );
        }
      }

      const bodyText = await readBoundedText(response, maxBytes);
      const byteLength = new TextEncoder().encode(bodyText).byteLength;

      return {
        url: currentUrl.toString(),
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        bodyText,
        byteLength,
        redirectCount,
      };
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    const size = new TextEncoder().encode(text).byteLength;
    if (size > maxBytes) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Response exceeded ${maxBytes} bytes limit.`,
        { retryable: false }
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let result = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Response exceeded ${maxBytes} bytes limit.`,
        { retryable: false }
      );
    }
    result += decoder.decode(value, { stream: true });
  }
  result += decoder.decode();
  return result;
}
