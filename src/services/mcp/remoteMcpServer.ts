import {
  executeMCPTool,
  MCP_MUTATING_WRITE_TOOLS,
  MCP_TOOL_DEFINITIONS,
  MCP_WRITE_TOOLS,
  MCPToolRequest,
  MCPToolResponse,
  previewMCPWriteOperation,
} from './mcpConnector';
import { generateSecureRandomToken, hashMCPToolRequest } from './localBridge';
import { StorageService } from '../../db/storage';

export interface OAuthPKCESession {
  clientId: string;
  userId: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  redirectUri: string;
  scope: 'read-only' | 'read-write';
  authorizedProjects: string[];
  createdAt: number;
}

export interface IssuedOAuthToken {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  userId: string;
  scope: 'read-only' | 'read-write';
  authorizedProjects: string[];
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

export interface RemoteServerMetrics {
  totalRequests: number;
  activeSessions: number;
  estimatedDAUCapacity: number;
  freeTierStatus: 'healthy' | 'warning' | 'exhausted';
}

// Local-testing / reference coordinator in-memory state. Production remote MCP runs in worker/mcpWorker.ts.
const pendingAuthCodes = new Map<string, OAuthPKCESession>();
const activeAccessTokens = new Map<string, IssuedOAuthToken>();
const refreshToAccessIndex = new Map<string, string>();
const usedRefreshTokens = new Map<string, { userId: string; clientId: string }>();
const remoteWriteApprovals = new Map<
  string,
  { userId: string; requestHash: string; approved: boolean; expiresAt: number }
>();

export async function computeS256CodeChallenge(codeVerifier: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(codeVerifier);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isValidCodeVerifier(verifier: string): boolean {
  return typeof verifier === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier);
}

function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Local reference coordinator matching Worker OAuth 2.1 PKCE rules.
 * Production remote requests must go through worker/mcpWorker.ts.
 */
export const RemoteMCPServerService = {
  getProtectedResourceMetadata(origin: string) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ['mcp:read', 'mcp:write', 'drive:byos'],
      bearer_methods_supported: ['header'],
    };
  },

  getAuthorizationServerMetadata(origin: string) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp:read', 'mcp:write', 'drive:byos'],
    };
  },

  // OAuth 2.1 PKCE Authorization Code Generation (S256 mandatory; explicit userId & projects required)
  initiateAuth(
    clientId: string,
    codeChallenge: string,
    redirectUri: string,
    scope: 'read-only' | 'read-write' = 'read-only',
    options?: { userId?: string; authorizedProjects?: string[]; codeChallengeMethod?: string }
  ): string {
    if (!clientId || !codeChallenge || !redirectUri) {
      throw new Error('clientId, codeChallenge, and redirectUri are required.');
    }
    if (!options?.userId) {
      throw new Error('Authenticated userId is required.');
    }
    if (!options?.authorizedProjects || options.authorizedProjects.length === 0) {
      throw new Error('Explicit authorizedProjects list is required.');
    }
    if (options?.codeChallengeMethod && options.codeChallengeMethod !== 'S256') {
      throw new Error('OAuth 2.1 requires PKCE code_challenge_method=S256.');
    }

    const authCode = generateSecureRandomToken('auth_code_', 24);
    pendingAuthCodes.set(authCode, {
      clientId,
      userId: options.userId,
      codeChallenge,
      codeChallengeMethod: 'S256',
      redirectUri,
      scope,
      authorizedProjects: options.authorizedProjects,
      createdAt: Date.now(),
    });
    return authCode;
  },

  async exchangeToken(
    authCode: string,
    codeVerifier: string,
    expectedClientId?: string,
    expectedRedirectUri?: string
  ): Promise<{ accessToken: string; refreshToken: string; expiresIn: number; scope: 'read-only' | 'read-write' } | null> {
    const record = pendingAuthCodes.get(authCode);
    if (!record) return null;

    pendingAuthCodes.delete(authCode);

    if (Date.now() - record.createdAt > 10 * 60 * 1000) {
      return null;
    }
    if (expectedClientId && record.clientId !== expectedClientId) {
      return null;
    }
    if (expectedRedirectUri && record.redirectUri !== expectedRedirectUri) {
      return null;
    }
    if (!isValidCodeVerifier(codeVerifier)) {
      return null;
    }

    const computedChallenge = await computeS256CodeChallenge(codeVerifier);
    if (!constantTimeCompare(computedChallenge, record.codeChallenge)) {
      return null;
    }

    const now = Date.now();
    const expiresIn = 3600;
    const accessToken = generateSecureRandomToken('mcp_at_', 24);
    const refreshToken = generateSecureRandomToken('mcp_rt_', 24);

    const tokenRecord: IssuedOAuthToken = {
      accessToken,
      refreshToken,
      clientId: record.clientId,
      userId: record.userId,
      scope: record.scope,
      authorizedProjects: record.authorizedProjects,
      createdAt: now,
      expiresAt: now + expiresIn * 1000,
      revoked: false,
    };

    activeAccessTokens.set(accessToken, tokenRecord);
    refreshToAccessIndex.set(refreshToken, accessToken);

    return {
      accessToken,
      refreshToken,
      expiresIn,
      scope: record.scope,
    };
  },

  refreshAccessToken(refreshToken: string): { accessToken: string; refreshToken: string; expiresIn: number } | null {
    const reusedMeta = usedRefreshTokens.get(refreshToken);
    if (reusedMeta) {
      for (const [at, tok] of activeAccessTokens.entries()) {
        if (tok.userId === reusedMeta.userId && tok.clientId === reusedMeta.clientId) {
          tok.revoked = true;
          activeAccessTokens.delete(at);
          refreshToAccessIndex.delete(tok.refreshToken);
        }
      }
      return null;
    }

    const oldAccess = refreshToAccessIndex.get(refreshToken);
    if (!oldAccess) return null;
    const record = activeAccessTokens.get(oldAccess);
    if (!record || record.revoked) return null;

    activeAccessTokens.delete(oldAccess);
    refreshToAccessIndex.delete(refreshToken);
    usedRefreshTokens.set(refreshToken, { userId: record.userId, clientId: record.clientId });

    const now = Date.now();
    const expiresIn = 3600;
    const nextAccess = generateSecureRandomToken('mcp_at_', 24);
    const nextRefresh = generateSecureRandomToken('mcp_rt_', 24);

    activeAccessTokens.set(nextAccess, {
      ...record,
      accessToken: nextAccess,
      refreshToken: nextRefresh,
      createdAt: now,
      expiresAt: now + expiresIn * 1000,
      revoked: false,
    });
    refreshToAccessIndex.set(nextRefresh, nextAccess);

    return {
      accessToken: nextAccess,
      refreshToken: nextRefresh,
      expiresIn,
    };
  },

  revokeToken(token: string): boolean {
    if (activeAccessTokens.has(token)) {
      const rec = activeAccessTokens.get(token)!;
      rec.revoked = true;
      activeAccessTokens.delete(token);
      refreshToAccessIndex.delete(rec.refreshToken);
      return true;
    }
    if (refreshToAccessIndex.has(token)) {
      const access = refreshToAccessIndex.get(token)!;
      const rec = activeAccessTokens.get(access);
      if (rec) rec.revoked = true;
      activeAccessTokens.delete(access);
      refreshToAccessIndex.delete(token);
      return true;
    }
    return false;
  },

  validateAccessToken(token: string): IssuedOAuthToken | null {
    if (!token || !token.startsWith('mcp_at_')) return null;
    const rec = activeAccessTokens.get(token);
    if (!rec || rec.revoked || rec.expiresAt <= Date.now()) {
      return null;
    }
    return rec;
  },

  approvePendingRemoteWrite(approvalId: string, userId: string): boolean {
    const rec = remoteWriteApprovals.get(approvalId);
    if (!rec || rec.userId !== userId || rec.expiresAt <= Date.now()) return false;
    rec.approved = true;
    return true;
  },

  async handleRemoteStreamRequest(token: string, request: MCPToolRequest): Promise<MCPToolResponse> {
    const tokenRecord = this.validateAccessToken(token);
    if (!tokenRecord) {
      return {
        success: false,
        error: 'Unauthorized: Invalid, expired, or revoked OAuth 2.1 access token.',
      };
    }

    if (MCP_WRITE_TOOLS.has(request.toolName) && tokenRecord.scope === 'read-only') {
      return {
        success: false,
        error: 'Access denied: OAuth token scope is read-only.',
      };
    }

    await StorageService.ensureInitialized();

    const projectId = request.arguments?.projectId;
    const isWildcard = tokenRecord.authorizedProjects.includes('*');
    if (request.toolName === 'create_project' && !isWildcard) {
      return {
        success: false,
        error: 'Access denied: create_project requires wildcard (*) project authorization.',
      };
    }
    if (projectId && !isWildcard && !tokenRecord.authorizedProjects.includes(String(projectId))) {
      return {
        success: false,
        error: `Access denied: Project "${projectId}" is not authorized for this OAuth session.`,
      };
    }

    if (MCP_MUTATING_WRITE_TOOLS.has(request.toolName)) {
      const requestHash = await hashMCPToolRequest(request);
      const approvalEntry = request.approvalId ? remoteWriteApprovals.get(request.approvalId) : undefined;
      if (
        !approvalEntry ||
        !approvalEntry.approved ||
        approvalEntry.userId !== tokenRecord.userId ||
        approvalEntry.requestHash !== requestHash ||
        approvalEntry.expiresAt <= Date.now()
      ) {
        const previewDiff = previewMCPWriteOperation(request);
        const approvalId = generateSecureRandomToken('rappr_', 12);
        remoteWriteApprovals.set(approvalId, {
          userId: tokenRecord.userId,
          requestHash,
          approved: false,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        return {
          success: false,
          requiresApproval: true,
          approvalId,
          previewDiff,
          error: 'Explicit user approval required before remote write mutation.',
        };
      }
      remoteWriteApprovals.delete(request.approvalId!);
    }

    const res = await executeMCPTool(request);
    if (res.success && !isWildcard && Array.isArray(res.data)) {
      if (request.toolName === 'list_projects' || request.toolName === 'search_projects') {
        res.data = res.data.filter((item: any) => tokenRecord.authorizedProjects.includes(item.id));
      }
    }
    return res;
  },

  listToolsForToken(token: string) {
    const tokenRecord = this.validateAccessToken(token);
    if (!tokenRecord) return null;
    return tokenRecord.scope === 'read-only'
      ? MCP_TOOL_DEFINITIONS.filter((t) => t.readOnly)
      : MCP_TOOL_DEFINITIONS;
  },

  resetForTests(): void {
    pendingAuthCodes.clear();
    activeAccessTokens.clear();
    refreshToAccessIndex.clear();
    usedRefreshTokens.clear();
    remoteWriteApprovals.clear();
  },

  getCapacityMetrics(dauCount: number): RemoteServerMetrics {
    const dailyRequests = dauCount * 4;
    const limit = 100000;
    const ratio = dailyRequests / limit;

    let status: 'healthy' | 'warning' | 'exhausted' = 'healthy';
    if (ratio > 0.8) status = 'exhausted';
    else if (ratio > 0.5) status = 'warning';

    return {
      totalRequests: dailyRequests,
      activeSessions: activeAccessTokens.size,
      estimatedDAUCapacity: 25000,
      freeTierStatus: status,
    };
  },
};
