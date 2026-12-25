export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface RemoteNovelSummary {
  id: string;
  title: string;
  genre?: string;
  updatedAt?: number;
}

export interface RemoteChapterRevision {
  id: string;
  timestamp: number;
  content: string;
  summary: string;
}

export interface RemoteChapterRecord {
  id: string;
  novelId: string;
  chapterNumber: number;
  title: string;
  content: string;
  wordCount: number;
  updatedAt: number;
  revisions?: RemoteChapterRevision[];
}

export interface RemoteStorageProvider {
  listProjects(userId: string): Promise<RemoteNovelSummary[]>;
  getProject(userId: string, projectId: string): Promise<RemoteNovelSummary | null>;
  listChapters(userId: string, projectId: string): Promise<RemoteChapterRecord[]>;
  getChapter(userId: string, projectId: string, chapterId: string): Promise<RemoteChapterRecord | null>;
  upsertChapter(userId: string, projectId: string, chapter: RemoteChapterRecord): Promise<RemoteChapterRecord>;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
}

export interface WorkerEnv {
  MCP_KV?: KVNamespaceLike;
  ALLOWED_ORIGIN?: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_REDIRECT_URIS?: string;
  ALLOWED_CLIENT_IDS?: string;
  FIREBASE_PROJECT_ID?: string;
  ENABLE_REMOTE_WRITES?: string;
  ALLOW_IN_MEMORY_KV_FOR_TESTS?: string;
  STORAGE_PROVIDER?: RemoteStorageProvider;
  VERIFY_ID_TOKEN?: (idToken: string) => Promise<VerifiedFirebaseUser | null>;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  userId: string;
  authorizedProjects: string[];
  familyId: string;
  createdAt: number;
}

interface AccessTokenRecord {
  tokenHash: string;
  refreshTokenHash: string;
  familyId: string;
  clientId: string;
  userId: string;
  scope: string;
  authorizedProjects: string[];
  expiresAt: number;
  revoked: boolean;
}

interface TokenFamilyRecord {
  familyId: string;
  userId: string;
  clientId: string;
  activeAccessTokenHash: string;
  activeRefreshTokenHash: string;
  sessionIds: string[];
  revoked: boolean;
}

interface McpSessionRecord {
  sessionId: string;
  userId: string;
  clientId: string;
  familyId: string;
  protocolVersion: string;
  createdAt: number;
}

interface RemotePendingApprovalRecord {
  approvalId: string;
  userId: string;
  clientId: string;
  projectId: string;
  chapterId: string;
  title: string;
  contentHash: string;
  expectedChapterUpdatedAt: number;
  previewDiff: {
    before: string;
    after: string;
    description: string;
  };
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  expiresAt: number;
}

const VALID_SCOPES = new Set(['mcp:read', 'mcp:write', 'drive:byos']);
const SUPPORTED_MCP_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const GOOGLE_SECURE_TOKEN_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

// Explicit test-only KV fallback (NEVER used in production when MCP_KV is missing)
const fallbackKvMap = new Map<string, { value: string; expiresAt?: number }>();

let cachedJwks: { keys: Array<JsonWebKey & { kid?: string }>; expiresAt: number } | null = null;

function resolveKV(env?: WorkerEnv, requestHostname = ''): KVNamespaceLike | null {
  if (env?.MCP_KV) return env.MCP_KV;
  const host = requestHostname.toLowerCase();
  const isHostedEdge = host.endsWith('.workers.dev') || host.endsWith('.pages.dev');
  if (!isHostedEdge && env?.ALLOW_IN_MEMORY_KV_FOR_TESTS === 'true') {
    return {
      async get(key: string) {
        const entry = fallbackKvMap.get(key);
        if (!entry) return null;
        if (entry.expiresAt && entry.expiresAt <= Date.now()) {
          fallbackKvMap.delete(key);
          return null;
        }
        return entry.value;
      },
      async put(key: string, value: string, options?: { expirationTtl?: number }) {
        const expiresAt = options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined;
        fallbackKvMap.set(key, { value, expiresAt });
      },
      async delete(key: string) {
        fallbackKvMap.delete(key);
      },
    };
  }
  return null;
}

export function resetWorkerMemoryStateForTests(): void {
  fallbackKvMap.clear();
  cachedJwks = null;
}

function randomBase64Url(prefix: string, bytesLen = 24): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return prefix + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hashTokenForKv(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function accessTokenKvKey(tokenOrHash: string, alreadyHashed = false): Promise<string> {
  return `oauth_at:${alreadyHashed ? tokenOrHash : await hashTokenForKv(tokenOrHash)}`;
}

async function refreshTokenKvKey(tokenOrHash: string, alreadyHashed = false): Promise<string> {
  return `oauth_rt:${alreadyHashed ? tokenOrHash : await hashTokenForKv(tokenOrHash)}`;
}

async function usedRefreshTokenKvKey(tokenOrHash: string, alreadyHashed = false): Promise<string> {
  return `oauth_rt_used:${alreadyHashed ? tokenOrHash : await hashTokenForKv(tokenOrHash)}`;
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeDriveLiteral(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function scrubSensitiveText(raw: unknown): string {
  const msg = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw || 'Internal error');
  return msg
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_DRIVE_TOKEN]')
    .replace(/mcp_(?:at|rt)_[A-Za-z0-9\-_]+/g, '[REDACTED_MCP_TOKEN]');
}

function getAllowedOrigins(env?: WorkerEnv): Set<string> {
  const origins = new Set<string>();
  const combined = [env?.ALLOWED_ORIGINS || '', env?.ALLOWED_ORIGIN || ''].join(',');
  for (const item of combined.split(',')) {
    const trimmed = item.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      origins.add(new URL(trimmed).origin);
    } catch {
      // Ignore malformed origin entries
    }
  }
  return origins;
}

function buildSecurityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  };
}

function evaluateCors(
  request: Request,
  requestOrigin: string,
  env?: WorkerEnv
): { allowed: boolean; headers: Record<string, string> } {
  const originHeader = request.headers.get('Origin');
  const baseHeaders = buildSecurityHeaders();
  if (!originHeader) {
    return { allowed: true, headers: baseHeaders };
  }

  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(originHeader).origin;
  } catch {
    return { allowed: false, headers: baseHeaders };
  }

  const allowlist = getAllowedOrigins(env);
  if (parsedOrigin === requestOrigin || allowlist.has(parsedOrigin)) {
    return {
      allowed: true,
      headers: {
        ...baseHeaders,
        'Access-Control-Allow-Origin': parsedOrigin,
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, X-BYOS-Drive-Token',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
      },
    };
  }

  return { allowed: false, headers: { ...baseHeaders, Vary: 'Origin' } };
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...buildSecurityHeaders(),
      ...extraHeaders,
    },
  });
}

function sseJsonRpcResponse(payload: unknown, extraHeaders: Record<string, string> = {}): Response {
  const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      ...buildSecurityHeaders(),
      'Cache-Control': 'no-cache, no-store',
      ...extraHeaders,
    },
  });
}

function isAllowedRedirectUri(rawUri: string, env?: WorkerEnv): boolean {
  if (!rawUri || rawUri.includes('#')) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }

  const isLoopback =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol === 'http:' && !isLoopback) {
    return false;
  }

  if (env?.ALLOWED_REDIRECT_URIS) {
    const allowedUris = env.ALLOWED_REDIRECT_URIS.split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (allowedUris.length > 0) {
      return allowedUris.some((allowed) => rawUri === allowed || rawUri.startsWith(`${allowed}/`));
    }
  }

  return true;
}

async function fetchGoogleJwks(forceRefresh = false): Promise<Array<JsonWebKey & { kid?: string }>> {
  if (!forceRefresh && cachedJwks && cachedJwks.expiresAt > Date.now()) {
    return cachedJwks.keys;
  }
  const res = await fetch(GOOGLE_SECURE_TOKEN_JWK_URL);
  if (!res.ok) {
    throw new Error(`Unable to fetch Firebase verification JWKs (${res.status}).`);
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const ttlMs = Math.min(3600, maxAgeMatch ? Number(maxAgeMatch[1]) : 300) * 1000;
  const body = (await res.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  cachedJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

async function verifyFirebaseIdToken(idToken: string, env?: WorkerEnv): Promise<VerifiedFirebaseUser | null> {
  if (!idToken || typeof idToken !== 'string') return null;

  if (env?.VERIFY_ID_TOKEN) {
    return env.VERIFY_ID_TOKEN(idToken);
  }

  const projectId = env?.FIREBASE_PROJECT_ID?.trim();
  if (!projectId) {
    return null;
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) return null;

  try {
    const headerJson = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payloadJson = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]))) as {
      iss?: string;
      aud?: string;
      sub?: string;
      email?: string;
      exp?: number;
      iat?: number;
      auth_time?: number;
    };

    if (headerJson.alg !== 'RS256' || !headerJson.kid) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payloadJson.iss !== `https://securetoken.google.com/${projectId}` ||
      payloadJson.aud !== projectId ||
      !payloadJson.sub ||
      typeof payloadJson.sub !== 'string' ||
      payloadJson.sub.length > 128 ||
      typeof payloadJson.exp !== 'number' ||
      payloadJson.exp <= nowSec ||
      (typeof payloadJson.iat === 'number' && payloadJson.iat > nowSec + 300) ||
      (typeof payloadJson.auth_time === 'number' && payloadJson.auth_time > nowSec + 300)
    ) {
      return null;
    }

    let keys = await fetchGoogleJwks(false);
    let matchingKey = keys.find((k) => k.kid === headerJson.kid);
    if (!matchingKey) {
      keys = await fetchGoogleJwks(true);
      matchingKey = keys.find((k) => k.kid === headerJson.kid);
    }
    if (!matchingKey) return null;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      matchingKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(parts[2]);
    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedData);
    if (!valid) return null;

    return {
      uid: payloadJson.sub,
      email: typeof payloadJson.email === 'string' ? payloadJson.email : undefined,
    };
  } catch {
    return null;
  }
}

async function authenticateFirebaseBearer(request: Request, env?: WorkerEnv): Promise<VerifiedFirebaseUser | null> {
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!bearer) return null;
  return verifyFirebaseIdToken(bearer, env);
}

async function parseRequestParams(request: Request): Promise<Record<string, any>> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const text = await request.text();
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  return request.json().catch(() => ({}));
}

async function revokeTokenFamily(kv: KVNamespaceLike, familyId: string): Promise<void> {
  const rawFam = await kv.get(`oauth_fam:${familyId}`);
  if (!rawFam) return;
  const fam = JSON.parse(rawFam) as TokenFamilyRecord;
  fam.revoked = true;
  if (fam.activeAccessTokenHash) {
    await kv.delete(await accessTokenKvKey(fam.activeAccessTokenHash, true));
  }
  if (fam.activeRefreshTokenHash) {
    await kv.delete(await refreshTokenKvKey(fam.activeRefreshTokenHash, true));
    await kv.put(await usedRefreshTokenKvKey(fam.activeRefreshTokenHash, true), familyId, { expirationTtl: 86400 });
  }
  for (const sid of fam.sessionIds || []) {
    await kv.delete(`mcp_sess:${sid}`);
  }
  await kv.put(`oauth_fam:${familyId}`, JSON.stringify(fam), { expirationTtl: 86400 });
}

// User-owned Google Drive API v3 BYOS adapter (no permanent server storage; token held only in caller RAM)
class WorkerGoogleDriveBYOSProvider implements RemoteStorageProvider {
  constructor(private driveToken: string) {}

  private async fetchDrive(url: string, init?: RequestInit) {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.driveToken}`,
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Google Drive API error (${res.status}): ${scrubSensitiveText(txt).slice(0, 180)}`);
    }
    return res.json();
  }

  private async findProjectDriveFileId(projectId: string): Promise<string | null> {
    const newName = escapeDriveLiteral(`novel-agent-project-${projectId}.json`);
    const legacyName = escapeDriveLiteral(`ai-novel-project-${projectId}.json`);
    const q = encodeURIComponent(`(name = '${newName}' or name = '${legacyName}') and trashed = false`);
    const data = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
    return data.files?.[0]?.id || null;
  }

  async listProjects(): Promise<RemoteNovelSummary[]> {
    const q = encodeURIComponent(
      "(name contains 'novel-agent-project-' or name contains 'ai-novel-project-') and mimeType = 'application/json' and trashed = false"
    );
    const data = await this.fetchDrive(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)`
    );
    const files = Array.isArray(data.files) ? data.files : [];
    const results: RemoteNovelSummary[] = [];
    for (const file of files) {
      const content = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`).catch(
        () => null
      );
      if (content?.novel?.id) {
        results.push({
          id: content.novel.id,
          title: content.novel.title || file.name,
          genre: content.novel.genre,
          updatedAt: content.novel.updatedAt,
        });
      }
    }
    return results;
  }

  async getProject(_userId: string, projectId: string): Promise<RemoteNovelSummary | null> {
    const list = await this.listProjects();
    return list.find((p) => p.id === projectId) || null;
  }

  async listChapters(_userId: string, projectId: string): Promise<RemoteChapterRecord[]> {
    const fileId = await this.findProjectDriveFileId(projectId);
    if (!fileId) return [];
    const bundle = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return Array.isArray(bundle?.chapters) ? bundle.chapters : [];
  }

  async getChapter(userId: string, projectId: string, chapterId: string): Promise<RemoteChapterRecord | null> {
    const chapters = await this.listChapters(userId, projectId);
    return chapters.find((c) => c.id === chapterId) || null;
  }

  async upsertChapter(_userId: string, projectId: string, chapter: RemoteChapterRecord): Promise<RemoteChapterRecord> {
    const fileId = await this.findProjectDriveFileId(projectId);
    if (!fileId) {
      throw new Error(`Project bundle for ${projectId} not found in Google Drive.`);
    }
    const bundle = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    const chapters: RemoteChapterRecord[] = Array.isArray(bundle?.chapters) ? bundle.chapters : [];
    const idx = chapters.findIndex((c) => c.id === chapter.id);
    if (idx >= 0) chapters[idx] = chapter;
    else chapters.push(chapter);
    bundle.chapters = chapters;
    bundle.format = 'novel-agent-byos-v1';
    bundle.updatedAt = Date.now();

    await this.fetchDrive(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    return chapter;
  }
}

const REMOTE_TOOL_SCHEMAS = [
  {
    name: 'list_projects',
    description: 'List novel projects stored in the user-authorized BYOS remote storage.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_chapters',
    description: 'List chapters for an authorized novel project.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_chapter',
    description: 'Read a chapter from an authorized novel project.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, chapterId: { type: 'string' } },
      required: ['projectId', 'chapterId'],
    },
  },
  {
    name: 'update_chapter',
    description:
      'Propose or apply an owner-approved chapter update in BYOS remote storage (disabled by default; requires ENABLE_REMOTE_WRITES=true, mcp:write scope, and out-of-band SHA-256 bound approval).',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        chapterId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        approvalId: { type: 'string' },
      },
      required: ['projectId', 'chapterId'],
    },
  },
];

function hasWriteScope(scope: string): boolean {
  return scope.split(/\s+/).some((s) => s === 'mcp:write' || s === 'read-write');
}

function isRemoteWritesEnabled(env?: WorkerEnv): boolean {
  return env?.ENABLE_REMOTE_WRITES === 'true';
}

function isProjectAuthorized(authorizedProjects: string[], projectId: string): boolean {
  return authorizedProjects.includes('*') || authorizedProjects.includes(projectId);
}

export default {
  async fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const corsCheck = evaluateCors(request, origin, env);
    const cors = corsCheck.headers;

    if (!corsCheck.allowed) {
      return jsonResponse(
        { error: 'origin_not_allowed', error_description: 'Origin is not permitted by CORS allowlist.' },
        403,
        cors
      );
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // RFC 9728 Protected Resource Metadata
    if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
      return jsonResponse(
        {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ['mcp:read', 'mcp:write', 'drive:byos'],
          bearer_methods_supported: ['header'],
        },
        200,
        cors
      );
    }

    // RFC 8414 OAuth 2.1 Authorization Server Metadata
    if (request.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      return jsonResponse(
        {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['mcp:read', 'mcp:write', 'drive:byos'],
        },
        200,
        cors
      );
    }

    // Experimental A2A Discovery Card
    if (request.method === 'GET' && url.pathname === '/.well-known/agent.json') {
      return jsonResponse(
        {
          agentId: 'novel-agent-v1',
          name: 'Novel Agent Literary Agent',
          version: '1.0.0',
          experimental: true,
          status: 'experimental-discovery-only',
          supportsTaskExecution: false,
          capabilities: ['novel-authoring', 'continuity-checking'],
          endpoint: `${origin}/mcp`,
          supportedProtocols: ['mcp-streamable-http', 'json-rpc-2.0'],
        },
        200,
        cors
      );
    }

    const kv = resolveKV(env, url.hostname);
    if (!kv) {
      return jsonResponse(
        {
          error: 'kv_not_configured',
          error_description: 'Cloudflare KV binding MCP_KV is required; refusing insecure isolate-local fallback.',
        },
        503,
        cors
      );
    }

    // OAuth 2.1 PKCE Authorize Endpoint
    if (url.pathname === '/oauth/authorize' && request.method === 'GET') {
      const clientId = String(url.searchParams.get('client_id') || '').trim();
      const redirectUri = String(url.searchParams.get('redirect_uri') || '').trim();
      const codeChallenge = String(url.searchParams.get('code_challenge') || '').trim();
      const codeChallengeMethod = String(url.searchParams.get('code_challenge_method') || '').trim();
      const responseType = String(url.searchParams.get('response_type') || 'code').trim();
      const scope = String(url.searchParams.get('scope') || 'mcp:read').trim();
      const state = String(url.searchParams.get('state') || '').trim();

      if (!clientId || !redirectUri || !codeChallenge || responseType !== 'code') {
        return jsonResponse(
          {
            error: 'invalid_request',
            error_description: 'client_id, redirect_uri, code_challenge, and response_type=code are required.',
          },
          400,
          cors
        );
      }
      if (codeChallengeMethod !== 'S256') {
        return jsonResponse(
          { error: 'invalid_request', error_description: 'OAuth 2.1 requires code_challenge_method=S256.' },
          400,
          cors
        );
      }
      if (!isAllowedRedirectUri(redirectUri, env)) {
        return jsonResponse(
          { error: 'invalid_redirect_uri', error_description: 'Redirect URI scheme or host is not permitted.' },
          400,
          cors
        );
      }

      const accept = (request.headers.get('Accept') || '').toLowerCase();
      if (accept.includes('application/json') && !accept.includes('text/html')) {
        return jsonResponse(
          {
            error: 'authentication_required',
            error_description: 'Authenticate with Firebase ID token via POST /oauth/authorize to grant consent.',
          },
          401,
          cors
        );
      }

      const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Novel Agent — OAuth 2.1 Authorization</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#121110;color:#f5f2eb;padding:32px;max-width:640px;margin:0 auto;">
  <h1 style="margin-bottom:8px;">Novel Agent OAuth 2.1 Consent</h1>
  <p style="color:#b8b0a4;">Sign in with your Novel Agent Firebase account and submit a verified consent request to authorize this client.</p>
  <div style="border:1px solid #2e2a25;border-radius:10px;padding:16px;background:#1b1916;">
    <p><strong>Client ID:</strong> ${escapeHtml(clientId)}</p>
    <p><strong>Redirect URI:</strong> ${escapeHtml(redirectUri)}</p>
    <p><strong>Requested Scope:</strong> ${escapeHtml(scope)}</p>
    <p><strong>State:</strong> ${escapeHtml(state || '(none)')}</p>
  </div>
</body>
</html>`;
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          ...cors,
        },
      });
    }

    if (url.pathname === '/oauth/authorize' && request.method === 'POST') {
      const verifiedUser = await authenticateFirebaseBearer(request, env);
      if (!verifiedUser) {
        return jsonResponse(
          {
            error: 'unauthorized',
            error_description: 'Valid Firebase Authentication Bearer ID token is required to authorize OAuth access.',
          },
          401,
          cors
        );
      }

      const params = await parseRequestParams(request);
      if (params.user_id && String(params.user_id) !== verifiedUser.uid) {
        return jsonResponse(
          {
            error: 'access_denied',
            error_description: 'Caller-supplied user_id does not match verified Firebase user identity.',
          },
          403,
          cors
        );
      }
      if (params.drive_access_token) {
        return jsonResponse(
          {
            error: 'invalid_request',
            error_description: 'Do not send Google Drive tokens to /oauth/authorize; pass X-BYOS-Drive-Token per request.',
          },
          400,
          cors
        );
      }

      const clientId = String(params.client_id || '').trim();
      const redirectUri = String(params.redirect_uri || '').trim();
      const codeChallenge = String(params.code_challenge || '').trim();
      const codeChallengeMethod = String(params.code_challenge_method || '').trim();
      const state = params.state ? String(params.state) : null;

      if (!clientId || !redirectUri || !codeChallenge) {
        return jsonResponse(
          { error: 'invalid_request', error_description: 'client_id, redirect_uri, and code_challenge are required.' },
          400,
          cors
        );
      }
      if (env.ALLOWED_CLIENT_IDS) {
        const allowedClients = env.ALLOWED_CLIENT_IDS.split(',').map((c) => c.trim()).filter(Boolean);
        if (allowedClients.length > 0 && !allowedClients.includes(clientId)) {
          return jsonResponse({ error: 'unauthorized_client', error_description: 'Client ID is not registered.' }, 400, cors);
        }
      }
      if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9\-_]{43,128}$/.test(codeChallenge)) {
        return jsonResponse(
          { error: 'invalid_request', error_description: 'OAuth 2.1 requires a valid S256 code_challenge and code_challenge_method=S256.' },
          400,
          cors
        );
      }
      if (!isAllowedRedirectUri(redirectUri, env)) {
        return jsonResponse(
          { error: 'invalid_redirect_uri', error_description: 'Redirect URI scheme or host is not permitted.' },
          400,
          cors
        );
      }

      const requestedScopes = String(params.scope || 'mcp:read')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const invalidScopes = requestedScopes.filter((s) => !VALID_SCOPES.has(s));
      if (invalidScopes.length > 0) {
        return jsonResponse(
          { error: 'invalid_scope', error_description: `Unsupported scope(s): ${invalidScopes.join(', ')}` },
          400,
          cors
        );
      }

      const finalScopes = Array.from(new Set(requestedScopes.length > 0 ? requestedScopes : ['mcp:read']));
      if (finalScopes.includes('mcp:write') && params.write_consent_granted !== true) {
        return jsonResponse(
          {
            error: 'invalid_scope',
            error_description: 'Read-only scope is default; mcp:write requires explicit write_consent_granted=true.',
          },
          403,
          cors
        );
      }

      const authorizedProjects = Array.isArray(params.authorized_projects)
        ? params.authorized_projects.map(String).map((s) => s.trim()).filter(Boolean)
        : String(params.authorized_projects || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

      if (authorizedProjects.length === 0) {
        return jsonResponse(
          {
            error: 'invalid_request',
            error_description: 'Explicit authorized_projects list is required; wildcard access is disabled by default.',
          },
          400,
          cors
        );
      }
      if (authorizedProjects.includes('*') && params.allow_all_projects !== true) {
        return jsonResponse(
          {
            error: 'invalid_request',
            error_description: 'Wildcard project scope (*) requires explicit allow_all_projects=true.',
          },
          403,
          cors
        );
      }

      const code = randomBase64Url('auth_code_', 24);
      const familyId = randomBase64Url('fam_', 16);
      const record: AuthCodeRecord = {
        code,
        clientId,
        redirectUri,
        codeChallenge,
        scope: finalScopes.join(' '),
        userId: verifiedUser.uid,
        authorizedProjects,
        familyId,
        createdAt: Date.now(),
      };
      await kv.put(`oauth_code:${code}`, JSON.stringify(record), { expirationTtl: 300 });

      const redirectTarget = new URL(redirectUri);
      redirectTarget.searchParams.set('code', code);
      if (state) redirectTarget.searchParams.set('state', state);

      const accept = (request.headers.get('Accept') || '').toLowerCase();
      if (accept.includes('application/json')) {
        return jsonResponse(
          { code, state, redirect_uri: redirectUri, redirect_to: redirectTarget.toString() },
          200,
          cors
        );
      }

      return new Response(null, {
        status: 302,
        headers: {
          Location: redirectTarget.toString(),
          ...cors,
        },
      });
    }

    // OAuth 2.1 PKCE Token Endpoint
    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      const body = await parseRequestParams(request);

      if (body.grant_type === 'authorization_code') {
        const code = String(body.code || '');
        const verifier = String(body.code_verifier || '');
        const clientId = String(body.client_id || '');
        const redirectUri = String(body.redirect_uri || '');

        const raw = await kv.get(`oauth_code:${code}`);
        if (!raw) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code.' }, 400, cors);
        }
        await kv.delete(`oauth_code:${code}`);
        const record = JSON.parse(raw) as AuthCodeRecord;

        if (Date.now() - record.createdAt > 5 * 60 * 1000) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Authorization code expired.' }, 400, cors);
        }
        if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Client ID or redirect URI mismatch.' }, 400, cors);
        }
        if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier format.' }, 400, cors);
        }
        const computedChallenge = await sha256Base64Url(verifier);
        if (!constantTimeEquals(computedChallenge, record.codeChallenge)) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'PKCE verification failed.' }, 400, cors);
        }

        const expiresIn = 3600;
        const accessToken = randomBase64Url('mcp_at_', 24);
        const refreshToken = randomBase64Url('mcp_rt_', 24);
        const accessHash = await hashTokenForKv(accessToken);
        const refreshHash = await hashTokenForKv(refreshToken);
        const tokenRec: AccessTokenRecord = {
          tokenHash: accessHash,
          refreshTokenHash: refreshHash,
          familyId: record.familyId,
          clientId: record.clientId,
          userId: record.userId,
          scope: record.scope,
          authorizedProjects: record.authorizedProjects,
          expiresAt: Date.now() + expiresIn * 1000,
          revoked: false,
        };
        const familyRec: TokenFamilyRecord = {
          familyId: record.familyId,
          userId: record.userId,
          clientId: record.clientId,
          activeAccessTokenHash: accessHash,
          activeRefreshTokenHash: refreshHash,
          sessionIds: [],
          revoked: false,
        };
        await kv.put(await accessTokenKvKey(accessHash, true), JSON.stringify(tokenRec), { expirationTtl: expiresIn });
        await kv.put(await refreshTokenKvKey(refreshHash, true), accessHash, { expirationTtl: 86400 });
        await kv.put(`oauth_fam:${record.familyId}`, JSON.stringify(familyRec), { expirationTtl: 86400 });

        return jsonResponse(
          {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: expiresIn,
            refresh_token: refreshToken,
            scope: record.scope,
          },
          200,
          cors
        );
      }

      if (body.grant_type === 'refresh_token') {
        const refreshToken = String(body.refresh_token || '');
        const clientId = String(body.client_id || '');
        if (!refreshToken) {
          return jsonResponse({ error: 'invalid_request', error_description: 'refresh_token is required.' }, 400, cors);
        }

        const refreshHash = await hashTokenForKv(refreshToken);

        // Refresh token reuse detection -> revoke entire family
        const reusedFamilyId = await kv.get(await usedRefreshTokenKvKey(refreshHash, true));
        if (reusedFamilyId) {
          await revokeTokenFamily(kv, reusedFamilyId);
          return jsonResponse(
            {
              error: 'invalid_grant',
              error_description: 'Refresh token reuse detected; token family and active sessions have been revoked.',
            },
            400,
            cors
          );
        }

        const prevAccessHash = await kv.get(await refreshTokenKvKey(refreshHash, true));
        if (!prevAccessHash) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Invalid or revoked refresh token.' }, 400, cors);
        }
        const rawTok = await kv.get(await accessTokenKvKey(prevAccessHash, true));
        await kv.delete(await refreshTokenKvKey(refreshHash, true));
        await kv.delete(await accessTokenKvKey(prevAccessHash, true));

        if (!rawTok) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Session expired.' }, 400, cors);
        }
        const oldRec = JSON.parse(rawTok) as AccessTokenRecord;
        await kv.put(await usedRefreshTokenKvKey(refreshHash, true), oldRec.familyId, { expirationTtl: 86400 });

        if (clientId && clientId !== oldRec.clientId) {
          await revokeTokenFamily(kv, oldRec.familyId);
          return jsonResponse({ error: 'invalid_grant', error_description: 'Client ID mismatch during refresh.' }, 400, cors);
        }

        const rawFam = await kv.get(`oauth_fam:${oldRec.familyId}`);
        const fam = rawFam ? (JSON.parse(rawFam) as TokenFamilyRecord) : null;
        if (oldRec.revoked || fam?.revoked) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Token family was revoked.' }, 400, cors);
        }

        const expiresIn = 3600;
        const accessToken = randomBase64Url('mcp_at_', 24);
        const nextRefresh = randomBase64Url('mcp_rt_', 24);
        const nextAccessHash = await hashTokenForKv(accessToken);
        const nextRefreshHash = await hashTokenForKv(nextRefresh);
        const nextRec: AccessTokenRecord = {
          ...oldRec,
          tokenHash: nextAccessHash,
          refreshTokenHash: nextRefreshHash,
          expiresAt: Date.now() + expiresIn * 1000,
          revoked: false,
        };
        if (fam) {
          fam.activeAccessTokenHash = nextAccessHash;
          fam.activeRefreshTokenHash = nextRefreshHash;
          await kv.put(`oauth_fam:${oldRec.familyId}`, JSON.stringify(fam), { expirationTtl: 86400 });
        }
        await kv.put(await accessTokenKvKey(nextAccessHash, true), JSON.stringify(nextRec), { expirationTtl: expiresIn });
        await kv.put(await refreshTokenKvKey(nextRefreshHash, true), nextAccessHash, { expirationTtl: 86400 });

        return jsonResponse(
          {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: expiresIn,
            refresh_token: nextRefresh,
            scope: oldRec.scope,
          },
          200,
          cors
        );
      }

      return jsonResponse({ error: 'unsupported_grant_type' }, 400, cors);
    }

    // RFC 7009 OAuth Token Revocation Endpoint (supports form-urlencoded & JSON)
    if (url.pathname === '/oauth/revoke' && request.method === 'POST') {
      const body = await parseRequestParams(request);
      const token = String(body.token || '');
      if (token) {
        const tokenHash = await hashTokenForKv(token);
        const rawAt = await kv.get(await accessTokenKvKey(tokenHash, true));
        if (rawAt) {
          const rec = JSON.parse(rawAt) as AccessTokenRecord;
          await revokeTokenFamily(kv, rec.familyId);
        } else {
          const linkedAtHash = await kv.get(await refreshTokenKvKey(tokenHash, true));
          if (linkedAtHash) {
            const rawLinkedAt = await kv.get(await accessTokenKvKey(linkedAtHash, true));
            if (rawLinkedAt) {
              const rec = JSON.parse(rawLinkedAt) as AccessTokenRecord;
              await revokeTokenFamily(kv, rec.familyId);
            } else {
              await kv.delete(await accessTokenKvKey(linkedAtHash, true));
              await kv.delete(await refreshTokenKvKey(tokenHash, true));
            }
          }
        }
      }
      return jsonResponse({ revoked: true }, 200, cors);
    }

    // Authenticated Out-of-Band Approval Endpoints for Remote Writes
    if (url.pathname === '/api/approvals' && request.method === 'GET') {
      const verifiedUser = await authenticateFirebaseBearer(request, env);
      if (!verifiedUser) {
        return jsonResponse({ error: 'unauthorized', error_description: 'Firebase ID token required.' }, 401, cors);
      }
      const rawList = await kv.get(`user_apprs:${verifiedUser.uid}`);
      const ids: string[] = rawList ? JSON.parse(rawList) : [];
      const active: RemotePendingApprovalRecord[] = [];
      const keptIds: string[] = [];
      for (const id of ids) {
        const rawAppr = await kv.get(`remote_appr:${id}`);
        if (!rawAppr) continue;
        const appr = JSON.parse(rawAppr) as RemotePendingApprovalRecord;
        if (appr.userId === verifiedUser.uid && appr.status === 'pending' && appr.expiresAt > Date.now()) {
          active.push(appr);
          keptIds.push(id);
        }
      }
      await kv.put(`user_apprs:${verifiedUser.uid}`, JSON.stringify(keptIds), { expirationTtl: 600 });
      return jsonResponse({ approvals: active }, 200, cors);
    }

    const apprMatch = /^\/api\/approvals\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
    if (apprMatch && request.method === 'POST') {
      const verifiedUser = await authenticateFirebaseBearer(request, env);
      if (!verifiedUser) {
        return jsonResponse({ error: 'unauthorized', error_description: 'Firebase ID token required.' }, 401, cors);
      }
      const [, approvalId, action] = apprMatch;
      const rawAppr = await kv.get(`remote_appr:${approvalId}`);
      if (!rawAppr) {
        return jsonResponse({ error: 'not_found', error_description: 'Approval request not found or expired.' }, 404, cors);
      }
      const appr = JSON.parse(rawAppr) as RemotePendingApprovalRecord;
      if (appr.userId !== verifiedUser.uid) {
        return jsonResponse({ error: 'forbidden', error_description: 'Approval belongs to another user.' }, 403, cors);
      }
      if (appr.expiresAt <= Date.now()) {
        await kv.delete(`remote_appr:${approvalId}`);
        return jsonResponse({ error: 'expired', error_description: 'Approval request expired.' }, 410, cors);
      }

      if (action === 'reject') {
        await kv.delete(`remote_appr:${approvalId}`);
        return jsonResponse({ approvalId, status: 'rejected' }, 200, cors);
      }

      if (appr.status !== 'pending') {
        return jsonResponse(
          { error: 'invalid_status', error_description: `Approval is already ${appr.status} and cannot be approved again.` },
          409,
          cors
        );
      }

      const body = await parseRequestParams(request);
      const expectedContentHash = typeof body.expectedContentHash === 'string' ? body.expectedContentHash.trim() : '';
      if (!expectedContentHash) {
        return jsonResponse(
          { error: 'missing_content_hash', error_description: 'expectedContentHash is required to approve a write operation.' },
          400,
          cors
        );
      }
      if (!constantTimeEquals(expectedContentHash, appr.contentHash)) {
        return jsonResponse(
          { error: 'hash_mismatch', error_description: 'Expected contentHash does not match pending approval payload.' },
          409,
          cors
        );
      }

      appr.status = 'approved';
      await kv.put(`remote_appr:${approvalId}`, JSON.stringify(appr), { expirationTtl: 300 });
      return jsonResponse(
        {
          approvalId: appr.approvalId,
          status: 'approved',
          contentHash: appr.contentHash,
          projectId: appr.projectId,
          chapterId: appr.chapterId,
        },
        200,
        cors
      );
    }

    // Streamable HTTP MCP Endpoint (/mcp)
    if (url.pathname === '/mcp') {
      const authHeader = request.headers.get('Authorization') || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const wwwAuthHeader = {
        ...cors,
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      };

      if (!bearer) {
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Missing Bearer access token' }, id: null },
          401,
          wwwAuthHeader
        );
      }

      const bearerHash = await hashTokenForKv(bearer);
      const bearerKey = await accessTokenKvKey(bearerHash, true);
      const rawTok = await kv.get(bearerKey);
      if (!rawTok) {
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Invalid, expired, or revoked access token' }, id: null },
          401,
          wwwAuthHeader
        );
      }
      const tokenRec = JSON.parse(rawTok) as AccessTokenRecord;
      const rawFam = await kv.get(`oauth_fam:${tokenRec.familyId}`);
      const fam = rawFam ? (JSON.parse(rawFam) as TokenFamilyRecord) : null;
      if (tokenRec.revoked || fam?.revoked || tokenRec.expiresAt <= Date.now()) {
        await kv.delete(bearerKey);
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Access token expired or revoked' }, id: null },
          401,
          wwwAuthHeader
        );
      }

      if (request.method === 'DELETE') {
        const sid = request.headers.get('Mcp-Session-Id');
        if (sid) {
          const rawSess = await kv.get(`mcp_sess:${sid}`);
          if (rawSess) {
            const sess = JSON.parse(rawSess) as McpSessionRecord;
            if (sess.userId !== tokenRec.userId || sess.clientId !== tokenRec.clientId) {
              return jsonResponse({ error: 'Session does not belong to token client/user.' }, 403, cors);
            }
          }
          await kv.delete(`mcp_sess:${sid}`);
        }
        return new Response(null, { status: 204, headers: cors });
      }

      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405, { ...cors, Allow: 'POST, DELETE, OPTIONS' });
      }

      const rpc = await request.json().catch(() => null);
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return jsonResponse(
          { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } },
          400,
          cors
        );
      }

      const acceptHeader = (request.headers.get('Accept') || '').toLowerCase();
      const wantsSse = acceptHeader.includes('text/event-stream');
      const reply = (payload: unknown, extraHeaders: Record<string, string> = {}) => {
        if (wantsSse) return sseJsonRpcResponse(payload, { ...cors, ...extraHeaders });
        return jsonResponse(payload, 200, { ...cors, ...extraHeaders });
      };

      // 1. initialize
      if (rpc.method === 'initialize') {
        const requestedVersion =
          typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion.trim() : '2025-03-26';
        const negotiatedVersion = SUPPORTED_MCP_VERSIONS.has(requestedVersion) ? requestedVersion : '2025-03-26';
        const sessionId = randomBase64Url('mcp_sess_', 16);
        const session: McpSessionRecord = {
          sessionId,
          userId: tokenRec.userId,
          clientId: tokenRec.clientId,
          familyId: tokenRec.familyId,
          protocolVersion: negotiatedVersion,
          createdAt: Date.now(),
        };
        await kv.put(`mcp_sess:${sessionId}`, JSON.stringify(session), { expirationTtl: 86400 });
        if (fam) {
          fam.sessionIds = Array.from(new Set([...(fam.sessionIds || []), sessionId]));
          await kv.put(`oauth_fam:${tokenRec.familyId}`, JSON.stringify(fam), { expirationTtl: 86400 });
        }
        return reply(
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'Novel Agent Remote MCP', version: '1.0.0' },
            },
          },
          { 'Mcp-Session-Id': sessionId }
        );
      }

      // 2. JSON-RPC notifications (notifications/initialized, notifications/cancelled, etc.)
      if (rpc.method.startsWith('notifications/') || rpc.id === undefined) {
        const notifSessionId = request.headers.get('Mcp-Session-Id');
        if (notifSessionId) {
          const rawSess = await kv.get(`mcp_sess:${notifSessionId}`);
          if (!rawSess) {
            return jsonResponse({ error: 'Invalid or expired Mcp-Session-Id.' }, 400, cors);
          }
          const sess = JSON.parse(rawSess) as McpSessionRecord;
          if (sess.userId !== tokenRec.userId || sess.clientId !== tokenRec.clientId || sess.familyId !== tokenRec.familyId) {
            return jsonResponse({ error: 'Session user/client mismatch.' }, 403, cors);
          }
          return new Response(null, { status: 202, headers: { ...cors, 'Mcp-Session-Id': notifSessionId } });
        }
        return new Response(null, { status: 202, headers: cors });
      }

      // Enforce initialized Mcp-Session-Id bound to userId + clientId + familyId
      const sessionId = request.headers.get('Mcp-Session-Id');
      if (!sessionId) {
        return reply({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32002, message: 'Server not initialized: missing Mcp-Session-Id header. Call initialize first.' },
        });
      }
      const rawSession = await kv.get(`mcp_sess:${sessionId}`);
      if (!rawSession) {
        return reply({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32002, message: 'Invalid or expired Mcp-Session-Id.' },
        });
      }
      const session = JSON.parse(rawSession) as McpSessionRecord;
      if (
        session.userId !== tokenRec.userId ||
        session.clientId !== tokenRec.clientId ||
        session.familyId !== tokenRec.familyId
      ) {
        return jsonResponse(
          { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Session user/client mismatch.' } },
          403,
          cors
        );
      }

      const sessionReply = (payload: unknown, extraHeaders: Record<string, string> = {}) =>
        reply(payload, { 'Mcp-Session-Id': sessionId, ...extraHeaders });

      if (rpc.method === 'ping') {
        return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, result: {} });
      }

      // 3. tools/list
      if (rpc.method === 'tools/list') {
        const allowWrite = hasWriteScope(tokenRec.scope) && isRemoteWritesEnabled(env);
        const tools = REMOTE_TOOL_SCHEMAS.filter((t) => t.readOnly || allowWrite);
        return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, result: { tools } });
      }

      // Resolve user-bound BYOS storage provider (NEVER browser IndexedDB, NEVER KV-stored Drive tokens)
      const driveToken = request.headers.get('X-BYOS-Drive-Token');
      const storageProvider: RemoteStorageProvider | null =
        env.STORAGE_PROVIDER || (driveToken ? new WorkerGoogleDriveBYOSProvider(driveToken) : null);

      const requireStorage = () => {
        if (!storageProvider) {
          throw new Error(
            'NO_REMOTE_STORAGE_BOUND: Remote MCP cannot access browser IndexedDB while the browser is closed. Pass an ephemeral X-BYOS-Drive-Token header for your Google Drive BYOS.'
          );
        }
        return storageProvider;
      };

      // 4. resources/list & resources/read
      if (rpc.method === 'resources/list') {
        try {
          const store = requireStorage();
          const projects = (await store.listProjects(tokenRec.userId)).filter((p) =>
            isProjectAuthorized(tokenRec.authorizedProjects, p.id)
          );
          const resources = projects.map((p) => ({
            uri: `novel://${p.id}/overview`,
            name: `${p.title} (Remote BYOS)`,
            mimeType: 'application/json',
          }));
          return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, result: { resources } });
        } catch (err: any) {
          return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32000, message: scrubSensitiveText(err) } });
        }
      }

      if (rpc.method === 'resources/read') {
        try {
          const uri = String(rpc.params?.uri || '');
          const match = /^novel:\/\/([^/]+)\/overview$/.exec(uri);
          if (!match) {
            return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32602, message: 'Invalid resource URI.' } });
          }
          const projectId = match[1];
          if (!isProjectAuthorized(tokenRec.authorizedProjects, projectId)) {
            return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Project access denied.' } });
          }
          const store = requireStorage();
          const project = await store.getProject(tokenRec.userId, projectId);
          if (!project) {
            return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Project not found.' } });
          }
          return sessionReply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(project) }] },
          });
        } catch (err: any) {
          return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32000, message: scrubSensitiveText(err) } });
        }
      }

      // 5. tools/call
      if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name || '');
        const args = (rpc.params?.arguments || {}) as Record<string, any>;
        const schema = REMOTE_TOOL_SCHEMAS.find((t) => t.name === toolName);
        if (!schema) {
          return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
        }
        if (!schema.readOnly && !isRemoteWritesEnabled(env)) {
          return sessionReply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: {
              code: -32003,
              message: 'Remote writes are disabled by server policy (ENABLE_REMOTE_WRITES=false).',
            },
          });
        }
        if (!schema.readOnly && !hasWriteScope(tokenRec.scope)) {
          return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Forbidden: mcp:write scope required.' } });
        }
        if (args.projectId && !isProjectAuthorized(tokenRec.authorizedProjects, String(args.projectId))) {
          return sessionReply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: { code: -32003, message: `Access denied for project ${args.projectId}.` },
          });
        }

        try {
          const store = requireStorage();

          if (toolName === 'list_projects') {
            const projects = (await store.listProjects(tokenRec.userId)).filter((p) =>
              isProjectAuthorized(tokenRec.authorizedProjects, p.id)
            );
            return sessionReply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(projects) }], structuredContent: { projects } },
            });
          }

          if (toolName === 'list_chapters') {
            if (!args.projectId || typeof args.projectId !== 'string') {
              return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32602, message: 'projectId is required.' } });
            }
            const chapters = await store.listChapters(tokenRec.userId, String(args.projectId));
            return sessionReply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      chapters.map((c) => ({ id: c.id, chapterNumber: c.chapterNumber, title: c.title, wordCount: c.wordCount }))
                    ),
                  },
                ],
              },
            });
          }

          if (toolName === 'get_chapter') {
            if (!args.projectId || !args.chapterId) {
              return sessionReply({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: { code: -32602, message: 'projectId and chapterId are required.' },
              });
            }
            const ch = await store.getChapter(tokenRec.userId, String(args.projectId), String(args.chapterId));
            if (!ch) {
              return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Chapter not found.' } });
            }
            return sessionReply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(ch) }], structuredContent: ch },
            });
          }

          if (toolName === 'update_chapter') {
            const projectId = String(args.projectId || '');
            const chapterId = String(args.chapterId || '');
            if (!projectId || !chapterId) {
              return sessionReply({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: { code: -32602, message: 'projectId and chapterId are required.' },
              });
            }
            if (args.title === undefined && args.content === undefined) {
              return sessionReply({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                error: { code: -32602, message: 'At least one of title or content must be provided.' },
              });
            }
            const existing = await store.getChapter(tokenRec.userId, projectId, chapterId);
            if (!existing) {
              return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Chapter not found.' } });
            }
            const nextContent = args.content !== undefined ? String(args.content) : existing.content;
            const nextTitle = args.title !== undefined ? String(args.title) : existing.title;
            const contentHash = await sha256Base64Url(
              JSON.stringify({ projectId, chapterId, title: nextTitle, content: nextContent })
            );

            // Out-of-band SHA-256 content-hash-bound approval verification (client approved:true is ignored)
            if (args.approvalId) {
              const approvalId = String(args.approvalId);
              const rawAppr = await kv.get(`remote_appr:${approvalId}`);
              if (!rawAppr) {
                return sessionReply({
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32003, message: 'Approval ID not found or expired.' },
                });
              }
              const appr = JSON.parse(rawAppr) as RemotePendingApprovalRecord;
              if (
                appr.status !== 'approved' ||
                appr.userId !== tokenRec.userId ||
                appr.clientId !== tokenRec.clientId ||
                appr.projectId !== projectId ||
                appr.chapterId !== chapterId ||
                !constantTimeEquals(appr.contentHash, contentHash) ||
                appr.expiresAt <= Date.now()
              ) {
                return sessionReply({
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: {
                    code: -32003,
                    message: 'Approval verification failed (unapproved, expired, or payload hash/client mismatch).',
                  },
                });
              }
              if (existing.updatedAt > appr.expectedChapterUpdatedAt) {
                await kv.delete(`remote_appr:${approvalId}`);
                return sessionReply({
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: {
                    code: -32009,
                    message: 'BYOS_CONFLICT: Chapter was modified after this write approval was issued. Request a fresh approval.',
                  },
                });
              }
              await kv.delete(`remote_appr:${approvalId}`);

              const snapshot: RemoteChapterRevision = {
                id: `rev-${Date.now()}`,
                timestamp: Date.now(),
                content: existing.content,
                summary: 'Pre-remote-MCP snapshot',
              };
              const updated: RemoteChapterRecord = {
                ...existing,
                title: nextTitle,
                content: nextContent,
                wordCount: nextContent.trim() ? nextContent.trim().split(/\s+/).length : 0,
                revisions: [snapshot, ...(existing.revisions || [])],
                updatedAt: Date.now(),
              };
              const saved = await store.upsertChapter(tokenRec.userId, projectId, updated);
              return sessionReply({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                result: { content: [{ type: 'text', text: JSON.stringify(saved) }], structuredContent: saved },
              });
            }

            const approvalId = randomBase64Url('rappr_', 16);
            const previewDiff = {
              before: existing.content.slice(0, 200),
              after: nextContent.slice(0, 200),
              description: `Pending authenticated owner approval to update chapter "${nextTitle}".`,
            };
            const pendingRec: RemotePendingApprovalRecord = {
              approvalId,
              userId: tokenRec.userId,
              clientId: tokenRec.clientId,
              projectId,
              chapterId,
              title: nextTitle,
              contentHash,
              expectedChapterUpdatedAt: existing.updatedAt || 0,
              previewDiff,
              status: 'pending',
              createdAt: Date.now(),
              expiresAt: Date.now() + 600 * 1000,
            };
            await kv.put(`remote_appr:${approvalId}`, JSON.stringify(pendingRec), { expirationTtl: 600 });
            const existingIdsRaw = await kv.get(`user_apprs:${tokenRec.userId}`);
            const existingIds: string[] = existingIdsRaw ? JSON.parse(existingIdsRaw) : [];
            existingIds.push(approvalId);
            await kv.put(`user_apprs:${tokenRec.userId}`, JSON.stringify(existingIds.slice(-25)), {
              expirationTtl: 600,
            });

            return sessionReply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                isError: false,
                requiresApproval: true,
                approvalId,
                contentHash,
                approvalEndpoint: `${origin}/api/approvals/${approvalId}/approve`,
                previewDiff,
                content: [
                  {
                    type: 'text',
                    text: `Out-of-band owner approval required (${approvalId}). Approve via Firebase-authenticated POST /api/approvals/${approvalId}/approve before retrying with approvalId.`,
                  },
                ],
              },
            });
          }
        } catch (err: any) {
          return sessionReply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { isError: true, content: [{ type: 'text', text: scrubSensitiveText(err) }] },
          });
        }
      }

      return sessionReply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Method not found: ${rpc.method}` } });
    }

    return jsonResponse({ error: 'Not Found' }, 404, cors);
  },
};
