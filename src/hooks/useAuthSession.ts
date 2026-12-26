import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AuthErrorCode,
  AuthFlowState,
  AuthService,
  AuthSessionSnapshot,
  defaultAuthService,
  handleAuthenticationError,
  subscribeToAuthEvents,
} from '../services/identity/authService';
import { cancelGooglePrompt } from '../services/identity/googleIdentityClient';
import { defaultIdentityManager, IdentityManager } from '../services/identity/identityManager';
import { ClientUserIdentity } from '../services/identity/identityTypes';

export type AuthNoticeKind = 'success' | 'rotated' | 'logged_out' | null;

export interface UseAuthSessionResult {
  flowState: AuthFlowState;
  user: ClientUserIdentity;
  session: AuthSessionSnapshot | null;
  errorCode: AuthErrorCode | null;
  notice: AuthNoticeKind;
  isBusy: boolean;
  isRotating: boolean;
  isLoggingOut: boolean;
  isOffline: boolean;
  configStatus: ReturnType<AuthService['getConfigurationStatus']>;
  refreshSession: () => Promise<void>;
  startGoogleSignIn: () => Promise<void>;
  prepareGoogleButtonNonce: () => Promise<string | null>;
  completeGoogleButtonSignIn: (idToken: string, nonce: string) => Promise<void>;
  cancelSignIn: () => void;
  continueLocally: () => Promise<void>;
  rotateSession: () => Promise<void>;
  logout: () => Promise<void>;
  clearError: () => void;
}

/**
 * Non-blocking React hook managing Novel Agent's optional Google Authentication
 * and HttpOnly cookie session lifecycle.
 *
 * Guarantees:
 * - Local Guest Mode is active immediately and never blocked by remote checks.
 * - Offline startup succeeds cleanly with zero remote errors.
 * - Session rotation runs ONLY on fresh sign-in or explicit user action (never on render).
 * - Logout and expiration never delete local IndexedDB manuscripts or BYOK session keys.
 * - Syncs sign-out / sign-in / rotation across tabs using non-secret BroadcastChannel events.
 */
export function useAuthSession(options?: {
  authService?: AuthService;
  identityManager?: IdentityManager;
}): UseAuthSessionResult {
  const authService = options?.authService ?? defaultAuthService;
  const identityManager = options?.identityManager ?? defaultIdentityManager;

  const configStatus = authService.getConfigurationStatus();
  const [user, setUser] = useState<ClientUserIdentity>(() => identityManager.getCurrentUser());
  const [session, setSession] = useState<AuthSessionSnapshot | null>(null);
  const [flowState, setFlowState] = useState<AuthFlowState>(() => {
    if (!configStatus.ready) return 'configuration_missing';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'local_guest';
    return 'initializing';
  });
  const [errorCode, setErrorCode] = useState<AuthErrorCode | null>(null);
  const [notice, setNotice] = useState<AuthNoticeKind>(null);
  const [isRotating, setIsRotating] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );

  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const sessionRef = useRef<AuthSessionSnapshot | null>(null);
  sessionRef.current = session;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const syncLocalGuest = useCallback(async () => {
    const guest = await identityManager.enterGuestMode();
    if (!mountedRef.current) return;
    setUser(guest);
    setSession(null);
  }, [identityManager]);

  const applyAuthenticatedSnapshot = useCallback(
    (snapshot: AuthSessionSnapshot) => {
      const ttlMs = Math.max(1000, snapshot.expiresAt - Date.now());
      identityManager.setAuthenticatedUser(
        {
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
        },
        null,
        ttlMs
      );
      if (!mountedRef.current) return;
      setUser(identityManager.getCurrentUser());
      setSession(snapshot);
      setFlowState('authenticated');
      setErrorCode(null);
    },
    [identityManager]
  );

  const refreshSession = useCallback(async () => {
    const status = authService.getConfigurationStatus();
    if (!status.ready) {
      if (!mountedRef.current) return;
      setFlowState('configuration_missing');
      setUser(identityManager.getCurrentUser());
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!mountedRef.current) return;
      setIsOffline(true);
      if (!sessionRef.current) {
        setFlowState('local_guest');
      }
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const current = await authService.getCurrentSession(controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      if (current) {
        applyAuthenticatedSnapshot(current);
      } else {
        const hadActiveSession = Boolean(sessionRef.current);
        await syncLocalGuest();
        if (!mountedRef.current) return;
        setFlowState(hadActiveSession ? 'session_expired' : 'unauthenticated');
      }
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      const mapped = handleAuthenticationError(err);
      if (mapped.code === 'cancelled') return;
      if (mapped.code === 'offline') {
        setIsOffline(true);
        setFlowState(sessionRef.current ? 'authenticated' : 'local_guest');
        return;
      }
      if (
        mapped.code === 'service_unavailable' ||
        mapped.code === 'network_error' ||
        mapped.code === 'timeout' ||
        mapped.code === 'rate_limited'
      ) {
        setErrorCode(mapped.code);
        setFlowState('service_unavailable');
        return;
      }
      setErrorCode(mapped.code);
      setFlowState('error');
    }
  }, [applyAuthenticatedSnapshot, authService, identityManager, syncLocalGuest]);

  // Initial non-blocking session restore on mount
  useEffect(() => {
    if (configStatus.ready) {
      void refreshSession();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configStatus.ready]);

  // Passive online/offline awareness (no polling)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      setIsOffline(false);
    };
    const onOffline = () => {
      setIsOffline(true);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Passive expiry timer (zero polling, zero D1 writes)
  useEffect(() => {
    if (!session || flowState !== 'authenticated') return;
    const remainingMs = session.expiresAt - Date.now();
    if (remainingMs <= 0) {
      void syncLocalGuest().then(() => {
        if (mountedRef.current) setFlowState('session_expired');
      });
      return;
    }
    const cappedMs = Math.min(remainingMs, 24 * 60 * 60 * 1000);
    const timer = setTimeout(() => {
      void syncLocalGuest().then(() => {
        if (mountedRef.current) setFlowState('session_expired');
      });
    }, cappedMs);
    return () => clearTimeout(timer);
  }, [flowState, session, syncLocalGuest]);

  // Cross-tab logout / sign-in / rotation synchronization (non-secret events only)
  useEffect(() => {
    return subscribeToAuthEvents((event) => {
      if (!mountedRef.current) return;
      if (event.type === 'logged_out') {
        identityManager.logout();
        setUser(identityManager.getCurrentUser());
        setSession(null);
        setNotice('logged_out');
        setErrorCode(null);
        setFlowState(configStatus.ready ? 'unauthenticated' : 'configuration_missing');
      } else if (event.type === 'session_expired') {
        identityManager.logout();
        setUser(identityManager.getCurrentUser());
        setSession(null);
        setFlowState('session_expired');
      } else if (event.type === 'signed_in' || event.type === 'session_rotated') {
        if (configStatus.ready) {
          void refreshSession();
        }
      }
    });
  }, [configStatus.ready, identityManager, refreshSession]);

  const startGoogleSignIn = useCallback(async () => {
    if (!authService.getConfigurationStatus().ready) {
      setFlowState('configuration_missing');
      setErrorCode(authService.hasInvalidApiOrigin() ? 'invalid_api_origin' : 'configuration_missing');
      return;
    }
    if (flowState === 'authenticating') return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setFlowState('authenticating');
    setErrorCode(null);
    setNotice(null);

    try {
      const snapshot = await authService.authenticateWithGoogle({ signal: controller.signal });
      if (!mountedRef.current) return;
      applyAuthenticatedSnapshot(snapshot);
      setNotice('success');
    } catch (err) {
      if (!mountedRef.current) return;
      const mapped = handleAuthenticationError(err);
      if (mapped.code === 'already_in_progress') return;
      if (mapped.code === 'cancelled') {
        setErrorCode('cancelled');
        setFlowState(sessionRef.current ? 'authenticated' : 'unauthenticated');
        return;
      }
      setErrorCode(mapped.code);
      if (
        mapped.code === 'service_unavailable' ||
        mapped.code === 'network_error' ||
        mapped.code === 'timeout' ||
        mapped.code === 'rate_limited'
      ) {
        setFlowState('service_unavailable');
      } else if (mapped.code === 'configuration_missing') {
        setFlowState('configuration_missing');
      } else if (mapped.code === 'offline') {
        setIsOffline(true);
        setFlowState('local_guest');
      } else {
        setFlowState('error');
      }
    }
  }, [applyAuthenticatedSnapshot, authService, flowState]);

  const prepareGoogleButtonNonce = useCallback(async (): Promise<string | null> => {
    if (!authService.getConfigurationStatus().ready) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    try {
      const { nonce } = await authService.requestNonce();
      return nonce;
    } catch {
      return null;
    }
  }, [authService]);

  const completeGoogleButtonSignIn = useCallback(
    async (idToken: string, nonce: string) => {
      if (flowState === 'authenticating') return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setFlowState('authenticating');
      setErrorCode(null);
      setNotice(null);

      try {
        const snapshot = await authService.completeGoogleCredentialExchange({
          idToken,
          nonce,
          signal: controller.signal,
        });
        if (!mountedRef.current) return;
        applyAuthenticatedSnapshot(snapshot);
        setNotice('success');
      } catch (err) {
        if (!mountedRef.current) return;
        const mapped = handleAuthenticationError(err);
        setErrorCode(mapped.code);
        setFlowState(
          mapped.code === 'service_unavailable' || mapped.code === 'network_error' || mapped.code === 'timeout'
            ? 'service_unavailable'
            : 'error'
        );
      }
    },
    [applyAuthenticatedSnapshot, authService, flowState]
  );

  const cancelSignIn = useCallback(() => {
    abortRef.current?.abort();
    cancelGooglePrompt();
    setErrorCode('cancelled');
    setFlowState(sessionRef.current ? 'authenticated' : 'unauthenticated');
  }, []);

  const continueLocally = useCallback(async () => {
    abortRef.current?.abort();
    cancelGooglePrompt();
    setErrorCode(null);
    setNotice(null);
    await syncLocalGuest();
    if (mountedRef.current) {
      setFlowState('local_guest');
    }
  }, [syncLocalGuest]);

  const rotateSession = useCallback(async () => {
    if (!sessionRef.current || isRotating) return;
    setIsRotating(true);
    setErrorCode(null);
    setNotice(null);
    try {
      const rotated = await authService.rotateSession();
      if (!mountedRef.current) return;
      setSession((prev) => (prev ? { ...prev, expiresAt: rotated.expiresAt } : prev));
      setNotice('rotated');
    } catch (err) {
      if (!mountedRef.current) return;
      const mapped = handleAuthenticationError(err);
      if (mapped.code === 'authentication_required' || mapped.code === 'account_revoked') {
        await syncLocalGuest();
        setFlowState('session_expired');
      } else {
        setErrorCode(mapped.code);
      }
    } finally {
      if (mountedRef.current) setIsRotating(false);
    }
  }, [authService, isRotating, syncLocalGuest]);

  const logout = useCallback(async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    setErrorCode(null);
    try {
      await authService.logout();
      if (!mountedRef.current) return;
      setUser(identityManager.getCurrentUser());
      setSession(null);
      setNotice('logged_out');
      setFlowState(configStatus.ready ? 'unauthenticated' : 'configuration_missing');
    } finally {
      if (mountedRef.current) setIsLoggingOut(false);
    }
  }, [authService, configStatus.ready, identityManager, isLoggingOut]);

  const clearError = useCallback(() => {
    setErrorCode(null);
    setNotice(null);
  }, []);

  return {
    flowState,
    user,
    session,
    errorCode,
    notice,
    isBusy: flowState === 'authenticating' || isRotating || isLoggingOut,
    isRotating,
    isLoggingOut,
    isOffline,
    configStatus,
    refreshSession,
    startGoogleSignIn,
    prepareGoogleButtonNonce,
    completeGoogleButtonSignIn,
    cancelSignIn,
    continueLocally,
    rotateSession,
    logout,
    clearError,
  };
}
