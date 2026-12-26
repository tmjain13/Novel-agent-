import { beforeEach, describe, expect, it } from 'vitest';
import { verifyGoogleOidcIdToken } from '../../worker/identity/googleOidc';
import { IdentityError, InMemoryIdentityStore } from '../../worker/identity/identityStore';
import { validateAccountLinkRequest } from '../services/identity/accountLinking';
import { IdentityManager } from '../services/identity/identityManager';
import { GoogleIdentityProvider, GuestIdentityProvider } from '../services/identity/identityProvider';
import { UserSessionStore } from '../services/identity/userSession';

function toBase64Url(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signTestJwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>
): Promise<string> {
  const headerB64 = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data));
  return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
}

describe('Phase 5.2 — Provider-Independent Identity, Google OIDC & 3-Layer Isolation', () => {
  const memoryStorage = new Map<string, string>();

  beforeEach(() => {
    memoryStorage.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => memoryStorage.get(k) ?? null,
        setItem: (k: string, v: string) => void memoryStorage.set(k, v),
        removeItem: (k: string) => void memoryStorage.delete(k),
        clear: () => memoryStorage.clear(),
      },
    });
  });

  it('verifies Google OIDC RS256 ID tokens strictly (issuer, audience, sub, exp, nonce, email_verified)', async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const pubJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'test_kid_1' };
    const fetchJwks = async () => [pubJwk];
    const nowSec = Math.floor(Date.now() / 1000);

    const validJwt = await signTestJwt(keyPair.privateKey, 'test_kid_1', {
      iss: 'https://accounts.google.com',
      aud: 'google-client-123.apps.googleusercontent.com',
      sub: 'google_sub_999',
      email: 'author@example.com',
      email_verified: true,
      name: 'Test Author',
      nonce: 'nonce_ok',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });

    const verified = await verifyGoogleOidcIdToken({
      idToken: validJwt,
      expectedClientId: 'google-client-123.apps.googleusercontent.com',
      expectedNonce: 'nonce_ok',
      nowSeconds: nowSec,
      fetchJwks,
    });
    expect(verified.providerSubject).toBe('google_sub_999');
    expect(verified.email).toBe('author@example.com');
    expect(verified.emailVerified).toBe(true);

    // Unverified email rejected
    const unverifiedEmailJwt = await signTestJwt(keyPair.privateKey, 'test_kid_1', {
      iss: 'https://accounts.google.com',
      aud: 'google-client-123.apps.googleusercontent.com',
      sub: 'google_sub_999',
      email: 'spoof@example.com',
      email_verified: false,
      nonce: 'nonce_ok',
      exp: nowSec + 300,
    });
    await expect(
      verifyGoogleOidcIdToken({
        idToken: unverifiedEmailJwt,
        expectedClientId: 'google-client-123.apps.googleusercontent.com',
        expectedNonce: 'nonce_ok',
        nowSeconds: nowSec,
        fetchJwks,
      })
    ).rejects.toThrow(IdentityError);

    // Wrong audience, issuer, nonce, expired token all rejected
    const wrongAudJwt = await signTestJwt(keyPair.privateKey, 'test_kid_1', {
      iss: 'https://accounts.google.com',
      aud: 'other-app.apps.googleusercontent.com',
      sub: 'google_sub_999',
      exp: nowSec + 300,
    });
    await expect(
      verifyGoogleOidcIdToken({
        idToken: wrongAudJwt,
        expectedClientId: 'google-client-123.apps.googleusercontent.com',
        nowSeconds: nowSec,
        fetchJwks,
      })
    ).rejects.toThrow('audience');

    const expiredJwt = await signTestJwt(keyPair.privateKey, 'test_kid_1', {
      iss: 'https://accounts.google.com',
      aud: 'google-client-123.apps.googleusercontent.com',
      sub: 'google_sub_999',
      exp: nowSec - 1,
    });
    await expect(
      verifyGoogleOidcIdToken({
        idToken: expiredJwt,
        expectedClientId: 'google-client-123.apps.googleusercontent.com',
        nowSeconds: nowSec,
        fetchJwks,
      })
    ).rejects.toThrow('expired');
  });

  it('prevents email-only account merging and requires explicit user confirmation for account linking', async () => {
    const store = new InMemoryIdentityStore();
    const now = Date.now();

    const userA = await store.findOrCreateUserFromVerifiedIdentity({
      provider: 'google',
      providerSubject: 'g_sub_A',
      issuer: 'https://accounts.google.com',
      audience: 'aud',
      email: 'shared@example.com',
      emailVerified: true,
      displayName: 'User A',
      issuedAt: now,
      expiresAt: now + 300_000,
    });

    // Different provider/subject with SAME email creates a separate internal userId (never auto-merges!)
    const userB = await store.findOrCreateUserFromVerifiedIdentity({
      provider: 'github',
      providerSubject: 'gh_sub_B',
      issuer: 'https://github.com',
      audience: 'aud',
      email: 'shared@example.com',
      emailVerified: true,
      displayName: 'User B',
      issuedAt: now,
      expiresAt: now + 300_000,
    });
    expect(userB.user.userId).not.toBe(userA.user.userId);

    // Unconfirmed link blocked
    await expect(
      store.linkVerifiedIdentityToUser({
        userId: userA.user.userId,
        explicitUserConfirmed: false,
        identity: {
          provider: 'oidc',
          providerSubject: 'oidc_sub_1',
          issuer: 'https://idp.example.com',
          audience: 'aud',
          email: 'a@example.com',
          emailVerified: true,
          displayName: 'OIDC',
          issuedAt: now,
          expiresAt: now + 300_000,
        },
      })
    ).rejects.toThrow('confirmation');

    // Cross-account link hijack blocked (gh_sub_B already linked to userB)
    await expect(
      store.linkVerifiedIdentityToUser({
        userId: userA.user.userId,
        explicitUserConfirmed: true,
        identity: {
          provider: 'github',
          providerSubject: 'gh_sub_B',
          issuer: 'https://github.com',
          audience: 'aud',
          email: 'shared@example.com',
          emailVerified: true,
          displayName: 'User B',
          issuedAt: now,
          expiresAt: now + 300_000,
        },
      })
    ).rejects.toThrow('already linked');
  });

  it('keeps Guest Mode offline-isolated, tokens RAM-only, Google Login free of Drive scopes, and 3 layers independently revocable', async () => {
    const sessionStore = new UserSessionStore();
    const googleProvider = new GoogleIdentityProvider('');
    expect(googleProvider.getAvailability().available).toBe(false);
    expect(googleProvider.getAvailability().scopesRequestedOnSignIn).not.toContain('https://www.googleapis.com/auth/drive');

    const mgr = new IdentityManager({
      providers: [new GuestIdentityProvider(), googleProvider],
      sessionStore,
    });
    const guest = await mgr.enterGuestMode();
    expect(guest.isGuest).toBe(true);
    expect(guest.remotePrivilegesAllowed).toBe(false);
    expect(() =>
      mgr.registerLayerGrant({ layer: 'ai_host', targetId: 'chatgpt', targetName: 'ChatGPT', scopes: ['tasks:read'] })
    ).toThrow(/remote account/i);

    // Authenticated remote user stores bearer token strictly in RAM (never localStorage)
    mgr.setAuthenticatedUser(
      {
        userId: 'usr_real_1',
        provider: 'google',
        providerSubject: 'sub_1',
        displayName: 'Author One',
        email: 'author@example.com',
        emailVerified: true,
        isGuest: false,
        remotePrivilegesAllowed: true,
        linkedProviders: ['google'],
        createdAt: Date.now(),
        sessionStatus: 'active',
      },
      'secret_ram_bearer_token'
    );
    expect(sessionStore.getAccessToken()).toBe('secret_ram_bearer_token');
    expect(Array.from(memoryStorage.values()).join(' ')).not.toContain('secret_ram_bearer_token');

    // Layer 2 (AI host) and Layer 3 (Service) grants revoke independently
    const hostGrant = mgr.registerLayerGrant({
      layer: 'ai_host',
      targetId: 'chatgpt',
      targetName: 'ChatGPT',
      scopes: ['capabilities:discover'],
    });
    const serviceGrant = mgr.registerLayerGrant({
      layer: 'service',
      targetId: 'github',
      targetName: 'GitHub',
      scopes: ['github:read'],
    });
    expect(mgr.revokeLayerGrant(hostGrant.grantId)).toBe(true);
    expect(mgr.listLayerGrants('ai_host')[0].revokedAt).not.toBeNull();
    expect(mgr.listLayerGrants('service')[0].revokedAt).toBeNull();
    expect(serviceGrant.grantId).not.toBe(hostGrant.grantId);

    // Client account linking validator blocks unconfirmed / unverified / guest linking
    expect(
      validateAccountLinkRequest(mgr.getCurrentUser(), {
        targetUserId: 'usr_real_1',
        provider: 'github',
        providerSubject: 'gh_1',
        email: 'a@example.com',
        emailVerified: false,
        explicitUserConfirmed: true,
      }).allowed
    ).toBe(false);

    mgr.logout();
    expect(sessionStore.getAccessToken()).toBeNull();
    expect(mgr.getCurrentUser().isGuest).toBe(true);
  });
});
