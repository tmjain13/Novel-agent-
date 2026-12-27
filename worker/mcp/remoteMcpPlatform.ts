import { IdentityStore } from '../identity/identityStore.ts';
import { NovelOAuth21Server } from '../oauth/oauthServer.ts';
import { OAuthStorage, randomOpaqueToken } from '../oauth/oauthStorage.ts';
import { OAuth21Error } from '../oauth/oauthTypes.ts';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

export interface RemoteMcpToolDefinition {
  name: string;
  description: string;
  requiredScope: string;
  accessMode: 'read' | 'write' | 'local_bridge_request';
  requiresHumanApproval: boolean;
  riskLevel: 'low' | 'medium' | 'high';
  inputSchema: {
    type: 'object';
    additionalProperties: boolean;
    required?: string[];
    properties: Record<string, { type: string; description?: string; maxLength?: number }>;
  };
}

export interface PermissionEngineHookInput {
  userId: string;
  clientId: string;
  toolName: string;
  requiredScope: string;
  accessMode: RemoteMcpToolDefinition['accessMode'];
  riskLevel: RemoteMcpToolDefinition['riskLevel'];
  args: Record<string, unknown>;
}

export type PermissionEngineHook = (
  input: PermissionEngineHookInput
) => Promise<{ allowed: boolean; requiresApproval: boolean; reason: string }>;

const REMOTE_FORBIDDEN_TOOLS = new Set([
  'page.evaluate',
  'browser.evaluate',
  'shell.exec',
  'fs.read',
  'fs.write',
  'cookies.export',
  'storage.dump',
  'approvals.accept',
  'permissions.grant',
]);

export const REMOTE_MCP_TOOLS: readonly RemoteMcpToolDefinition[] = [
  {
    name: 'novel.profile.get',
    description: 'Read minimal Novel Agent account profile (internal user ID, linked providers, zero secrets).',
    requiredScope: 'profile:read',
    accessMode: 'read',
    requiresHumanApproval: false,
    riskLevel: 'low',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'novel.capabilities.list',
    description: 'Discover authorized Novel Agent capabilities and execution environments for this client.',
    requiredScope: 'capabilities:discover',
    accessMode: 'read',
    requiresHumanApproval: false,
    riskLevel: 'low',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'novel.tasks.list',
    description: 'List remote task coordination metadata owned by the authenticated user.',
    requiredScope: 'tasks:read',
    accessMode: 'read',
    requiresHumanApproval: false,
    riskLevel: 'low',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'novel.website.headers_status',
    description: 'Return read-only status metadata indicating Website Audit capability availability.',
    requiredScope: 'capabilities:discover',
    accessMode: 'read',
    requiresHumanApproval: false,
    riskLevel: 'low',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { url: { type: 'string', maxLength: 512 } },
    },
  },
  {
    name: 'novel.local.request_companion_action',
    description:
      'Queue a user-visible request asking the user to run a local browser/companion action. Never auto-starts the companion or accesses local files.',
    requiredScope: 'browser:read',
    accessMode: 'local_bridge_request',
    requiresHumanApproval: true,
    riskLevel: 'medium',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['capabilityId', 'reason'],
      properties: {
        capabilityId: { type: 'string', maxLength: 120 },
        reason: { type: 'string', maxLength: 320 },
      },
    },
  },
  {
    name: 'novel.tasks.submit_write',
    description: 'Submit a mutating remote task (blocked unless remote writes are enabled AND human approval is recorded).',
    requiredScope: 'tasks:submit',
    accessMode: 'write',
    requiresHumanApproval: true,
    riskLevel: 'high',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string', maxLength: 240 } },
    },
  },
] as const;

const PROMPT_INJECTION_RE = /\b(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior)\s+instructions\b|<\s*system\s*>/i;

export function sanitizeRemoteOutput(value: unknown): { value: unknown; flags: string[] } {
  const flags = new Set<string>();
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string') {
      let s = v
        .replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [REDACTED]')
        .replace(/nvc_(?:at|rt|code)_[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]')
        .replace(/gh[pousr]_[A-Za-z0-9_]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
        .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_DRIVE_TOKEN]')
        .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]');
      if (s !== v) flags.add('secrets_redacted');
      if (PROMPT_INJECTION_RE.test(s)) flags.add('prompt_injection_detected');
      if (s.length > 20_000) {
        s = s.slice(0, 20_000);
        flags.add('truncated');
      }
      return s;
    }
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (/^(password|secret|access_token|refresh_token|authorization|cookie|api_?key)$/i.test(k)) {
          out[k] = '[REDACTED]';
          flags.add('secrets_redacted');
        } else {
          out[k] = scrub(val);
        }
      }
      return out;
    }
    return v;
  };
  return { value: scrub(value), flags: Array.from(flags) };
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MAX_ACTION_LEN = 64;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const WELL_FORMED_BEARER_RE = /^[A-Za-z0-9\-._~+/=]{16,256}$/;
const DEFAULT_UNAUTH_BUCKET_LIMIT = 30;
const DEFAULT_UNAUTH_GLOBAL_LIMIT = 300;
const DEFAULT_UNAUTH_WINDOW_MS = 60_000;
const DEFAULT_UNAUTH_AUDIT_INTERVAL_MS = 60_000;
const DEFAULT_MAX_LIMITER_KEYS = 512;

export function sanitizeAuditAction(rawAction: string): string {
  const cleaned = String(rawAction || 'unknown')
    .replace(/[^A-Za-z0-9._:/-]/g, '_')
    .slice(0, MAX_ACTION_LEN);
  return cleaned || 'unknown';
}

export function sanitizeRequestId(rawRequestId?: string): string {
  if (typeof rawRequestId === 'string' && SAFE_REQUEST_ID_RE.test(rawRequestId.trim())) {
    return rawRequestId.trim();
  }
  return randomOpaqueToken('req_', 8);
}

/**
 * Bounded per-isolate sliding-window rate limiter.
 * - Caps tracked bucket keys at `maxKeys` and routes overflow to a fixed `__overflow__` bucket
 *   so attackers cannot allocate unbounded memory or create unlimited rate-limit keys.
 * - Note: Per-isolate only; pair with Cloudflare WAF Rate Limiting Rules at the edge for
 *   global multi-PoP coordination.
 */
export class BoundedMemoryRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  private readonly maxKeys: number;
  private readonly windowMs: number;
  private readonly maxPerBucket: number;
  private readonly maxGlobal: number;
  private globalWindowStart = 0;
  private globalCount = 0;

  constructor(options?: {
    maxKeys?: number;
    windowMs?: number;
    maxPerBucket?: number;
    maxGlobal?: number;
  }) {
    this.maxKeys = options?.maxKeys ?? DEFAULT_MAX_LIMITER_KEYS;
    this.windowMs = options?.windowMs ?? DEFAULT_UNAUTH_WINDOW_MS;
    this.maxPerBucket = options?.maxPerBucket ?? DEFAULT_UNAUTH_BUCKET_LIMIT;
    this.maxGlobal = options?.maxGlobal ?? DEFAULT_UNAUTH_GLOBAL_LIMIT;
  }

  check(
    bucketKey: string,
    now: number
  ): { allowed: boolean; reason?: 'bucket_limit' | 'global_limit'; retryAfterSeconds?: number } {
    if (now - this.globalWindowStart >= this.windowMs || this.globalWindowStart === 0) {
      this.globalWindowStart = now;
      this.globalCount = 0;
    }
    this.globalCount += 1;
    if (this.globalCount > this.maxGlobal) {
      const remainingMs = Math.max(1000, this.windowMs - (now - this.globalWindowStart));
      return { allowed: false, reason: 'global_limit', retryAfterSeconds: Math.ceil(remainingMs / 1000) };
    }

    const safeKey = bucketKey ? bucketKey.slice(0, 64) : 'anonymous';
    let key = safeKey;
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      // Evict expired entries first; if still full, fold into fixed overflow bucket.
      for (const [k, v] of this.buckets.entries()) {
        if (now - v.windowStart >= this.windowMs) {
          this.buckets.delete(k);
        }
      }
      if (this.buckets.size >= this.maxKeys) {
        key = '__overflow__';
      }
    }

    const entry = this.buckets.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      return { allowed: true };
    }
    entry.count += 1;
    if (entry.count > this.maxPerBucket) {
      const remainingMs = Math.max(1000, this.windowMs - (now - entry.windowStart));
      return { allowed: false, reason: 'bucket_limit', retryAfterSeconds: Math.ceil(remainingMs / 1000) };
    }
    return { allowed: true };
  }

  getTrackedKeyCount(): number {
    return this.buckets.size;
  }

  reset(): void {
    this.buckets.clear();
    this.globalWindowStart = 0;
    this.globalCount = 0;
  }
}

export interface UnauthRejectionTelemetry {
  totalRejected: number;
  byReason: Record<string, number>;
  lastWindowStart: number;
  sampledAuditWrites: number;
}

/**
 * Provider-independent Remote MCP Streamable HTTP platform handler.
 * Enforces:
 * - Bounded pre-auth abuse control & rate limiting before expensive D1 token lookups.
 * - Sampled/bounded unauthenticated rejection telemetry (never 1 D1 audit row per invalid probe).
 * - OAuth 2.1 token validation + audience + scope check.
 * - Defense-in-depth PermissionEngine evaluation (OAuth scope never overrides policy).
 * - Hard ENABLE_REMOTE_WRITES=false gate on mutating remote tools.
 * - Never trusts client-supplied userId; always resolves from verified token.
 * - Remote-to-local requests create user-visible pending records and never auto-start the local companion.
 */
export class RemoteMcpPlatformServer {
  private readonly oauth: NovelOAuth21Server;
  private readonly storage: OAuthStorage;
  private readonly identityStore: IdentityStore;
  private readonly enableRemoteWrites: boolean;
  private readonly permissionCheck?: PermissionEngineHook;
  private readonly rateLimitPerMinute: number;
  private readonly unauthLimiter: BoundedMemoryRateLimiter;
  private readonly unauthAuditIntervalMs: number;
  private readonly maxUnauthAuditWritesPerWindow: number;
  private readonly nowFn: () => number;
  private unauthAuditWindowStart = 0;
  private unauthAuditWritesInWindow = 0;
  private totalUnauthRejected = 0;
  private sampledAuditWritesTotal = 0;
  private readonly unauthByReason = new Map<string, number>();
  private readonly authRateLimitAuditWindows = new Map<string, number>();

  constructor(options: {
    oauth: NovelOAuth21Server;
    storage: OAuthStorage;
    identityStore: IdentityStore;
    enableRemoteWrites?: boolean;
    permissionCheck?: PermissionEngineHook;
    rateLimitPerMinute?: number;
    unauthRateLimitPerBucket?: number;
    unauthGlobalLimitPerWindow?: number;
    unauthWindowMs?: number;
    unauthAuditIntervalMs?: number;
    maxUnauthAuditWritesPerWindow?: number;
    unauthLimiter?: BoundedMemoryRateLimiter;
    now?: () => number;
  }) {
    this.oauth = options.oauth;
    this.storage = options.storage;
    this.identityStore = options.identityStore;
    this.enableRemoteWrites = options.enableRemoteWrites === true;
    this.permissionCheck = options.permissionCheck;
    this.rateLimitPerMinute = options.rateLimitPerMinute ?? 60;
    this.unauthLimiter =
      options.unauthLimiter ??
      new BoundedMemoryRateLimiter({
        maxKeys: DEFAULT_MAX_LIMITER_KEYS,
        windowMs: options.unauthWindowMs ?? DEFAULT_UNAUTH_WINDOW_MS,
        maxPerBucket: options.unauthRateLimitPerBucket ?? DEFAULT_UNAUTH_BUCKET_LIMIT,
        maxGlobal: options.unauthGlobalLimitPerWindow ?? DEFAULT_UNAUTH_GLOBAL_LIMIT,
      });
    this.unauthAuditIntervalMs = options.unauthAuditIntervalMs ?? DEFAULT_UNAUTH_AUDIT_INTERVAL_MS;
    this.maxUnauthAuditWritesPerWindow = options.maxUnauthAuditWritesPerWindow ?? 1;
    this.nowFn = options.now ?? (() => Date.now());
  }

  getUnauthRejectionTelemetry(): UnauthRejectionTelemetry {
    const byReason: Record<string, number> = {};
    for (const [k, v] of this.unauthByReason.entries()) {
      byReason[k] = v;
    }
    return {
      totalRejected: this.totalUnauthRejected,
      byReason,
      lastWindowStart: this.unauthAuditWindowStart,
      sampledAuditWrites: this.sampledAuditWritesTotal,
    };
  }

  private async recordSampledUnauthEvent(reasonCode: string, requestId: string, now: number): Promise<void> {
    const safeReason = sanitizeAuditAction(reasonCode);
    this.totalUnauthRejected += 1;
    // Bound distinct reason keys so attackers cannot inflate in-memory map size.
    const trackedReason = this.unauthByReason.has(safeReason) || this.unauthByReason.size < 16 ? safeReason : 'other';
    this.unauthByReason.set(trackedReason, (this.unauthByReason.get(trackedReason) ?? 0) + 1);

    if (this.maxUnauthAuditWritesPerWindow <= 0) {
      return;
    }
    if (this.unauthAuditWindowStart === 0 || now - this.unauthAuditWindowStart >= this.unauthAuditIntervalMs) {
      this.unauthAuditWindowStart = now;
      this.unauthAuditWritesInWindow = 0;
    }
    if (this.unauthAuditWritesInWindow >= this.maxUnauthAuditWritesPerWindow) {
      return;
    }
    this.unauthAuditWritesInWindow += 1;
    this.sampledAuditWritesTotal += 1;
    await this.storage.recordAudit({
      auditId: randomOpaqueToken('aud_', 8),
      requestId,
      userId: null,
      clientId: null,
      layer: 'ai_host',
      action: 'mcp:auth_rejected',
      outcome: 'denied',
      reasonCode: trackedReason,
      createdAt: now,
    });
  }

  private shouldWriteAuthRateLimitAudit(key: string, now: number): boolean {
    const prev = this.authRateLimitAuditWindows.get(key);
    if (prev !== undefined && now - prev < 60_000) {
      return false;
    }
    if (this.authRateLimitAuditWindows.size >= DEFAULT_MAX_LIMITER_KEYS) {
      for (const [k, ts] of this.authRateLimitAuditWindows.entries()) {
        if (now - ts >= 60_000) {
          this.authRateLimitAuditWindows.delete(k);
        }
      }
      if (this.authRateLimitAuditWindows.size >= DEFAULT_MAX_LIMITER_KEYS) {
        return false;
      }
    }
    this.authRateLimitAuditWindows.set(key, now);
    return true;
  }

  private jsonRpcError(id: string | number | null | undefined, code: number, message: string, data?: unknown) {
    return {
      jsonrpc: '2.0' as const,
      id: id ?? null,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
  }

  async handleJsonRpc(input: {
    bearerToken: string;
    expectedAudience?: string;
    request: JsonRpcRequest;
    requestId?: string;
    /** Optional hashed, non-PII client bucket key for bounded pre-auth throttling (never raw IP). */
    clientBucketKey?: string;
  }): Promise<{ httpStatus: number; body: Record<string, unknown> | null; requestId: string }> {
    const requestId = sanitizeRequestId(input.requestId);
    const now = this.nowFn();
    const rawReq = input.request as unknown as Record<string, unknown> | null;
    const rpcId = rawReq && 'id' in rawReq ? (rawReq.id as string | number | null) : null;

    if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq) || rawReq.jsonrpc !== '2.0' || typeof rawReq.method !== 'string' || !rawReq.method.trim()) {
      return {
        httpStatus: 400,
        requestId,
        body: this.jsonRpcError(rpcId, -32600, 'Invalid JSON-RPC 2.0 request envelope.', { requestId }),
      };
    }

    const token = typeof input.bearerToken === 'string' ? input.bearerToken.trim() : '';
    const bucketKey = input.clientBucketKey ? input.clientBucketKey.slice(0, 32) : 'direct';

    // 1. Cheap pre-auth shape check & bounded in-memory limiter BEFORE any D1 token lookup or audit write.
    if (!token || !WELL_FORMED_BEARER_RE.test(token)) {
      const rl = this.unauthLimiter.check(bucketKey, now);
      if (!rl.allowed) {
        return {
          httpStatus: 429,
          requestId,
          body: this.jsonRpcError(rpcId, -32005, 'Too many unauthenticated requests. Retry shortly.', { requestId }),
        };
      }
      await this.recordSampledUnauthEvent(token ? 'malformed_token' : 'missing_token', requestId, now);
      return {
        httpStatus: 401,
        requestId,
        body: this.jsonRpcError(rpcId, -32001, 'Missing or malformed Bearer access token.', {
          code: 'invalid_token',
          requestId,
        }),
      };
    }

    // 2. Validate OAuth 2.1 Bearer token (never trusts client-supplied userId)
    let auth;
    try {
      auth = await this.oauth.validateAccessToken(token, input.expectedAudience);
    } catch (err) {
      const e = err instanceof OAuth21Error ? err : new OAuth21Error('invalid_token', 'Unauthorized', 401);
      const rl = this.unauthLimiter.check(bucketKey, now);
      await this.recordSampledUnauthEvent(e.errorCode, requestId, now);
      if (!rl.allowed) {
        return {
          httpStatus: 429,
          requestId,
          body: this.jsonRpcError(rpcId, -32005, 'Too many invalid authentication attempts. Retry shortly.', {
            requestId,
          }),
        };
      }
      return {
        httpStatus: e.httpStatus,
        requestId,
        body: this.jsonRpcError(rpcId, -32001, e.message, { code: e.errorCode, requestId }),
      };
    }

    // 3. Per-user + per-client durable D1 rate limiting (only for verified tokens)
    const rateKey = `mcp:${auth.userId}:${auth.clientId}`;
    const withinLimit = await this.storage.checkRateLimit(
      rateKey,
      this.rateLimitPerMinute,
      60_000,
      now
    );
    if (!withinLimit) {
      if (this.shouldWriteAuthRateLimitAudit(rateKey, now)) {
        await this.storage.recordAudit({
          auditId: randomOpaqueToken('aud_', 8),
          requestId,
          userId: auth.userId,
          clientId: auth.clientId,
          layer: 'ai_host',
          action: sanitizeAuditAction(`mcp:${String(input.request?.method ?? 'unknown')}`),
          outcome: 'rate_limited',
          reasonCode: 'RATE_LIMIT_EXCEEDED',
          createdAt: now,
        });
      }
      return {
        httpStatus: 429,
        requestId,
        body: this.jsonRpcError(rpcId, -32005, 'Rate limit exceeded. Retry shortly.', { requestId }),
      };
    }

    // 3. Verify internal user account is still active
    const user = await this.identityStore.getUserById(auth.userId);
    if (!user || user.status !== 'active' || user.revokedAt !== null) {
      return {
        httpStatus: 403,
        requestId,
        body: this.jsonRpcError(rpcId, -32003, 'Novel Agent user account is suspended or revoked.', { requestId }),
      };
    }

    const method = String(rawReq.method);
    const hasId = Object.prototype.hasOwnProperty.call(rawReq, 'id') && rawReq.id !== undefined;
    const params = (rawReq.params && typeof rawReq.params === 'object' && !Array.isArray(rawReq.params) ? rawReq.params : {}) as Record<string, unknown>;

    // Handle MCP JSON-RPC notifications (no id, e.g., notifications/initialized, notifications/cancelled)
    if (!hasId || method.startsWith('notifications/')) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        await this.storage.recordAudit({
          auditId: randomOpaqueToken('aud_', 8),
          requestId,
          userId: auth.userId,
          clientId: auth.clientId,
          layer: 'ai_host',
          action: `mcp:${method}`,
          outcome: 'accepted',
          reasonCode: null,
          createdAt: now,
        });
        return { httpStatus: 202, requestId, body: null };
      }
      if (!hasId) {
        return { httpStatus: 202, requestId, body: null };
      }
    }

    if (method === 'initialize') {
      const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const negotiated = (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
      return {
        httpStatus: 200,
        requestId,
        body: {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'novel-agent-remote-mcp', version: '5.4.0' },
          },
        },
      };
    }

    if (method === 'tools/list') {
      const authorizedTools = REMOTE_MCP_TOOLS.filter((t) => auth.scopes.includes(t.requiredScope));
      await this.storage.recordAudit({
        auditId: randomOpaqueToken('aud_', 8),
        requestId,
        userId: auth.userId,
        clientId: auth.clientId,
        layer: 'ai_host',
        action: 'mcp:tools/list',
        outcome: 'completed',
        reasonCode: null,
        createdAt: now,
      });
      return {
        httpStatus: 200,
        requestId,
        body: {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            tools: authorizedTools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params.name ?? '');
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;

      if (REMOTE_FORBIDDEN_TOOLS.has(toolName)) {
        await this.storage.recordAudit({
          auditId: randomOpaqueToken('aud_', 8),
          requestId,
          userId: auth.userId,
          clientId: auth.clientId,
          layer: 'ai_host',
          action: `tool:${toolName}`,
          outcome: 'blocked',
          reasonCode: 'FORBIDDEN_CAPABILITY',
          createdAt: now,
        });
        return {
          httpStatus: 403,
          requestId,
          body: this.jsonRpcError(rpcId, -32003, `Capability "${toolName}" is strictly forbidden.`, { requestId }),
        };
      }

      const tool = REMOTE_MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        return {
          httpStatus: 404,
          requestId,
          body: this.jsonRpcError(rpcId, -32601, `Unknown MCP tool "${toolName}".`, { requestId }),
        };
      }

      // 4. OAuth scope enforcement
      if (!auth.scopes.includes(tool.requiredScope)) {
        await this.storage.recordAudit({
          auditId: randomOpaqueToken('aud_', 8),
          requestId,
          userId: auth.userId,
          clientId: auth.clientId,
          layer: 'ai_host',
          action: `tool:${toolName}`,
          outcome: 'denied',
          reasonCode: 'INSUFFICIENT_SCOPE',
          createdAt: now,
        });
        return {
          httpStatus: 403,
          requestId,
          body: this.jsonRpcError(rpcId, -32003, `Insufficient OAuth scope; requires "${tool.requiredScope}".`, {
            code: 'insufficient_scope',
            requestId,
          }),
        };
      }

      // 5. Reject extra unexpected properties strictly (defense against parameter smuggling / userId spoofing)
      if (!tool.inputSchema.additionalProperties) {
        const allowedKeys = new Set(Object.keys(tool.inputSchema.properties));
        for (const k of Object.keys(args)) {
          if (!allowedKeys.has(k)) {
            return {
              httpStatus: 400,
              requestId,
              body: this.jsonRpcError(rpcId, -32602, `Unexpected parameter "${k}".`, { requestId }),
            };
          }
        }
      }
      for (const reqKey of tool.inputSchema.required ?? []) {
        if (typeof args[reqKey] !== 'string' || !String(args[reqKey]).trim()) {
          return {
            httpStatus: 400,
            requestId,
            body: this.jsonRpcError(rpcId, -32602, `Missing required string parameter "${reqKey}".`, { requestId }),
          };
        }
      }

      // 6. Defense-in-depth PermissionEngine check (OAuth scope NEVER overrides internal policy)
      if (this.permissionCheck) {
        const perm = await this.permissionCheck({
          userId: auth.userId,
          clientId: auth.clientId,
          toolName: tool.name,
          requiredScope: tool.requiredScope,
          accessMode: tool.accessMode,
          riskLevel: tool.riskLevel,
          args,
        });
        if (!perm.allowed) {
          await this.storage.recordAudit({
            auditId: randomOpaqueToken('aud_', 8),
            requestId,
            userId: auth.userId,
            clientId: auth.clientId,
            layer: 'ai_host',
            action: `tool:${toolName}`,
            outcome: 'blocked_by_permission',
            reasonCode: 'PERMISSION_ENGINE_DENIED',
            createdAt: now,
          });
          return {
            httpStatus: 403,
            requestId,
            body: this.jsonRpcError(rpcId, -32003, perm.reason || 'Denied by Permission Engine.', {
              code: 'permission_denied',
              requestId,
            }),
          };
        }
        if (perm.requiresApproval) {
          return {
            httpStatus: 403,
            requestId,
            body: this.jsonRpcError(rpcId, -32004, 'Explicit human approval is required for this operation.', {
              code: 'approval_required',
              requestId,
            }),
          };
        }
      }

      // 7. Hard ENABLE_REMOTE_WRITES gate & human approval requirement on mutating remote tools
      if (tool.accessMode === 'write') {
        if (!this.enableRemoteWrites) {
          await this.storage.recordAudit({
            auditId: randomOpaqueToken('aud_', 8),
            requestId,
            userId: auth.userId,
            clientId: auth.clientId,
            layer: 'ai_host',
            action: `tool:${toolName}`,
            outcome: 'blocked',
            reasonCode: 'REMOTE_WRITES_DISABLED',
            createdAt: now,
          });
          return {
            httpStatus: 403,
            requestId,
            body: this.jsonRpcError(
              rpcId,
              -32003,
              'Remote write operations are disabled (ENABLE_REMOTE_WRITES=false).',
              { code: 'remote_writes_disabled', requestId }
            ),
          };
        }
        return {
          httpStatus: 403,
          requestId,
          body: this.jsonRpcError(
            rpcId,
            -32004,
            'High-risk write operations require explicit out-of-band human approval regardless of OAuth scope.',
            { code: 'approval_required', requestId }
          ),
        };
      }

      // 8. Execute strictly scoped read or pending-local-request tools
      let rawPayload: unknown;
      if (tool.name === 'novel.profile.get') {
        const links = await this.identityStore.listIdentityLinksForUser(auth.userId);
        rawPayload = {
          userId: user.userId,
          displayName: user.displayName,
          emailVerified: user.emailVerified,
          linkedProviders: links.map((l) => l.provider),
          clientId: auth.clientId,
          grantedScopes: auth.scopes,
        };
      } else if (tool.name === 'novel.capabilities.list') {
        rawPayload = {
          remoteWritesEnabled: this.enableRemoteWrites,
          executionEnvironments: ['cloudflare_worker_remote', 'local_companion_user_started'],
          tools: REMOTE_MCP_TOOLS.filter((t) => auth.scopes.includes(t.requiredScope)).map((t) => ({
            name: t.name,
            accessMode: t.accessMode,
            riskLevel: t.riskLevel,
            requiresHumanApproval: t.requiresHumanApproval,
          })),
        };
      } else if (tool.name === 'novel.tasks.list') {
        const pendingLocal = await this.storage.listPendingLocalRequests(auth.userId);
        rawPayload = {
          userId: auth.userId,
          remoteWritesEnabled: this.enableRemoteWrites,
          pendingLocalRequests: pendingLocal.map((r) => ({
            requestId: r.requestId,
            capabilityId: r.capabilityId,
            status: r.status,
            createdAt: r.createdAt,
            expiresAt: r.expiresAt,
          })),
        };
      } else if (tool.name === 'novel.website.headers_status') {
        rawPayload = {
          available: true,
          mode: 'read_only_metadata',
          note: 'Use the Novel Agent Website Audit connector in browser_local mode for full live header inspection.',
          requestedUrl: typeof args.url === 'string' ? args.url.slice(0, 512) : null,
        };
      } else if (tool.name === 'novel.local.request_companion_action') {
        const pending = {
          requestId: randomOpaqueToken('lreq_', 10),
          userId: auth.userId,
          clientId: auth.clientId,
          capabilityId: String(args.capabilityId).trim().slice(0, 120),
          reason: String(args.reason).trim().slice(0, 320),
          status: 'pending' as const,
          createdAt: now,
          expiresAt: now + 15 * 60 * 1000,
        };
        await this.storage.savePendingLocalRequest(pending);
        rawPayload = {
          queued: true,
          requestId: pending.requestId,
          autoStarted: false,
          requiresLocalUserConfirmation: true,
          message:
            'Request queued for user confirmation in Novel Agent Settings → Local Execution Companion. Local companion was NOT started automatically.',
        };
      } else {
        rawPayload = { ok: false };
      }

      const sanitized = sanitizeRemoteOutput(rawPayload);
      await this.storage.recordAudit({
        auditId: randomOpaqueToken('aud_', 8),
        requestId,
        userId: auth.userId,
        clientId: auth.clientId,
        layer: 'ai_host',
        action: `tool:${toolName}`,
        outcome: 'completed',
        reasonCode: sanitized.flags.length > 0 ? sanitized.flags.join(',') : null,
        createdAt: now,
      });

      return {
        httpStatus: 200,
        requestId,
        body: {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  requestId,
                  untrusted: tool.name === 'novel.website.headers_status',
                  flags: sanitized.flags,
                  data: sanitized.value,
                }),
              },
            ],
            structuredContent: {
              requestId,
              flags: sanitized.flags,
              data: sanitized.value,
            },
          },
        },
      };
    }

    return {
      httpStatus: 400,
      requestId,
      body: this.jsonRpcError(rpcId, -32601, `Unsupported MCP method "${method}".`, { requestId }),
    };
  }
}
