import crypto from 'node:crypto';
import type { BrowserContext, Page } from 'playwright';
import { CompanionSecurityError, validateBrowserTargetUrl } from './security.ts';
import { BrowserSessionInfo, CompanionLimits } from './types.ts';

export interface ActiveBrowserSession {
  info: BrowserSessionInfo;
  context: BrowserContext;
  page: Page;
}

/**
 * Manages isolated Playwright browser sessions with strict caps, idle expiry,
 * origin allowlists, and crash/revocation cleanup.
 */
export class BrowserSessionManager {
  private readonly sessions = new Map<string, ActiveBrowserSession>();
  private readonly limits: CompanionLimits;
  private readonly nowFn: () => number;
  private readonly onSessionClosed?: (sessionId: string) => Promise<void>;

  constructor(options: {
    limits: CompanionLimits;
    now?: () => number;
    onSessionClosed?: (sessionId: string) => Promise<void>;
  }) {
    this.limits = options.limits;
    this.nowFn = options.now ?? (() => Date.now());
    this.onSessionClosed = options.onSessionClosed;
  }

  async pruneExpired(): Promise<void> {
    const now = this.nowFn();
    for (const [id, sess] of this.sessions.entries()) {
      const idleExpired = now - sess.info.lastActivityAt > this.limits.sessionIdleTimeoutMs;
      const ttlExpired = now >= sess.info.expiresAt;
      if (idleExpired || ttlExpired) {
        sess.info.status = 'expired';
        await this.closeSessionInternal(id, 'expired');
      }
    }
  }

  async createSession(input: {
    userId: string;
    clientId: string;
    allowedOrigins: string[];
    allowLocalhostForDev: boolean;
    permissionScope: 'read-only' | 'read-write';
    createIsolatedContext: (allowedOrigins: string[], allowLocalhostForDev: boolean) => Promise<{ context: BrowserContext; page: Page }>;
  }): Promise<BrowserSessionInfo> {
    await this.pruneExpired();

    if (this.sessions.size >= this.limits.maxActiveSessions) {
      throw new CompanionSecurityError(
        'MAX_SESSIONS_REACHED',
        `Maximum active browser sessions (${this.limits.maxActiveSessions}) reached. Close an existing session first.`,
        429
      );
    }

    if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length === 0) {
      throw new CompanionSecurityError(
        'ORIGINS_REQUIRED',
        'At least one explicitly approved origin is required to open a browser session.',
        400
      );
    }

    const normalizedOrigins: string[] = [];
    for (const raw of input.allowedOrigins.slice(0, 10)) {
      const parsed = validateBrowserTargetUrl(raw, {
        allowedOrigins: [],
        allowLocalhostForDev: input.allowLocalhostForDev,
        enforceOriginAllowlist: false,
      });
      if (!normalizedOrigins.includes(parsed.origin)) {
        normalizedOrigins.push(parsed.origin);
      }
    }

    const { context, page } = await input.createIsolatedContext(normalizedOrigins, input.allowLocalhostForDev);
    const now = this.nowFn();
    const sessionId = `bsess_${crypto.randomBytes(8).toString('hex')}`;

    const info: BrowserSessionInfo = {
      sessionId,
      userId: input.userId,
      clientId: input.clientId,
      status: 'ready',
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + this.limits.sessionTtlMs,
      allowedOrigins: normalizedOrigins,
      allowLocalhostForDev: input.allowLocalhostForDev,
      permissionScope: input.permissionScope,
      currentUrl: null,
      pageTitle: null,
      pageStateHash: null,
      isolatedContext: true,
      evidenceCount: 0,
      downloadCount: 0,
    };

    const active: ActiveBrowserSession = { info, context, page };
    this.sessions.set(sessionId, active);

    page.on('crash', () => {
      active.info.status = 'crashed';
      void this.closeSessionInternal(sessionId, 'crashed');
    });

    return { ...info };
  }

  getSession(sessionId: string): ActiveBrowserSession {
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      throw new CompanionSecurityError('SESSION_NOT_FOUND', `Browser session "${sessionId}" not found or closed.`, 404);
    }
    const now = this.nowFn();
    if (now >= sess.info.expiresAt || now - sess.info.lastActivityAt > this.limits.sessionIdleTimeoutMs) {
      void this.closeSessionInternal(sessionId, 'expired');
      throw new CompanionSecurityError('SESSION_EXPIRED', `Browser session "${sessionId}" has expired.`, 410);
    }
    return sess;
  }

  touch(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (sess) sess.info.lastActivityAt = this.nowFn();
  }

  listSessions(): BrowserSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }));
  }

  async closeSession(sessionId: string, reason: 'closed' | 'revoked' = 'closed'): Promise<boolean> {
    if (!this.sessions.has(sessionId)) return false;
    await this.closeSessionInternal(sessionId, reason);
    return true;
  }

  async closeAll(reason: 'closed' | 'revoked' | 'crashed' = 'closed'): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.closeSessionInternal(id, reason);
    }
  }

  private async closeSessionInternal(sessionId: string, status: BrowserSessionInfo['status']): Promise<void> {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    sess.info.status = status;
    this.sessions.delete(sessionId);
    await sess.context.close().catch(() => {});
    if (this.onSessionClosed) {
      await this.onSessionClosed(sessionId).catch(() => {});
    }
  }
}
