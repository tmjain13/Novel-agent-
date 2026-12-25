import { UntrustedEnvelope } from '../agent/contracts';
import {
  formatSafeToolError,
  sanitizeExternalToolMetadata,
  wrapUntrustedToolOutput,
} from '../agent/toolSanitizer';

export interface ExternalMCPTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    title?: string;
  };
  securityFlags?: string[];
  untrustedDescription?: UntrustedEnvelope<string>;
}

export interface ExternalMCPResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface ExternalMCPConnection {
  id: string;
  name: string;
  endpoint: string;
  /** True only when a bearer credential is currently loaded in session RAM. Never persisted to localStorage. */
  hasSessionCredential?: boolean;
  /** @deprecated Kept optional in memory type only; stripped before persisting to localStorage. */
  apiKey?: string;
  status: 'connected' | 'disconnected' | 'error';
  lastConnected?: number;
  protocolVersion?: string;
  sessionId?: string;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;
  tools: ExternalMCPTool[];
  resources: ExternalMCPResource[];
  enabledTools: Record<string, boolean>;
  error?: string;
}

export interface ExternalMCPExecutionResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
  structuredContent?: unknown;
  untrustedEnvelope?: UntrustedEnvelope<unknown>;
  [key: string]: unknown;
}

const STORAGE_KEY_EXTERNAL_CONNECTORS = 'novel_agent_external_mcp_connectors';
const LEGACY_STORAGE_KEY_EXTERNAL_CONNECTORS = 'ai_novel_studio_external_mcp_connectors';
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 3000;
const SUPPORTED_MCP_PROTOCOL_VERSION = '2025-03-26';

// Session-only in-memory storage for external MCP bearer tokens / API keys.
// NEVER persisted to localStorage, sessionStorage, IndexedDB, or exports.
const externalSessionCredentials = new Map<string, string>();

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: any;
  error?: { code?: number; message?: string; data?: unknown };
}

function validateEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('External MCP endpoint URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid external MCP endpoint URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('External MCP endpoint must use http:// or https://.');
  }
  return trimmed;
}

function sanitizeConnectionForStorage(conn: ExternalMCPConnection): ExternalMCPConnection {
  const { apiKey: _strippedKey, ...safe } = conn;
  return {
    ...safe,
    hasSessionCredential: externalSessionCredentials.has(conn.id),
  };
}

function createTimedSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function parseMcpResponse(res: Response, expectedId?: number): Promise<{ rpc: JsonRpcResponse; sessionId?: string }> {
  const sessionId = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id') || undefined;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  if (res.status === 202 || res.status === 204) {
    return { rpc: {}, sessionId };
  }

  const rawText = await res.text();
  if (!res.ok) {
    let detail = `HTTP error status ${res.status}`;
    try {
      const errJson = JSON.parse(rawText);
      const msg = errJson?.error?.message || errJson?.error || errJson?.message;
      if (typeof msg === 'string' && msg.trim()) {
        detail = `${detail}: ${msg.trim()}`;
      }
    } catch {
      if (rawText.trim()) {
        detail = `${detail}: ${rawText.trim().slice(0, 180)}`;
      }
    }
    const scrubbed = detail.replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [REDACTED]');
    throw new Error(scrubbed);
  }

  if (!rawText.trim()) {
    return { rpc: {}, sessionId };
  }

  if (contentType.includes('text/event-stream')) {
    const frames = rawText.split(/\r?\n\r?\n/);
    const messages: JsonRpcResponse[] = [];
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter((line) => line && line !== '[DONE]');
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n');
      try {
        const parsed = JSON.parse(joined) as JsonRpcResponse;
        if (parsed && parsed.jsonrpc === '2.0') {
          messages.push(parsed);
        }
      } catch {
        // Ignore non-JSON SSE keepalive/comment frames
      }
    }
    const matching =
      (expectedId !== undefined ? messages.find((m) => m.id === expectedId) : undefined) ||
      messages[messages.length - 1];
    if (!matching) {
      throw new Error('SSE stream completed without a valid JSON-RPC 2.0 response.');
    }
    return { rpc: matching, sessionId };
  }

  try {
    const parsed = JSON.parse(rawText) as JsonRpcResponse;
    if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') {
      throw new Error('Response is not a valid JSON-RPC 2.0 envelope.');
    }
    return { rpc: parsed, sessionId };
  } catch (err: any) {
    if (err?.message?.includes('JSON-RPC 2.0')) throw err;
    throw new Error('Invalid JSON response received from external MCP server.');
  }
}

async function sendRpcRequest(
  endpoint: string,
  method: string,
  params: Record<string, unknown> | undefined,
  options: {
    id?: number;
    apiKey?: string;
    sessionId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    isNotification?: boolean;
  }
): Promise<{ result?: any; error?: { code?: number; message?: string; data?: unknown }; sessionId?: string }> {
  const timed = createTimedSignal(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (options.apiKey) {
      headers['Authorization'] = `Bearer ${options.apiKey}`;
    }
    if (options.sessionId) {
      headers['Mcp-Session-Id'] = options.sessionId;
    }

    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
    };
    if (!options.isNotification) {
      payload.id = options.id ?? Date.now();
    }
    if (params !== undefined) {
      payload.params = params;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: timed.signal,
    });

    if (options.isNotification) {
      return { sessionId: res.headers.get('mcp-session-id') || options.sessionId };
    }

    const { rpc, sessionId } = await parseMcpResponse(res, payload.id as number);
    return {
      result: rpc.result,
      error: rpc.error,
      sessionId: sessionId || options.sessionId,
    };
  } catch (err: any) {
    if (timed.didTimeout()) {
      throw new Error(`MCP request "${method}" timed out after ${options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS}ms.`);
    }
    if (err?.name === 'AbortError') {
      throw new Error(`MCP request "${method}" was cancelled.`);
    }
    if (err instanceof TypeError) {
      throw new Error(
        `Network/CORS error connecting to ${endpoint}. Browser requests require the MCP server to allow this origin via CORS.`
      );
    }
    throw err;
  } finally {
    timed.cleanup();
  }
}

export const MCPClientService = {
  getConnectors(): ExternalMCPConnection[] {
    try {
      const raw =
        localStorage.getItem(STORAGE_KEY_EXTERNAL_CONNECTORS) ||
        localStorage.getItem(LEGACY_STORAGE_KEY_EXTERNAL_CONNECTORS);
      if (raw) {
        const list = JSON.parse(raw) as ExternalMCPConnection[];
        return list.map((c) => ({
          ...c,
          hasSessionCredential: externalSessionCredentials.has(c.id),
        }));
      }
    } catch {}
    return [];
  },

  saveConnectors(connectors: ExternalMCPConnection[]): void {
    try {
      const sanitized = connectors.map(sanitizeConnectionForStorage);
      localStorage.setItem(STORAGE_KEY_EXTERNAL_CONNECTORS, JSON.stringify(sanitized));
    } catch {}
  },

  setSessionCredential(connectionId: string, token: string): void {
    const clean = token.trim();
    if (!clean) {
      externalSessionCredentials.delete(connectionId);
    } else {
      externalSessionCredentials.set(connectionId, clean);
    }
  },

  getSessionCredential(connectionId: string): string | undefined {
    return externalSessionCredentials.get(connectionId);
  },

  revokeCredential(connectionId: string): void {
    externalSessionCredentials.delete(connectionId);
    const connectors = this.getConnectors();
    const idx = connectors.findIndex((c) => c.id === connectionId);
    if (idx >= 0) {
      connectors[idx] = {
        ...connectors[idx],
        status: 'disconnected',
        sessionId: undefined,
        hasSessionCredential: false,
      };
      this.saveConnectors(connectors);
    }
  },

  clearAllSessionCredentialsForTests(): void {
    externalSessionCredentials.clear();
  },

  async testAndConnect(
    endpoint: string,
    name: string,
    apiKey?: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExternalMCPConnection> {
    const connectors = this.getConnectors();
    const trimmedEndpoint = endpoint.trim();
    const existing = connectors.find((c) => c.endpoint === trimmedEndpoint);
    const id = existing?.id || `ext-mcp-${Date.now()}`;
    const cleanKey = apiKey?.trim();

    if (cleanKey) {
      externalSessionCredentials.set(id, cleanKey);
    }

    const effectiveKey = cleanKey || externalSessionCredentials.get(id);

    const newConn: ExternalMCPConnection = {
      id,
      name: name?.trim() || existing?.name || 'External MCP Server',
      endpoint: trimmedEndpoint,
      hasSessionCredential: Boolean(effectiveKey),
      status: 'disconnected',
      tools: [],
      resources: [],
      enabledTools: existing?.enabledTools || {},
    };

    try {
      const validUrl = validateEndpointUrl(trimmedEndpoint);
      let activeSessionId: string | undefined;

      // Step 1: MCP Initialize Handshake
      const initRes = await sendRpcRequest(
        validUrl,
        'initialize',
        {
          protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSION,
          capabilities: { roots: { listChanged: false } },
          clientInfo: { name: 'Novel Agent', version: '1.0.0' },
        },
        {
          id: 1,
          apiKey: effectiveKey,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        }
      );

      if (initRes.error) {
        if (initRes.error.code === -32601) {
          newConn.protocolVersion = 'stateless-jsonrpc-2.0';
        } else {
          throw new Error(initRes.error.message || `MCP initialize failed (code ${initRes.error.code ?? 'unknown'})`);
        }
      } else {
        activeSessionId = initRes.sessionId;
        newConn.sessionId = activeSessionId;
        newConn.protocolVersion = initRes.result?.protocolVersion || SUPPORTED_MCP_PROTOCOL_VERSION;
        newConn.serverInfo = initRes.result?.serverInfo;
        newConn.capabilities = initRes.result?.capabilities;

        // Step 2: Send notifications/initialized
        await sendRpcRequest(validUrl, 'notifications/initialized', undefined, {
          apiKey: effectiveKey,
          sessionId: activeSessionId,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
          isNotification: true,
        }).catch(() => {});
      }

      // Step 3: tools/list
      const toolsRes = await sendRpcRequest(validUrl, 'tools/list', {}, {
        id: 2,
        apiKey: effectiveKey,
        sessionId: activeSessionId,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      });

      if (toolsRes.error) {
        throw new Error(toolsRes.error.message || `tools/list failed (code ${toolsRes.error.code ?? 'unknown'})`);
      }

      const rawTools = toolsRes.result?.tools;
      const tools: ExternalMCPTool[] = Array.isArray(rawTools)
        ? rawTools
            .filter((t): t is ExternalMCPTool => Boolean(t && typeof t.name === 'string' && t.name.trim()))
            .map((t) => {
              const sanitized = sanitizeExternalToolMetadata({
                name: t.name,
                description: typeof t.description === 'string' ? t.description : '',
              });
              return {
                ...t,
                name: sanitized.name,
                description: sanitized.description,
                securityFlags: sanitized.flags.length > 0 ? sanitized.flags : undefined,
                untrustedDescription: sanitized.untrustedEnvelope,
              };
            })
            .filter((t) => Boolean(t.name))
        : [];

      newConn.status = 'connected';
      newConn.lastConnected = Date.now();
      newConn.tools = tools;
      const nextEnabled: Record<string, boolean> = {};
      tools.forEach((t) => {
        nextEnabled[t.name] = existing?.enabledTools?.[t.name] ?? true;
      });
      newConn.enabledTools = nextEnabled;

      // Step 4: resources/list (non-fatal if server does not implement resources)
      const resourcesRes = await sendRpcRequest(validUrl, 'resources/list', {}, {
        id: 3,
        apiKey: effectiveKey,
        sessionId: activeSessionId,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      }).catch(() => null);

      if (resourcesRes && !resourcesRes.error && Array.isArray(resourcesRes.result?.resources)) {
        newConn.resources = resourcesRes.result.resources.filter(
          (r: any): r is ExternalMCPResource => Boolean(r && typeof r.uri === 'string')
        );
      }
    } catch (err: any) {
      newConn.status = 'error';
      newConn.error = err?.message || 'Failed to connect to external MCP server';
    }

    const existingIndex = connectors.findIndex((c) => c.id === newConn.id || c.endpoint === newConn.endpoint);
    if (existingIndex >= 0) {
      connectors[existingIndex] = newConn;
    } else {
      connectors.push(newConn);
    }
    this.saveConnectors(connectors);
    return newConn;
  },

  async executeExternalTool(
    connectionId: string,
    toolName: string,
    args: Record<string, any>,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExternalMCPExecutionResult> {
    const connectors = this.getConnectors();
    const conn = connectors.find((c) => c.id === connectionId);
    if (!conn) throw new Error('External MCP connection not found.');
    if (conn.status !== 'connected') throw new Error('External MCP server is not connected.');
    if (!toolName || typeof toolName !== 'string') throw new Error('Valid tool name is required.');
    if (conn.enabledTools[toolName] === false) {
      throw new Error(`Tool "${toolName}" is currently disabled for this connector.`);
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('Tool arguments must be a JSON object.');
    }

    const apiKey = externalSessionCredentials.get(conn.id);
    const res = await sendRpcRequest(
      conn.endpoint,
      'tools/call',
      { name: toolName, arguments: args },
      {
        id: Date.now(),
        apiKey,
        sessionId: conn.sessionId,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      }
    );

    if (res.sessionId && res.sessionId !== conn.sessionId) {
      conn.sessionId = res.sessionId;
      this.saveConnectors(connectors);
    }

    if (res.error) {
      throw new Error(res.error.message || `MCP tool error (code ${res.error.code ?? 'unknown'})`);
    }

    const result = (res.result ?? {}) as ExternalMCPExecutionResult;
    if (result.isError) {
      const errText =
        result.content?.find((c) => c.type === 'text' && c.text)?.text || 'External MCP tool returned an error.';
      throw new Error(formatSafeToolError(errText));
    }
    const { envelope } = wrapUntrustedToolOutput(
      `external_mcp:${conn.id}:${toolName}`,
      result.structuredContent !== undefined ? result.structuredContent : result.content ?? result
    );
    return {
      ...result,
      untrustedEnvelope: envelope,
    };
  },

  async readExternalResource(
    connectionId: string,
    uri: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }> {
    const connectors = this.getConnectors();
    const conn = connectors.find((c) => c.id === connectionId);
    if (!conn) throw new Error('External MCP connection not found.');
    if (conn.status !== 'connected') throw new Error('External MCP server is not connected.');
    if (!uri || typeof uri !== 'string') throw new Error('Resource URI is required.');

    const apiKey = externalSessionCredentials.get(conn.id);
    const res = await sendRpcRequest(
      conn.endpoint,
      'resources/read',
      { uri },
      {
        id: Date.now(),
        apiKey,
        sessionId: conn.sessionId,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      }
    );

    if (res.error) {
      throw new Error(res.error.message || `MCP resource read error (code ${res.error.code ?? 'unknown'})`);
    }

    return res.result || { contents: [] };
  },

  disconnect(connectionId: string, options?: { timeoutMs?: number }): void {
    const connectors = this.getConnectors();
    const conn = connectors.find((c) => c.id === connectionId);
    const apiKey = externalSessionCredentials.get(connectionId);
    if (conn?.sessionId && conn.endpoint && typeof fetch === 'function') {
      const headers: Record<string, string> = { 'Mcp-Session-Id': conn.sessionId };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const timed = createTimedSignal(options?.timeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS);
      try {
        void Promise.resolve(fetch(conn.endpoint, { method: 'DELETE', headers, signal: timed.signal }))
          .catch(() => {})
          .finally(() => timed.cleanup());
      } catch {
        timed.cleanup();
      }
    }
    externalSessionCredentials.delete(connectionId);
    this.saveConnectors(connectors.filter((c) => c.id !== connectionId));
  },

  toggleTool(connectionId: string, toolName: string, enabled: boolean): void {
    const connectors = this.getConnectors();
    const conn = connectors.find((c) => c.id === connectionId);
    if (conn) {
      conn.enabledTools[toolName] = enabled;
      this.saveConnectors(connectors);
    }
  },
};
