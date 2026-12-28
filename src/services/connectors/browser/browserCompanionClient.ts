import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';

export const DEFAULT_COMPANION_PORT = 47_821;

export interface CompanionHealthStatus {
  installed: 'unknown' | 'detected';
  running: boolean;
  paired: boolean;
  port: number;
  baseUrl: string;
  browserLaunched: boolean;
  activeBrowserSessions: number;
  activeTasks: number;
  checkedAt: number;
  message: string;
  platform?: string;
  chromiumAvailable?: boolean;
  loopbackOnly?: boolean;
  allowLocalhostForDev?: boolean;
}

export interface CompanionSessionSnapshot {
  sessionId: string;
  userId: string;
  clientId: string;
  status: string;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  allowedOrigins: string[];
  permissionScope: 'read-only' | 'read-write';
  currentUrl: string | null;
  pageTitle: string | null;
  pageStateHash: string | null;
  isolatedContext: true;
  evidenceCount: number;
  downloadCount: number;
}

export interface CompanionActionEvidence {
  actionId: string;
  sessionId: string;
  timestamp: number;
  origin: string | null;
  actionType: string;
  targetDescription: string;
  outcome: string;
  verificationSummary: string;
}

export interface CompanionApprovalPayload {
  approvalId: string;
  userId: string;
  clientId: string;
  sessionId: string;
  taskId: string;
  stepId: string;
  capabilityId: string;
  action: string;
  origin: string;
  targetFingerprint: string;
  inputHash: string;
  pageStateHash: string | null;
  policyVersion: string;
  expiresAt: number;
}

export interface CompanionCommandPayload {
  command: string;
  sessionId?: string;
  taskId?: string;
  stepId?: string;
  userId?: string;
  clientId?: string;
  params?: Record<string, unknown>;
  approval?: CompanionApprovalPayload;
}

export interface CompanionCommandResult<T = unknown> {
  ok: boolean;
  outcome: string;
  command: string;
  actionId: string;
  untrusted: boolean;
  flags?: string[];
  data?: T;
  evidence?: CompanionActionEvidence;
  verification?: {
    method: string;
    verified: boolean;
    summary: string;
    evidenceRefs: string[];
  };
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface PendingCompanionRequest {
  requestId: string;
  kind: 'start' | 'pair';
  clientId: string;
  userId: string;
  reason: string;
  requestedAt: number;
  status: 'pending' | 'dismissed';
}

interface PairedCredentials {
  companionSessionId: string;
  sessionSecret: string;
  expiresAt: number;
  boundOrigin: string;
  port: number;
}

async function sha256HexWeb(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256HexWeb(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function canonicalJsonForBrowser(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJsonForBrowser(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonForBrowser(v)}`).join(',')}}`;
}

export async function computeBrowserInputHash(params: Record<string, unknown> | undefined): Promise<string> {
  return sha256HexWeb(canonicalJsonForBrowser(params ?? {}));
}

export async function computeBrowserTargetFingerprint(target: unknown): Promise<string> {
  return (await sha256HexWeb(canonicalJsonForBrowser(target ?? null))).slice(0, 24);
}

/**
 * RAM-only client for the optional loopback-only Local Execution Companion.
 * Pairing secrets are NEVER persisted to localStorage, sessionStorage, or IndexedDB.
 */
export class BrowserCompanionClient {
  private port: number;
  private paired: PairedCredentials | null = null;
  private readonly fetchImpl?: typeof fetch;
  private readonly recentActions: CompanionActionEvidence[] = [];
  private readonly pendingRequests = new Map<string, PendingCompanionRequest>();

  constructor(options?: { port?: number; fetchImpl?: typeof fetch }) {
    this.port = options?.port ?? DEFAULT_COMPANION_PORT;
    this.fetchImpl = options?.fetchImpl;
  }

  getPort(): number {
    return this.port;
  }

  setPort(port: number): void {
    const clean = Math.floor(port);
    if (!Number.isInteger(clean) || clean < 1 || clean > 65_535) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Companion port must be between 1 and 65535.', {
        retryable: false,
      });
    }
    this.port = clean;
  }

  getBaseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  isPaired(): boolean {
    if (!this.paired) return false;
    if (this.paired.expiresAt <= Date.now()) {
      this.paired = null;
      return false;
    }
    return true;
  }

  getRecentActions(): CompanionActionEvidence[] {
    return [...this.recentActions];
  }

  recordPendingRequest(input: {
    kind: 'start' | 'pair';
    clientId: string;
    userId: string;
    reason: string;
  }): PendingCompanionRequest {
    const requestId = `bcreq_${Date.now().toString(36)}_${generateNonce().slice(0, 8)}`;
    const rec: PendingCompanionRequest = {
      requestId,
      kind: input.kind,
      clientId: input.clientId,
      userId: input.userId,
      reason: input.reason.trim().slice(0, 320),
      requestedAt: Date.now(),
      status: 'pending',
    };
    this.pendingRequests.set(requestId, rec);
    return { ...rec };
  }

  listPendingRequests(userId?: string): PendingCompanionRequest[] {
    return Array.from(this.pendingRequests.values())
      .filter((r) => r.status === 'pending' && (!userId || r.userId === userId))
      .sort((a, b) => b.requestedAt - a.requestedAt);
  }

  dismissPendingRequest(requestId: string): boolean {
    const rec = this.pendingRequests.get(requestId);
    if (!rec) return false;
    rec.status = 'dismissed';
    return true;
  }

  private getFetch(): typeof fetch {
    const fn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new ExecutionError(ExecutionErrorCode.CAPABILITY_UNAVAILABLE, 'Fetch API unavailable.', {
        retryable: false,
      });
    }
    return fn;
  }

  async checkHealth(): Promise<CompanionHealthStatus> {
    const checkedAt = Date.now();
    const baseUrl = this.getBaseUrl();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_500);
      const res = await this.getFetch()(`${baseUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (!res.ok) {
        return {
          installed: 'unknown',
          running: false,
          paired: this.isPaired(),
          port: this.port,
          baseUrl,
          browserLaunched: false,
          activeBrowserSessions: 0,
          activeTasks: 0,
          checkedAt,
          message: `Companion health endpoint returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        installed: 'detected',
        running: data.status === 'running',
        paired: this.isPaired(),
        port: this.port,
        baseUrl,
        browserLaunched: data.browserLaunched === true,
        activeBrowserSessions: Number(data.activeBrowserSessions ?? 0),
        activeTasks: Number(data.activeTasks ?? 0),
        checkedAt,
        platform: typeof data.platform === 'string' ? data.platform : undefined,
        chromiumAvailable: typeof data.chromiumAvailable === 'boolean' ? data.chromiumAvailable : undefined,
        loopbackOnly: typeof data.loopbackOnly === 'boolean' ? data.loopbackOnly : undefined,
        allowLocalhostForDev: typeof data.allowLocalhostForDev === 'boolean' ? data.allowLocalhostForDev : undefined,
        message: this.isPaired()
          ? 'Local Execution Companion is running and paired.'
          : 'Local Execution Companion is running (awaiting explicit pairing).',
      };
    } catch {
      return {
        installed: 'unknown',
        running: false,
        paired: this.isPaired(),
        port: this.port,
        baseUrl,
        browserLaunched: false,
        activeBrowserSessions: 0,
        activeTasks: 0,
        checkedAt,
        message: 'Local Execution Companion is offline or not started. Start it manually to enable browser automation.',
      };
    }
  }

  async confirmPair(input: {
    challengeId: string;
    oneTimeToken: string;
    userConfirmed: boolean;
  }): Promise<{ paired: true; expiresAt: number; boundOrigin: string }> {
    if (!input.userConfirmed) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        'Explicit user confirmation is required to pair with the Local Execution Companion.',
        { retryable: false }
      );
    }
    const rawBody = JSON.stringify({
      challengeId: input.challengeId.trim(),
      oneTimeToken: input.oneTimeToken.trim(),
      userConfirmed: true,
    });
    const res = await this.getFetch()(`${this.getBaseUrl()}/v1/pair/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok || json.ok !== true) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        String(json.message ?? 'Companion pairing failed.'),
        { retryable: false }
      );
    }
    this.paired = {
      companionSessionId: String(json.companionSessionId),
      sessionSecret: String(json.sessionSecret),
      expiresAt: Number(json.expiresAt),
      boundOrigin: String(json.boundOrigin),
      port: this.port,
    };
    return {
      paired: true,
      expiresAt: this.paired.expiresAt,
      boundOrigin: this.paired.boundOrigin,
    };
  }

  private async signedPost<T>(path: string, bodyObj: unknown, signal?: AbortSignal): Promise<{ status: number; json: T }> {
    if (!this.isPaired() || !this.paired) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Local Execution Companion is not paired.',
        { retryable: false }
      );
    }
    const rawBody = JSON.stringify(bodyObj ?? {});
    const timestamp = String(Date.now());
    const nonce = generateNonce();
    const bodyHash = await sha256HexWeb(rawBody);
    const sigPayload = `POST\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`;
    const signature = await hmacSha256HexWeb(this.paired.sessionSecret, sigPayload);

    const res = await this.getFetch()(`${this.getBaseUrl()}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Companion-Session': this.paired.companionSessionId,
        'X-Companion-Timestamp': timestamp,
        'X-Companion-Nonce': nonce,
        'X-Companion-Signature': signature,
      },
      body: rawBody,
      signal,
    });
    const json = (await res.json()) as T;
    return { status: res.status, json };
  }

  async executeCommand<T = unknown>(
    payload: CompanionCommandPayload,
    signal?: AbortSignal
  ): Promise<CompanionCommandResult<T>> {
    const { json } = await this.signedPost<CompanionCommandResult<T>>('/v1/command', payload, signal);
    if (json?.evidence) {
      this.recentActions.unshift(json.evidence);
      if (this.recentActions.length > 30) {
        this.recentActions.length = 30;
      }
    }
    return json;
  }

  async disconnect(): Promise<void> {
    if (this.isPaired()) {
      await this.signedPost('/v1/disconnect', {}).catch(() => {});
    }
    this.paired = null;
  }

  async stopCompanion(): Promise<void> {
    if (this.isPaired()) {
      await this.signedPost('/v1/stop', {}).catch(() => {});
    }
    this.paired = null;
  }

  clearLocalState(): void {
    this.paired = null;
    this.recentActions.length = 0;
  }
}

export const defaultBrowserCompanionClient = new BrowserCompanionClient();
