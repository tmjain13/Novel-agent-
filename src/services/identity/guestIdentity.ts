import { ClientUserIdentity } from './identityTypes';

const GUEST_STORAGE_KEY = 'novel_agent_local_guest_id_v1';

function makeGuestId(): string {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  return `guest_${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * Creates or restores a local-only Guest identity.
 * Strictly isolated from remote accounts:
 * - Works offline using existing IndexedDB manuscript storage.
 * - Never grants remote MCP, cloud sync, or external service privileges automatically.
 * - Stores ONLY a non-secret random guest identifier locally.
 */
export function getOrCreateGuestIdentity(): ClientUserIdentity {
  let guestId: string | null = null;
  try {
    guestId = globalThis.localStorage?.getItem(GUEST_STORAGE_KEY) ?? null;
    if (!guestId || !/^guest_[0-9a-f]{20}$/.test(guestId)) {
      guestId = makeGuestId();
      globalThis.localStorage?.setItem(GUEST_STORAGE_KEY, guestId);
    }
  } catch {
    guestId = makeGuestId();
  }

  return {
    userId: guestId,
    provider: 'guest',
    providerSubject: guestId,
    displayName: 'Local Guest',
    email: null,
    emailVerified: false,
    isGuest: true,
    remotePrivilegesAllowed: false,
    linkedProviders: ['guest'],
    createdAt: Date.now(),
    sessionStatus: 'active',
  };
}

export function clearGuestIdentityMarker(): void {
  try {
    globalThis.localStorage?.removeItem(GUEST_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}
