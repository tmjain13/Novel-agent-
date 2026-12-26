import { ClientAuthSession } from './identityTypes';

/**
 * Strictly RAM-only user session & bearer token store.
 * Raw session tokens are NEVER written to localStorage, sessionStorage, or IndexedDB.
 */
export class UserSessionStore {
  private activeSession: ClientAuthSession | null = null;
  private ramAccessToken: string | null = null;

  setSession(session: ClientAuthSession, accessToken?: string | null): void {
    this.activeSession = { ...session };
    this.ramAccessToken = accessToken ?? null;
  }

  getSession(): ClientAuthSession | null {
    if (!this.activeSession) return null;
    if (this.activeSession.revokedAt !== null || this.activeSession.expiresAt <= Date.now()) {
      this.clear();
      return null;
    }
    return { ...this.activeSession };
  }

  getAccessToken(): string | null {
    if (!this.getSession()) return null;
    return this.ramAccessToken;
  }

  revoke(): boolean {
    if (!this.activeSession) return false;
    this.activeSession.revokedAt = Date.now();
    this.activeSession = null;
    this.ramAccessToken = null;
    return true;
  }

  clear(): void {
    this.activeSession = null;
    this.ramAccessToken = null;
  }
}

export const defaultUserSessionStore = new UserSessionStore();
