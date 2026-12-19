import { StorageService } from '../../db/storage';
import {
  executeMCPTool,
  MCP_MUTATING_WRITE_TOOLS,
  MCP_TOOL_DEFINITIONS,
  MCP_WRITE_TOOLS,
  MCPToolRequest,
  MCPToolResponse,
  previewMCPWriteOperation,
} from './mcpConnector';

export interface ConnectorSession {
  sessionId: string;
  /** Present only at creation time in RAM; stripped before persisting metadata to localStorage. */
  token: string;
  clientId: string;
  clientName: string;
  scope: 'read-only' | 'read-write';
  authorizedProjects: string[]; // project IDs or ['*'] for all
  createdAt: number;
  expiresAt: number;
  revoked?: boolean;
}

export interface PendingWriteApproval {
  approvalId: string;
  sessionId: string;
  clientName: string;
  request: MCPToolRequest;
  previewDiff: {
    before: string;
    after: string;
    description: string;
  };
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'rejected';
}

const STORAGE_KEY_SESSIONS = 'ai_novel_studio_mcp_sessions';
const STORAGE_KEY_CONFIG = 'ai_novel_studio_mcp_config';

// Session-only in-memory token store (NEVER written in plaintext to localStorage or IndexedDB)
const sessionTokenStore = new Map<string, string>();
const pendingApprovals = new Map<string, PendingWriteApproval>();

export function generateSecureRandomToken(prefix: string, byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error('Cryptographically secure random generator is unavailable.');
  }
  const base64url = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${prefix}${base64url}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface MCPConfig {
  enabled: boolean;
  requireExplicitApprovalForWrite: boolean;
  defaultScope: 'read-only' | 'read-write';
}

function stripTokenForStorage(session: ConnectorSession): Omit<ConnectorSession, 'token'> & { token?: string } {
  const { token: _omitted, ...safe } = session;
  return safe;
}

export const LocalBridgeService = {
  getConfig(): MCPConfig {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_CONFIG);
      if (raw) return JSON.parse(raw);
    } catch {}
    return {
      enabled: false,
      requireExplicitApprovalForWrite: true,
      defaultScope: 'read-only',
    };
  },

  saveConfig(config: MCPConfig): void {
    try {
      localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(config));
    } catch {}
  },

  getSessions(): ConnectorSession[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_SESSIONS);
      if (raw) {
        const list: Array<Omit<ConnectorSession, 'token'> & { token?: string }> = JSON.parse(raw);
        const now = Date.now();
        return list
          .filter((s) => !s.revoked && s.expiresAt > now)
          .map((s) => ({
            ...s,
            token: sessionTokenStore.get(s.sessionId) || '',
          }));
      }
    } catch {}
    return [];
  },

  saveSessions(sessions: ConnectorSession[]): void {
    try {
      const sanitized = sessions.map(stripTokenForStorage);
      localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(sanitized));
    } catch {}
  },

  createSession(
    clientName: string,
    scope: 'read-only' | 'read-write',
    authorizedProjects: string[] = ['*']
  ): ConnectorSession {
    const sessionId = generateSecureRandomToken('sess-', 12);
    const token = generateSecureRandomToken('mcp_token_', 24);
    const now = Date.now();
    const cleanProjects = authorizedProjects.length > 0 ? authorizedProjects : ['*'];

    const session: ConnectorSession = {
      sessionId,
      token,
      clientId: generateSecureRandomToken('client-', 8),
      clientName: clientName || 'External AI Client',
      scope,
      authorizedProjects: cleanProjects,
      createdAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000, // 24 hours
      revoked: false,
    };

    sessionTokenStore.set(sessionId, token);
    const sessions = this.getSessions();
    sessions.push(session);
    this.saveSessions(sessions);
    return session;
  },

  revokeSession(sessionId: string): void {
    sessionTokenStore.delete(sessionId);
    for (const [aid, req] of pendingApprovals.entries()) {
      if (req.sessionId === sessionId) {
        pendingApprovals.delete(aid);
      }
    }
    const sessions = this.getSessions().filter((s) => s.sessionId !== sessionId);
    this.saveSessions(sessions);
  },

  revokeAllSessions(): void {
    sessionTokenStore.clear();
    pendingApprovals.clear();
    this.saveSessions([]);
  },

  validateToken(token: string): ConnectorSession | null {
    if (!token || typeof token !== 'string' || !token.startsWith('mcp_token_')) return null;
    const now = Date.now();
    const sessions = this.getSessions();
    for (const session of sessions) {
      if (session.revoked || session.expiresAt <= now) continue;
      const expected = sessionTokenStore.get(session.sessionId);
      if (expected && constantTimeEqual(expected, token)) {
        return session;
      }
    }
    return null;
  },

  getPendingApprovals(): PendingWriteApproval[] {
    const now = Date.now();
    for (const [id, item] of pendingApprovals.entries()) {
      if (item.expiresAt <= now && item.status === 'pending') {
        pendingApprovals.delete(id);
      }
    }
    return Array.from(pendingApprovals.values()).filter((a) => a.status === 'pending');
  },

  async approveWriteRequest(approvalId: string): Promise<MCPToolResponse> {
    const entry = pendingApprovals.get(approvalId);
    if (!entry) {
      return { success: false, error: 'Approval request not found or expired.' };
    }
    if (entry.expiresAt <= Date.now()) {
      pendingApprovals.delete(approvalId);
      return { success: false, error: 'Approval request has expired.' };
    }
    entry.status = 'approved';
    await StorageService.ensureInitialized();
    const result = await executeMCPTool(entry.request);
    pendingApprovals.delete(approvalId);
    return result;
  },

  rejectWriteRequest(approvalId: string): void {
    const entry = pendingApprovals.get(approvalId);
    if (entry) {
      entry.status = 'rejected';
      pendingApprovals.delete(approvalId);
    }
  },

  listTools(sessionToken: string): { success: boolean; tools?: typeof MCP_TOOL_DEFINITIONS; error?: string } {
    const config = this.getConfig();
    if (!config.enabled) {
      return { success: false, error: 'Universal Connector is currently disabled in AI Novel Studio Settings.' };
    }
    const session = this.validateToken(sessionToken);
    if (!session) {
      return { success: false, error: 'Unauthorized or expired MCP session token.' };
    }
    const tools =
      session.scope === 'read-only'
        ? MCP_TOOL_DEFINITIONS.filter((t) => t.readOnly)
        : MCP_TOOL_DEFINITIONS;
    return { success: true, tools };
  },

  async handleRemoteRequest(token: string, request: MCPToolRequest): Promise<MCPToolResponse> {
    const config = this.getConfig();
    if (!config.enabled) {
      return {
        success: false,
        error: 'Universal Connector is currently disabled in AI Novel Studio Settings.',
      };
    }

    const session = this.validateToken(token);
    if (!session) {
      return {
        success: false,
        error: 'Unauthorized or expired MCP session token. Please re-authorize in Settings.',
      };
    }

    if (MCP_WRITE_TOOLS.has(request.toolName) && session.scope === 'read-only') {
      return {
        success: false,
        error: 'Access denied: Session scope is read-only. Write operations are not permitted.',
      };
    }

    await StorageService.ensureInitialized();

    // Enforce authorizedProjects isolation
    const projectId = request.arguments?.projectId;
    const isWildcard = session.authorizedProjects.includes('*');
    if (projectId && !isWildcard && !session.authorizedProjects.includes(String(projectId))) {
      return {
        success: false,
        error: `Access denied: Project "${projectId}" is outside authorized session scope.`,
      };
    }

    // Explicit approval gate BEFORE any mutating write operation
    if (config.requireExplicitApprovalForWrite && MCP_MUTATING_WRITE_TOOLS.has(request.toolName)) {
      if (request.approvalId) {
        const entry = pendingApprovals.get(request.approvalId);
        if (entry && entry.status === 'approved' && entry.sessionId === session.sessionId) {
          pendingApprovals.delete(request.approvalId);
          return executeMCPTool(request);
        }
      }
      const previewDiff = previewMCPWriteOperation(request);
      const approvalId = generateSecureRandomToken('appr-', 12);
      pendingApprovals.set(approvalId, {
        approvalId,
        sessionId: session.sessionId,
        clientName: session.clientName,
        request,
        previewDiff,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
        status: 'pending',
      });
      return {
        success: false,
        requiresApproval: true,
        approvalId,
        previewDiff,
        error: 'Explicit user approval required before write operation. Review and approve in Settings > Universal Connector.',
      };
    }

    const res = await executeMCPTool(request);
    // Filter list_projects / search_projects to authorizedProjects if scoped
    if (res.success && !isWildcard && Array.isArray(res.data)) {
      if (request.toolName === 'list_projects' || request.toolName === 'search_projects') {
        res.data = res.data.filter((item: any) => session.authorizedProjects.includes(item.id));
      }
    }
    return res;
  },
};

// Expose Local Bridge on window when running in a browser DOM environment
if (typeof window !== 'undefined') {
  (window as any).aiNovelStudioConnector = {
    protocol: 'ai-novel-studio-local-bridge-v1',
    listTools: (token: string) => LocalBridgeService.listTools(token),
    callTool: (token: string, request: MCPToolRequest) => LocalBridgeService.handleRemoteRequest(token, request),
  };
}
