export type ClientIdentityProviderId = 'guest' | 'google' | 'github' | 'oidc';

export type AuthorizationLayerId = 'user_auth' | 'ai_host' | 'service';

export interface ClientUserIdentity {
  userId: string;
  provider: ClientIdentityProviderId;
  providerSubject: string;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
  isGuest: boolean;
  /** Guest identities never gain remote connector or cross-device privileges automatically. */
  remotePrivilegesAllowed: boolean;
  linkedProviders: ClientIdentityProviderId[];
  createdAt: number;
  sessionStatus: 'active' | 'revoked';
}

export interface ClientAuthSession {
  sessionId: string;
  userId: string;
  provider: ClientIdentityProviderId;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface IdentityProviderAvailability {
  id: ClientIdentityProviderId;
  name: string;
  configured: boolean;
  available: boolean;
  statusMessage: string;
  scopesRequestedOnSignIn: readonly string[];
}

export interface IndependentLayerGrant {
  grantId: string;
  layer: AuthorizationLayerId;
  userId: string;
  targetId: string;
  targetName: string;
  scopes: string[];
  grantedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}
