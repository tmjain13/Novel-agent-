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

export interface RemoteChapterRecord {
  id: string;
  novelId: string;
  chapterNumber: number;
  title: string;
  content: string;
  wordCount: number;
  updatedAt: number;
}

export interface RemoteStorageProvider {
  listProjects(userId: string): Promise<RemoteNovelSummary[]>;
  getProject(userId: string, projectId: string): Promise<RemoteNovelSummary | null>;
  listChapters(userId: string, projectId: string): Promise<RemoteChapterRecord[]>;
  getChapter(userId: string, projectId: string, chapterId: string): Promise<RemoteChapterRecord | null>;
  upsertChapter(userId: string, projectId: string, chapter: RemoteChapterRecord): Promise<RemoteChapterRecord>;
}

export interface WorkerEnv {
  MCP_KV?: KVNamespaceLike;
  ALLOWED_ORIGIN?: string;
  STORAGE_PROVIDER?: RemoteStorageProvider;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  userId: string;
  authorizedProjects: string[];
  driveAccessToken?: string;
  createdAt: number;
}

interface AccessTokenRecord {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  userId: string;
  scope: string;
  authorizedProjects: string[];
  driveAccessToken?: string;
  expiresAt: number;
  revoked: boolean;
}

interface McpSessionRecord {
  sessionId: string;
  userId: string;
  protocolVersion: string;
  createdAt: number;
}

// Fallback in-memory KV for local Node/Vitest execution when Cloudflare KV binding is absent
const fallbackKvMap = new Map<string, { value: string; expiresAt?: number }>();

function getKV(env?: WorkerEnv): KVNamespaceLike {
  if (env?.MCP_KV) return env.MCP_KV;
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

export function resetWorkerMemoryStateForTests(): void {
  fallbackKvMap.clear();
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

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function corsHeaders(request: Request, env?: WorkerEnv): Record<string, string> {
  const origin = request.headers.get('Origin');
  const allowed = env?.ALLOWED_ORIGIN || origin || '*';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, X-BYOS-Drive-Token',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  };
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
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
      'Cache-Control': 'no-cache',
      ...extraHeaders,
    },
  });
}

// User-owned Google Drive API v3 BYOS adapter (no permanent server storage; token belongs to end user)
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
      throw new Error(`Google Drive API error (${res.status}): ${txt.slice(0, 180)}`);
    }
    return res.json();
  }

  async listProjects(): Promise<RemoteNovelSummary[]> {
    const q = encodeURIComponent("name contains 'ai-novel-project-' and mimeType = 'application/json' and trashed = false");
    const data = await this.fetchDrive(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,modifiedTime)`
    );
    const files = Array.isArray(data.files) ? data.files : [];
    const results: RemoteNovelSummary[] = [];
    for (const file of files) {
      const content = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`).catch(() => null);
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
    const q = encodeURIComponent(`name = 'ai-novel-project-${projectId}.json' and trashed = false`);
    const data = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
    const fileId = data.files?.[0]?.id;
    if (!fileId) return [];
    const bundle = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    return Array.isArray(bundle?.chapters) ? bundle.chapters : [];
  }

  async getChapter(userId: string, projectId: string, chapterId: string): Promise<RemoteChapterRecord | null> {
    const chapters = await this.listChapters(userId, projectId);
    return chapters.find((c) => c.id === chapterId) || null;
  }

  async upsertChapter(_userId: string, projectId: string, chapter: RemoteChapterRecord): Promise<RemoteChapterRecord> {
    const q = encodeURIComponent(`name = 'ai-novel-project-${projectId}.json' and trashed = false`);
    const data = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`);
    const fileId = data.files?.[0]?.id;
    if (!fileId) {
      throw new Error(`Project bundle for ${projectId} not found in Google Drive.`);
    }
    const bundle = await this.fetchDrive(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    const chapters: RemoteChapterRecord[] = Array.isArray(bundle?.chapters) ? bundle.chapters : [];
    const idx = chapters.findIndex((c) => c.id === chapter.id);
    if (idx >= 0) chapters[idx] = chapter;
    else chapters.push(chapter);
    bundle.chapters = chapters;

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
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_chapters',
    description: 'List chapters for an authorized novel project.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'get_chapter',
    description: 'Read a chapter from an authorized novel project.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, chapterId: { type: 'string' } },
      required: ['projectId', 'chapterId'],
    },
  },
  {
    name: 'update_chapter',
    description: 'Update a chapter in BYOS remote storage (requires mcp:write scope and explicit approved: true).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        chapterId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        approved: { type: 'boolean' },
      },
      required: ['projectId', 'chapterId'],
    },
  },
];

function hasWriteScope(scope: string): boolean {
  return scope.split(/\s+/).some((s) => s === 'mcp:write' || s === 'read-write');
}

function isProjectAuthorized(authorizedProjects: string[], projectId: string): boolean {
  return authorizedProjects.includes('*') || authorizedProjects.includes(projectId);
}

export default {
  async fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const cors = corsHeaders(request, env);
    const kv = getKV(env);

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
          agentId: 'ai-novel-studio-agent-v1',
          name: 'AI Novel Studio Literary Agent',
          version: '1.0.0',
          experimental: true,
          capabilities: ['novel-authoring', 'continuity-checking'],
          endpoint: `${origin}/mcp`,
          supportedProtocols: ['mcp-streamable-http', 'json-rpc-2.0'],
        },
        200,
        cors
      );
    }

    // OAuth 2.1 PKCE Authorize Endpoint
    if (url.pathname === '/oauth/authorize' && (request.method === 'GET' || request.method === 'POST')) {
      let params: Record<string, any> = {};
      if (request.method === 'GET') {
        params = Object.fromEntries(url.searchParams.entries());
      } else {
        params = await request.json().catch(() => ({}));
      }

      const clientId = String(params.client_id || '');
      const redirectUri = String(params.redirect_uri || '');
      const codeChallenge = String(params.code_challenge || '');
      const codeChallengeMethod = String(params.code_challenge_method || 'S256');
      const scope = String(params.scope || 'mcp:read');
      const userId = String(params.user_id || '');
      const authorizedProjects = Array.isArray(params.authorized_projects)
        ? params.authorized_projects.map(String)
        : String(params.authorized_projects || '*').split(',').filter(Boolean);
      const driveAccessToken = params.drive_access_token ? String(params.drive_access_token) : undefined;

      if (!clientId || !redirectUri || !codeChallenge || !userId) {
        return jsonResponse({ error: 'invalid_request', error_description: 'client_id, redirect_uri, code_challenge, and user_id are required.' }, 400, cors);
      }
      if (codeChallengeMethod !== 'S256') {
        return jsonResponse({ error: 'invalid_request', error_description: 'OAuth 2.1 requires code_challenge_method=S256.' }, 400, cors);
      }

      const code = randomBase64Url('auth_code_', 24);
      const record: AuthCodeRecord = {
        code,
        clientId,
        redirectUri,
        codeChallenge,
        scope,
        userId,
        authorizedProjects: authorizedProjects.length ? authorizedProjects : ['*'],
        driveAccessToken,
        createdAt: Date.now(),
      };
      await kv.put(`oauth_code:${code}`, JSON.stringify(record), { expirationTtl: 600 });

      return jsonResponse({ code, state: params.state || null, redirect_uri: redirectUri }, 200, cors);
    }

    // OAuth 2.1 PKCE Token Endpoint
    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      const contentType = request.headers.get('content-type') || '';
      let body: Record<string, string> = {};
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const formText = await request.text();
        body = Object.fromEntries(new URLSearchParams(formText).entries());
      } else {
        body = await request.json().catch(() => ({}));
      }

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

        if (Date.now() - record.createdAt > 10 * 60 * 1000) {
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
        const tokenRec: AccessTokenRecord = {
          accessToken,
          refreshToken,
          clientId: record.clientId,
          userId: record.userId,
          scope: record.scope,
          authorizedProjects: record.authorizedProjects,
          driveAccessToken: record.driveAccessToken,
          expiresAt: Date.now() + expiresIn * 1000,
          revoked: false,
        };
        await kv.put(`oauth_at:${accessToken}`, JSON.stringify(tokenRec), { expirationTtl: expiresIn });
        await kv.put(`oauth_rt:${refreshToken}`, accessToken, { expirationTtl: 86400 });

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
        const prevAccess = await kv.get(`oauth_rt:${refreshToken}`);
        if (!prevAccess) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Invalid or revoked refresh token.' }, 400, cors);
        }
        const rawTok = await kv.get(`oauth_at:${prevAccess}`);
        await kv.delete(`oauth_rt:${refreshToken}`);
        await kv.delete(`oauth_at:${prevAccess}`);
        if (!rawTok) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Session expired.' }, 400, cors);
        }
        const oldRec = JSON.parse(rawTok) as AccessTokenRecord;
        if (oldRec.revoked) {
          return jsonResponse({ error: 'invalid_grant', error_description: 'Token was revoked.' }, 400, cors);
        }

        const expiresIn = 3600;
        const accessToken = randomBase64Url('mcp_at_', 24);
        const nextRefresh = randomBase64Url('mcp_rt_', 24);
        const nextRec: AccessTokenRecord = {
          ...oldRec,
          accessToken,
          refreshToken: nextRefresh,
          expiresAt: Date.now() + expiresIn * 1000,
          revoked: false,
        };
        await kv.put(`oauth_at:${accessToken}`, JSON.stringify(nextRec), { expirationTtl: expiresIn });
        await kv.put(`oauth_rt:${nextRefresh}`, accessToken, { expirationTtl: 86400 });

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

    // RFC 7009 OAuth Token Revocation Endpoint
    if (url.pathname === '/oauth/revoke' && request.method === 'POST') {
      const body = await request.json().catch(() => ({} as Record<string, string>));
      const token = String(body.token || '');
      if (token) {
        const rawAt = await kv.get(`oauth_at:${token}`);
        if (rawAt) {
          const rec = JSON.parse(rawAt) as AccessTokenRecord;
          await kv.delete(`oauth_at:${token}`);
          await kv.delete(`oauth_rt:${rec.refreshToken}`);
        } else {
          const linkedAt = await kv.get(`oauth_rt:${token}`);
          if (linkedAt) {
            await kv.delete(`oauth_at:${linkedAt}`);
            await kv.delete(`oauth_rt:${token}`);
          }
        }
      }
      return jsonResponse({ revoked: true }, 200, cors);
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
        return jsonResponse({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing Bearer access token' }, id: null }, 401, wwwAuthHeader);
      }

      const rawTok = await kv.get(`oauth_at:${bearer}`);
      if (!rawTok) {
        return jsonResponse({ jsonrpc: '2.0', error: { code: -32001, message: 'Invalid, expired, or revoked access token' }, id: null }, 401, wwwAuthHeader);
      }
      const tokenRec = JSON.parse(rawTok) as AccessTokenRecord;
      if (tokenRec.revoked || tokenRec.expiresAt <= Date.now()) {
        await kv.delete(`oauth_at:${bearer}`);
        return jsonResponse({ jsonrpc: '2.0', error: { code: -32001, message: 'Access token expired or revoked' }, id: null }, 401, wwwAuthHeader);
      }

      if (request.method === 'DELETE') {
        const sid = request.headers.get('Mcp-Session-Id');
        if (sid) await kv.delete(`mcp_sess:${sid}`);
        return new Response(null, { status: 204, headers: cors });
      }

      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405, cors);
      }

      const rpc = await request.json().catch(() => null);
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return jsonResponse({ jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } }, 400, cors);
      }

      const acceptHeader = (request.headers.get('Accept') || '').toLowerCase();
      const wantsSse = acceptHeader.includes('text/event-stream');
      const reply = (payload: unknown, extraHeaders: Record<string, string> = {}) => {
        if (wantsSse) return sseJsonRpcResponse(payload, { ...cors, ...extraHeaders });
        return jsonResponse(payload, 200, { ...cors, ...extraHeaders });
      };

      // 1. initialize
      if (rpc.method === 'initialize') {
        const sessionId = randomBase64Url('mcp_sess_', 16);
        const session: McpSessionRecord = {
          sessionId,
          userId: tokenRec.userId,
          protocolVersion: '2025-03-26',
          createdAt: Date.now(),
        };
        await kv.put(`mcp_sess:${sessionId}`, JSON.stringify(session), { expirationTtl: 86400 });
        return reply(
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'AI Novel Studio Remote MCP', version: '1.0.0' },
            },
          },
          { 'Mcp-Session-Id': sessionId }
        );
      }

      // 2. notifications/initialized
      if (rpc.method === 'notifications/initialized') {
        return new Response(null, { status: 202, headers: cors });
      }

      // Enforce initialized Mcp-Session-Id for subsequent stateful MCP requests if provided or required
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
      if (session.userId !== tokenRec.userId) {
        return jsonResponse({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Session user mismatch.' } }, 403, cors);
      }

      if (rpc.method === 'ping') {
        return reply({ jsonrpc: '2.0', id: rpc.id ?? null, result: {} }, { 'Mcp-Session-Id': sessionId });
      }

      // 3. tools/list
      if (rpc.method === 'tools/list') {
        const allowWrite = hasWriteScope(tokenRec.scope);
        const tools = REMOTE_TOOL_SCHEMAS.filter((t) => t.readOnly || allowWrite);
        return reply({ jsonrpc: '2.0', id: rpc.id ?? null, result: { tools } }, { 'Mcp-Session-Id': sessionId });
      }

      // Resolve user-bound BYOS storage provider (NEVER browser IndexedDB, NEVER shared owner DB)
      const driveToken = request.headers.get('X-BYOS-Drive-Token') || tokenRec.driveAccessToken;
      const storageProvider: RemoteStorageProvider | null =
        env.STORAGE_PROVIDER || (driveToken ? new WorkerGoogleDriveBYOSProvider(driveToken) : null);

      const requireStorage = () => {
        if (!storageProvider) {
          throw new Error(
            'NO_REMOTE_STORAGE_BOUND: Remote MCP cannot access browser IndexedDB while the browser is closed. Connect your own Google Drive BYOS token to operate remotely.'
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
          return reply({ jsonrpc: '2.0', id: rpc.id ?? null, result: { resources } }, { 'Mcp-Session-Id': sessionId });
        } catch (err: any) {
          return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32000, message: err.message } }, { 'Mcp-Session-Id': sessionId });
        }
      }

      if (rpc.method === 'resources/read') {
        try {
          const uri = String(rpc.params?.uri || '');
          const match = /^novel:\/\/([^/]+)\/overview$/.exec(uri);
          if (!match) {
            return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32602, message: 'Invalid resource URI.' } });
          }
          const projectId = match[1];
          if (!isProjectAuthorized(tokenRec.authorizedProjects, projectId)) {
            return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Project access denied.' } });
          }
          const store = requireStorage();
          const project = await store.getProject(tokenRec.userId, projectId);
          if (!project) {
            return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Project not found.' } });
          }
          return reply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(project) }] },
          });
        } catch (err: any) {
          return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32000, message: err.message } });
        }
      }

      // 5. tools/call
      if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name || '');
        const args = (rpc.params?.arguments || {}) as Record<string, any>;
        const schema = REMOTE_TOOL_SCHEMAS.find((t) => t.name === toolName);
        if (!schema) {
          return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
        }
        if (!schema.readOnly && !hasWriteScope(tokenRec.scope)) {
          return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32003, message: 'Forbidden: mcp:write scope required.' } });
        }
        if (args.projectId && !isProjectAuthorized(tokenRec.authorizedProjects, String(args.projectId))) {
          return reply({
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
            return reply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(projects) }], structuredContent: { projects } },
            });
          }

          if (toolName === 'list_chapters') {
            const chapters = await store.listChapters(tokenRec.userId, String(args.projectId));
            return reply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(chapters.map((c) => ({ id: c.id, chapterNumber: c.chapterNumber, title: c.title, wordCount: c.wordCount }))) }] },
            });
          }

          if (toolName === 'get_chapter') {
            const ch = await store.getChapter(tokenRec.userId, String(args.projectId), String(args.chapterId));
            if (!ch) {
              return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Chapter not found.' } });
            }
            return reply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(ch) }], structuredContent: ch },
            });
          }

          if (toolName === 'update_chapter') {
            const existing = await store.getChapter(tokenRec.userId, String(args.projectId), String(args.chapterId));
            if (!existing) {
              return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32004, message: 'Chapter not found.' } });
            }
            const nextContent = args.content !== undefined ? String(args.content) : existing.content;
            const nextTitle = args.title !== undefined ? String(args.title) : existing.title;

            if (args.approved !== true) {
              return reply({
                jsonrpc: '2.0',
                id: rpc.id ?? null,
                result: {
                  isError: false,
                  requiresApproval: true,
                  previewDiff: {
                    before: existing.content.slice(0, 200),
                    after: nextContent.slice(0, 200),
                    description: `Pending explicit approval (pass approved: true) to update chapter "${nextTitle}".`,
                  },
                  content: [{ type: 'text', text: 'Explicit approval required (approved: true) before mutating remote storage.' }],
                },
              });
            }

            const updated: RemoteChapterRecord = {
              ...existing,
              title: nextTitle,
              content: nextContent,
              wordCount: nextContent.trim() ? nextContent.trim().split(/\s+/).length : 0,
              updatedAt: Date.now(),
            };
            const saved = await store.upsertChapter(tokenRec.userId, String(args.projectId), updated);
            return reply({
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: { content: [{ type: 'text', text: JSON.stringify(saved) }], structuredContent: saved },
            });
          }
        } catch (err: any) {
          return reply({
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: { isError: true, content: [{ type: 'text', text: err.message }] },
          });
        }
      }

      return reply({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Method not found: ${rpc.method}` } });
    }

    return jsonResponse({ error: 'Not Found' }, 404, cors);
  },
};
