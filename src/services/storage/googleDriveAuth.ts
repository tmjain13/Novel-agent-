import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  browserPopupRedirectResolver,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
  Auth,
} from 'firebase/auth';
import firebaseConfig from '../../../firebase-applet-config.json';

// Minimum least-privilege Google Drive scope: only files created or opened by Novel Agent
export const GOOGLE_DRIVE_BYOS_SCOPES = ['https://www.googleapis.com/auth/drive.file'];

let appInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let isSigningIn = false;

// Strictly RAM-only Google OAuth access token (never written to localStorage, sessionStorage, or IndexedDB)
let cachedDriveAccessToken: string | null = null;
let cachedDriveUser: User | null = null;

function ensureFirebaseAuth(): Auth {
  if (authInstance) return authInstance;
  const existingApps = getApps();
  appInstance = existingApps.length > 0 ? existingApps[0] : initializeApp(firebaseConfig);
  try {
    // Avoid attaching browserPopupRedirectResolver eagerly at init time:
    // on mobile/Safari/iOS Firebase proactively injects https://apis.google.com/js/api.js
    // even when the user never clicks "Sign in with Google" (e.g. local backup / diagnostics).
    authInstance = initializeAuth(appInstance, {
      persistence: [
        indexedDBLocalPersistence,
        browserLocalPersistence,
        browserSessionPersistence,
      ],
    });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'auth/already-initialized') {
      authInstance = getAuth(appInstance);
    } else {
      throw err;
    }
  }
  return authInstance;
}

export function initGoogleDriveAuthListener(
  onAuthChange?: (user: User | null, accessToken: string | null) => void
): () => void {
  const auth = ensureFirebaseAuth();
  return onAuthStateChanged(auth, (user) => {
    cachedDriveUser = user;
    if (!user) {
      cachedDriveAccessToken = null;
    } else if (!cachedDriveAccessToken && !isSigningIn) {
      // Signed-in Firebase session without a RAM OAuth token (e.g. after page reload)
      cachedDriveAccessToken = null;
    }
    onAuthChange?.(user, cachedDriveAccessToken);
  });
}

export async function signInWithGoogleDriveBYOS(): Promise<{ user: User; accessToken: string }> {
  const auth = ensureFirebaseAuth();
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_DRIVE_BYOS_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({ prompt: 'consent' });

  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider, browserPopupRedirectResolver);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google sign-in succeeded, but no Drive access token was returned. Please try again.');
    }
    cachedDriveAccessToken = credential.accessToken;
    cachedDriveUser = result.user;
    return { user: result.user, accessToken: credential.accessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getGoogleDriveAccessToken(): string | null {
  return cachedDriveAccessToken;
}

export function getGoogleDriveUser(): User | null {
  return cachedDriveUser;
}

export function clearGoogleDriveAccessToken(): void {
  cachedDriveAccessToken = null;
}

export async function disconnectGoogleDriveBYOS(): Promise<void> {
  const tokenToRevoke = cachedDriveAccessToken;
  cachedDriveAccessToken = null;
  cachedDriveUser = null;

  if (tokenToRevoke && typeof fetch === 'function') {
    try {
      await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokenToRevoke }).toString(),
      });
    } catch {
      // Best-effort remote revocation; local RAM token is already cleared
    }
  }

  try {
    const auth = ensureFirebaseAuth();
    await auth.signOut();
  } catch {
    // Ignore if Firebase auth wasn't initialized in offline/test environments
  }
}

export function setGoogleDriveAccessTokenForTests(token: string | null): void {
  cachedDriveAccessToken = token;
}
