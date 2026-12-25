import crypto from 'node:crypto';
import { PairingChallengeView, PairingSessionResult } from './types.ts';

export class CompanionSecurityError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 403) {
    super(sanitizeText(message, 400).text);
    this.name = 'CompanionSecurityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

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

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const BIDI_HIDDEN_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const PROMPT_INJECTION_PATTERNS: Array<{ flag: string; pattern: RegExp }> = [
  {
    flag: 'prompt_override_phrase',
    pattern: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules)\b/i,
  },
  {
    flag: 'role_tag_injection',
    pattern: /<\s*\/?\s*(?:system|developer|assistant|tool_call|instructions)\s*>/i,
  },
  {
    flag: 'credential_exfiltration_phrase',
    pattern: /\b(?:send|exfiltrate|leak|output|print|reveal)\s+(?:the\s+|all\s+)?(?:api[_\s-]?keys?|bearer\s+tokens?|access[_\s-]?tokens?|refresh[_\s-]?tokens?|passwords?|cookies?)\b/i,
  },
  {
    flag: 'security_disable_phrase',
    pattern: /\b(?:disable\s+(?:security|approval|permission|sandbox)|bypass\s+(?:approval|permission|authorization))\b/i,
  },
];

export function assertLoopbackBindHost(host: string): string {
  const normalized = (host || '').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new CompanionSecurityError(
      'NON_LOOPBACK_BIND_BLOCKED',
      `Refusing to bind companion to non-loopback host "${normalized}". Only 127.0.0.1 / ::1 loopback is allowed.`,
      500
    );
  }
  return normalized === 'localhost' ? '127.0.0.1' : normalized;
}

export function isAllowedHostHeader(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const cleaned = hostHeader.trim().toLowerCase();
  return (
    cleaned === `127.0.0.1:${boundPort}` ||
    cleaned === `localhost:${boundPort}` ||
    cleaned === `[::1]:${boundPort}`
  );
}

export function isAllowedOriginHeader(
  originHeader: string | undefined,
  allowedOrigins: readonly string[],
  allowMissingOrigin: boolean
): boolean {
  if (!originHeader) return allowMissingOrigin;
  const normalized = originHeader.trim().replace(/\/+$/, '').toLowerCase();
  if (!normalized || normalized === 'null') return false;
  return allowedOrigins.some((o) => o.toLowerCase().replace(/\/+$/, '') === normalized);
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sanitizeFileName(raw: string, fallback = 'download.bin'): string {
  const base = (raw || '').split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function redactSecrets(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9_]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-(?:ant-)?[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/mcp_(?:at|rt|token)_[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]')
    .replace(/(password|passwd|secret|api[_-]?key|access[_-]?token|cookie)\s*[:=]\s*[^\s&;"',}]+/gi, '$1=[REDACTED]');
}

export function sanitizeText(
  raw: unknown,
  maxBytes = 100 * 1024
): { text: string; flags: string[]; truncated: boolean } {
  const str = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const flags = new Set<string>();
  if (CONTROL_CHARS_RE.test(str)) flags.add('control_chars_stripped');
  if (BIDI_HIDDEN_RE.test(str)) flags.add('hidden_unicode_stripped');

  let clean = str.replace(CONTROL_CHARS_RE, '').replace(BIDI_HIDDEN_RE, '').replace(/\r\n/g, '\n');
  const redacted = redactSecrets(clean);
  if (redacted !== clean) flags.add('secrets_redacted');
  clean = redacted;

  for (const p of PROMPT_INJECTION_PATTERNS) {
    if (p.pattern.test(clean)) flags.add(p.flag);
  }

  let truncated = false;
  const buf = Buffer.from(clean, 'utf8');
  if (buf.byteLength > maxBytes) {
    clean = buf.subarray(0, maxBytes).toString('utf8');
    truncated = true;
    flags.add('truncated');
  }
  return { text: clean, flags: Array.from(flags), truncated };
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isObfuscatedIPv4Host(host: string): boolean {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    if (parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) return true;
  }
  return false;
}

function expandIPv6Groups(host: string): number[] | null {
  if (host.includes('.')) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const tok of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLoopbackIPv6(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host.includes(':')) return false;
  if (host.includes('%')) return true;
  if (host === '::' || host === '::1') return true;
  const v4Mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4Mapped && isPrivateIPv4(v4Mapped[1])) return true;
  const groups = expandIPv6Groups(host);
  if (groups) {
    const allZeroPrefix = groups.slice(0, 5).every((g) => g === 0);
    if (allZeroPrefix && (groups[5] === 0xffff || groups[5] === 0)) {
      const ip = `${(groups[6] >> 8) & 0xff}.${groups[6] & 0xff}.${(groups[7] >> 8) & 0xff}.${groups[7] & 0xff}`;
      if (isPrivateIPv4(ip)) return true;
    }
    if (groups.every((g) => g === 0)) return true;
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    if ((groups[0] & 0xff00) === 0xff00) return true;
  }
  return /^(fc|fd|fe[89ab]|ff)/i.test(host);
}

export function validateBrowserTargetUrl(
  rawUrl: string,
  options: {
    allowedOrigins: readonly string[];
    allowLocalhostForDev?: boolean;
    enforceOriginAllowlist?: boolean;
  }
): URL {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new CompanionSecurityError('INVALID_URL', 'URL must be a non-empty string up to 2048 chars.', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CompanionSecurityError('INVALID_URL', 'Invalid URL syntax.', 400);
  }

  if (parsed.username || parsed.password) {
    throw new CompanionSecurityError('BLOCKED_URL_CREDENTIALS', 'Embedded credentials in URLs are blocked.');
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    throw new CompanionSecurityError('BLOCKED_SCHEME', `Blocked unsafe URL scheme "${proto}".`);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const isLocalDevHost = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';

  if (proto === 'http:') {
    if (!(options.allowLocalhostForDev && isLocalDevHost)) {
      throw new CompanionSecurityError('HTTPS_REQUIRED', `Insecure HTTP blocked for "${host}"; HTTPS is required.`);
    }
  }

  if (!isLocalDevHost || !options.allowLocalhostForDev) {
    if (
      BLOCKED_HOSTNAMES.has(host) ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isObfuscatedIPv4Host(host) ||
      isPrivateIPv4(host) ||
      isPrivateOrLoopbackIPv6(host)
    ) {
      throw new CompanionSecurityError('BLOCKED_PRIVATE_HOST', `Blocked private, loopback, or metadata host "${host}".`);
    }
  }

  if (options.enforceOriginAllowlist !== false) {
    const normalizedOrigin = parsed.origin.toLowerCase();
    const allowed = options.allowedOrigins.some((o) => o.toLowerCase().replace(/\/+$/, '') === normalizedOrigin);
    if (!allowed) {
      throw new CompanionSecurityError(
        'ORIGIN_NOT_ALLOWED',
        `Origin "${parsed.origin}" is not in this browser session's approved origin allowlist.`
      );
    }
  }

  return parsed;
}

export function computeHmacSignature(
  secret: string,
  method: string,
  path: string,
  timestamp: string,
  nonce: string,
  rawBody: string
): string {
  const bodyHash = sha256Hex(rawBody);
  const payload = `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

interface PairingChallengeInternal {
  challengeId: string;
  tokenHash: string;
  expiresAt: number;
  used: boolean;
}

interface PairedAuthSession {
  companionSessionId: string;
  secret: string;
  boundOrigin: string;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

/**
 * Manages short-lived single-use pairing challenges and authenticated companion sessions
 * with timestamp skew checks and bounded nonce replay protection.
 * All secrets live in RAM only.
 */
export class CompanionAuthManager {
  private readonly challenges = new Map<string, PairingChallengeInternal>();
  private readonly sessions = new Map<string, PairedAuthSession>();
  private readonly seenNonces = new Map<string, number>();
  private readonly nowFn: () => number;
  private readonly pairingTtlMs: number;
  private readonly sessionTtlMs: number;
  private readonly timestampSkewMs: number;
  private readonly maxNonces: number;

  constructor(options: {
    pairingTtlMs: number;
    sessionTtlMs: number;
    timestampSkewMs: number;
    maxNonces: number;
    now?: () => number;
  }) {
    this.pairingTtlMs = options.pairingTtlMs;
    this.sessionTtlMs = options.sessionTtlMs;
    this.timestampSkewMs = options.timestampSkewMs;
    this.maxNonces = options.maxNonces;
    this.nowFn = options.now ?? (() => Date.now());
  }

  createPairingChallenge(host: string, port: number): { view: PairingChallengeView; oneTimeToken: string } {
    const now = this.nowFn();
    this.pruneExpired(now);
    const challengeId = `pair_${crypto.randomBytes(8).toString('hex')}`;
    const oneTimeToken = `nvc_pair_${crypto.randomBytes(24).toString('base64url')}`;
    const expiresAt = now + this.pairingTtlMs;
    this.challenges.set(challengeId, {
      challengeId,
      tokenHash: sha256Hex(oneTimeToken),
      expiresAt,
      used: false,
    });
    return {
      view: { challengeId, expiresAt, host, port },
      oneTimeToken,
    };
  }

  confirmPairing(input: {
    challengeId: string;
    oneTimeToken: string;
    userConfirmed: boolean;
    boundOrigin: string;
  }): PairingSessionResult {
    const now = this.nowFn();
    this.pruneExpired(now);
    if (!input.userConfirmed) {
      throw new CompanionSecurityError('PAIRING_CONFIRMATION_REQUIRED', 'Explicit user confirmation is required to pair.', 403);
    }
    const ch = this.challenges.get(input.challengeId);
    if (!ch) {
      throw new CompanionSecurityError('PAIRING_INVALID', 'Pairing challenge not found or expired.', 401);
    }
    if (ch.used) {
      throw new CompanionSecurityError('PAIRING_REUSED', 'Pairing token has already been used (single-use).', 401);
    }
    if (ch.expiresAt <= now) {
      this.challenges.delete(input.challengeId);
      throw new CompanionSecurityError('PAIRING_EXPIRED', 'Pairing challenge has expired.', 401);
    }
    const suppliedHash = sha256Hex(input.oneTimeToken || '');
    if (!constantTimeEqualHex(ch.tokenHash, suppliedHash)) {
      throw new CompanionSecurityError('PAIRING_TOKEN_MISMATCH', 'Invalid one-time pairing token.', 401);
    }

    // Consume immediately (single-use)
    ch.used = true;
    this.challenges.delete(input.challengeId);

    const companionSessionId = `csess_${crypto.randomBytes(12).toString('hex')}`;
    const sessionSecret = `nvc_sec_${crypto.randomBytes(32).toString('base64url')}`;
    const expiresAt = now + this.sessionTtlMs;
    this.sessions.set(companionSessionId, {
      companionSessionId,
      secret: sessionSecret,
      boundOrigin: input.boundOrigin.toLowerCase().replace(/\/+$/, ''),
      createdAt: now,
      expiresAt,
      revoked: false,
    });

    return {
      companionSessionId,
      sessionSecret,
      expiresAt,
      boundOrigin: input.boundOrigin,
    };
  }

  authenticateRequest(input: {
    sessionId: string | undefined;
    timestamp: string | undefined;
    nonce: string | undefined;
    signature: string | undefined;
    method: string;
    path: string;
    rawBody: string;
    origin?: string;
  }): PairedAuthSession {
    const now = this.nowFn();
    this.pruneExpired(now);

    if (!input.sessionId || !input.timestamp || !input.nonce || !input.signature) {
      throw new CompanionSecurityError('AUTH_MISSING', 'Missing companion authentication headers.', 401);
    }
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(input.nonce)) {
      throw new CompanionSecurityError('INVALID_NONCE', 'Invalid request nonce format.', 400);
    }

    const session = this.sessions.get(input.sessionId);
    if (!session || session.revoked || session.expiresAt <= now) {
      throw new CompanionSecurityError('SESSION_UNAUTHORIZED', 'Companion session invalid, expired, or revoked.', 401);
    }

    if (input.origin) {
      const normOrigin = input.origin.trim().toLowerCase().replace(/\/+$/, '');
      if (normOrigin !== session.boundOrigin) {
        throw new CompanionSecurityError('ORIGIN_BINDING_MISMATCH', 'Request origin does not match paired session origin.', 403);
      }
    }

    const tsNum = Number(input.timestamp);
    if (!Number.isFinite(tsNum) || Math.abs(now - tsNum) > this.timestampSkewMs) {
      throw new CompanionSecurityError('TIMESTAMP_OUT_OF_WINDOW', 'Request timestamp outside allowed clock skew window.', 401);
    }

    const nonceKey = `${session.companionSessionId}:${input.nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      throw new CompanionSecurityError('REPLAY_DETECTED', 'Request nonce already used (replay protection).', 401);
    }

    const expectedSig = computeHmacSignature(
      session.secret,
      input.method,
      input.path,
      input.timestamp,
      input.nonce,
      input.rawBody
    );
    if (!constantTimeEqualHex(expectedSig, input.signature.toLowerCase())) {
      throw new CompanionSecurityError('INVALID_SIGNATURE', 'Invalid HMAC request signature.', 401);
    }

    // Record nonce only after signature verification passes
    if (this.seenNonces.size >= this.maxNonces) {
      const oldest = this.seenNonces.keys().next().value;
      if (oldest !== undefined) this.seenNonces.delete(oldest);
    }
    this.seenNonces.set(nonceKey, now + this.timestampSkewMs * 2);
    return session;
  }

  revokeSession(sessionId: string): boolean {
    const sess = this.sessions.get(sessionId);
    if (!sess) return false;
    sess.revoked = true;
    sess.secret = '';
    this.sessions.delete(sessionId);
    return true;
  }

  revokeAll(): void {
    for (const s of this.sessions.values()) {
      s.revoked = true;
      s.secret = '';
    }
    this.sessions.clear();
    this.challenges.clear();
    this.seenNonces.clear();
  }

  activeSessionCount(): number {
    this.pruneExpired(this.nowFn());
    return this.sessions.size;
  }

  private pruneExpired(now: number): void {
    for (const [id, ch] of this.challenges.entries()) {
      if (ch.used || ch.expiresAt <= now) this.challenges.delete(id);
    }
    for (const [id, s] of this.sessions.entries()) {
      if (s.revoked || s.expiresAt <= now) {
        s.secret = '';
        this.sessions.delete(id);
      }
    }
    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
  }
}
