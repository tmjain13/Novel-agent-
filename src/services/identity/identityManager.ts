import { getOrCreateGuestIdentity } from './guestIdentity';
import {
  GoogleIdentityProvider,
  GuestIdentityProvider,
  IdentityProviderAdapter,
} from './identityProvider';
import {
  AuthorizationLayerId,
  ClientIdentityProviderId,
  ClientUserIdentity,
  IdentityProviderAvailability,
  IndependentLayerGrant,
} from './identityTypes';
import { defaultUserSessionStore, UserSessionStore } from './userSession';

/**
 * Coordinates provider-independent identity AND enforces strict independence across:
 *   Layer 1: Novel Agent User Authentication (who the human is)
 *   Layer 2: AI Host Authorization (which external MCP client may access capabilities)
 *   Layer 3: External Service Authorization (GitHub, Cloudflare, Google Drive BYOS, etc.)
 *
 * Revoking one layer never silently grants or escalates another.
 */
export class IdentityManager {
  private readonly providers = new Map<ClientIdentityProviderId, IdentityProviderAdapter>();
  private readonly sessionStore: UserSessionStore;
  private readonly grants = new Map<string, IndependentLayerGrant>();
  private currentUser: ClientUserIdentity;

  constructor(options?: {
    providers?: IdentityProviderAdapter[];
    sessionStore?: UserSessionStore;
  }) {
    this.sessionStore = options?.sessionStore ?? defaultUserSessionStore;
    const list = options?.providers ?? [new GuestIdentityProvider(), new GoogleIdentityProvider()];
    for (const p of list) {
      this.providers.set(p.id, p);
    }
    this.currentUser = getOrCreateGuestIdentity();
  }

  listProviders(): IdentityProviderAvailability[] {
    return Array.from(this.providers.values()).map((p) => p.getAvailability());
  }

  getCurrentUser(): ClientUserIdentity {
    return { ...this.currentUser, linkedProviders: [...this.currentUser.linkedProviders] };
  }

  async enterGuestMode(): Promise<ClientUserIdentity> {
    this.sessionStore.clear();
    this.currentUser = getOrCreateGuestIdentity();
    this.sessionStore.setSession({
      sessionId: `gsess_${Date.now().toString(36)}`,
      userId: this.currentUser.userId,
      provider: 'guest',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      revokedAt: null,
    });
    return this.getCurrentUser();
  }

  setAuthenticatedUser(user: ClientUserIdentity, ramAccessToken?: string | null, ttlMs = 15 * 60 * 1000): void {
    this.currentUser = { ...user, linkedProviders: [...user.linkedProviders] };
    this.sessionStore.setSession(
      {
        sessionId: `usess_${Date.now().toString(36)}`,
        userId: user.userId,
        provider: user.provider,
        createdAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
        revokedAt: null,
      },
      ramAccessToken ?? null
    );
  }

  registerLayerGrant(input: {
    layer: AuthorizationLayerId;
    targetId: string;
    targetName: string;
    scopes: string[];
    expiresAt?: number | null;
  }): IndependentLayerGrant {
    if (this.currentUser.isGuest && input.layer === 'ai_host') {
      throw new Error('Remote AI host authorization requires signing in with a verified remote account.');
    }
    const grant: IndependentLayerGrant = {
      grantId: `grt_${input.layer}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      layer: input.layer,
      userId: this.currentUser.userId,
      targetId: input.targetId,
      targetName: input.targetName,
      scopes: [...input.scopes],
      grantedAt: Date.now(),
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    };
    this.grants.set(grant.grantId, grant);
    return { ...grant, scopes: [...grant.scopes] };
  }

  listLayerGrants(layer?: AuthorizationLayerId): IndependentLayerGrant[] {
    return Array.from(this.grants.values())
      .filter((g) => g.userId === this.currentUser.userId && (!layer || g.layer === layer))
      .map((g) => ({ ...g, scopes: [...g.scopes] }));
  }

  /** Revokes a single grant on one layer without affecting unrelated layers or grants. */
  revokeLayerGrant(grantId: string): boolean {
    const g = this.grants.get(grantId);
    if (!g || g.userId !== this.currentUser.userId || g.revokedAt !== null) return false;
    g.revokedAt = Date.now();
    return true;
  }

  /** Logs out Layer 1 user auth while revoking RAM tokens cleanly. */
  logout(): void {
    this.sessionStore.revoke();
    this.currentUser = getOrCreateGuestIdentity();
  }
}

export const defaultIdentityManager = new IdentityManager();
