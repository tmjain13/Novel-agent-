import {
  AuthService,
  defaultAuthService,
  getConfiguredAuthApiOrigin,
  getConfiguredGoogleClientId,
} from './authService';
import {
  ClientIdentityProviderId,
  ClientUserIdentity,
  IdentityProviderAvailability,
} from './identityTypes';
import { getOrCreateGuestIdentity } from './guestIdentity';

export interface IdentityProviderAdapter {
  readonly id: ClientIdentityProviderId;
  readonly name: string;
  getAvailability(): IdentityProviderAvailability;
  authenticate(): Promise<ClientUserIdentity>;
}

/**
 * Offline-first local guest identity provider (always available).
 */
export class GuestIdentityProvider implements IdentityProviderAdapter {
  readonly id = 'guest' as const;
  readonly name = 'Local Guest Mode';

  getAvailability(): IdentityProviderAvailability {
    return {
      id: this.id,
      name: this.name,
      configured: true,
      available: true,
      statusMessage: 'Active local-only workspace. No remote account required.',
      scopesRequestedOnSignIn: [],
    };
  }

  async authenticate(): Promise<ClientUserIdentity> {
    return getOrCreateGuestIdentity();
  }
}

/**
 * Optional Google OIDC identity provider.
 * - Never requests Google Drive scopes during basic sign-in (strictly openid profile email).
 * - Reports honest unavailable state when VITE_GOOGLE_CLIENT_ID or VITE_AUTH_API_ORIGIN is not configured.
 * - Delegates actual sign-in to the nonce-based, HttpOnly-cookie AuthService flow.
 * - Never displays a fake working login flow.
 */
export class GoogleIdentityProvider implements IdentityProviderAdapter {
  readonly id = 'google' as const;
  readonly name = 'Google Sign-In (Optional)';
  private readonly clientId: string;
  private readonly apiOrigin: string | null;
  private readonly authService: AuthService;

  constructor(clientId?: string, options?: { apiOrigin?: string; authService?: AuthService }) {
    this.clientId = getConfiguredGoogleClientId(clientId);
    this.apiOrigin =
      options?.authService?.getApiOrigin() ??
      getConfiguredAuthApiOrigin(options?.apiOrigin);
    this.authService =
      options?.authService ??
      (clientId !== undefined || options?.apiOrigin !== undefined
        ? new AuthService({
            googleClientId: this.clientId,
            apiOrigin: options?.apiOrigin,
          })
        : defaultAuthService);
  }

  getAvailability(): IdentityProviderAvailability {
    const hasClientId = this.clientId.length > 0;
    const hasApiOrigin = Boolean(this.apiOrigin);
    const configured = hasClientId && hasApiOrigin;
    let statusMessage =
      'Configured with basic identity scopes only (Google Drive BYOS remains completely separate).';
    if (!hasClientId && !hasApiOrigin) {
      statusMessage =
        'Not configured yet (set VITE_GOOGLE_CLIENT_ID and VITE_AUTH_API_ORIGIN to enable).';
    } else if (!hasClientId) {
      statusMessage = 'Not configured yet (set VITE_GOOGLE_CLIENT_ID to enable Google Sign-In).';
    } else if (!hasApiOrigin) {
      statusMessage =
        'Authentication Worker URL missing or invalid (set HTTPS VITE_AUTH_API_ORIGIN to enable).';
    }
    return {
      id: this.id,
      name: this.name,
      configured,
      available: configured,
      statusMessage,
      scopesRequestedOnSignIn: ['openid', 'profile', 'email'],
    };
  }

  async authenticate(): Promise<ClientUserIdentity> {
    if (!this.clientId) {
      throw new Error(
        'Google Sign-In is not configured in this environment. Continue in Local Guest Mode or configure VITE_GOOGLE_CLIENT_ID first.'
      );
    }
    if (!this.apiOrigin) {
      throw new Error(
        'Authentication backend URL is not configured. Set HTTPS VITE_AUTH_API_ORIGIN to connect to the staging Worker.'
      );
    }
    const snapshot = await this.authService.authenticateWithGoogle();
    return {
      userId: snapshot.userId,
      provider: snapshot.provider,
      providerSubject: snapshot.userId,
      displayName: snapshot.displayName ?? 'Verified User',
      email: null,
      emailVerified: snapshot.emailVerified,
      isGuest: false,
      remotePrivilegesAllowed: true,
      linkedProviders: [snapshot.provider],
      createdAt: Date.now(),
      sessionStatus: 'active',
    };
  }
}
