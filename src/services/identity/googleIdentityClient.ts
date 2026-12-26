/**
 * Official Google Identity Services (GIS) lazy loader and client wrapper.
 *
 * Security & privacy guarantees:
 * - Loads ONLY the official Google Identity Services library (`https://accounts.google.com/gsi/client`).
 * - Never loads the script when `VITE_GOOGLE_CLIENT_ID` is absent.
 * - Deduplicates script tags and concurrent load promises.
 * - Never requests Drive, Gmail, Calendar, or Contacts scopes (basic identity ID token only).
 * - Never logs, persists, or copies ID tokens to localStorage/sessionStorage/IndexedDB.
 */

export const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
export const GIS_SCRIPT_ELEMENT_ID = 'novel-agent-gis-sdk';

export interface GisCredentialResponse {
  credential?: string;
  select_by?: string;
  clientId?: string;
}

export interface GisPromptNotification {
  isNotDisplayed?: () => boolean;
  isSkippedMoment?: () => boolean;
  isDismissedMoment?: () => boolean;
  getNotDisplayedReason?: () => string;
  getSkippedReason?: () => string;
  getDismissedReason?: () => string;
}

export interface GisIdConfiguration {
  client_id: string;
  callback: (response: GisCredentialResponse) => void;
  nonce?: string;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  context?: 'signin' | 'signup' | 'use';
  itp_support?: boolean;
  use_fedcm_for_prompt?: boolean;
}

export interface GisButtonOptions {
  type?: 'standard' | 'icon';
  theme?: 'outline' | 'filled_blue' | 'filled_black';
  size?: 'large' | 'medium' | 'small';
  text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
  shape?: 'rectangular' | 'pill' | 'circle' | 'square';
  logo_alignment?: 'left' | 'center';
  width?: number;
  locale?: string;
}

export interface GoogleIdentityGlobal {
  accounts?: {
    id?: {
      initialize: (config: GisIdConfiguration) => void;
      renderButton: (parent: HTMLElement, options: GisButtonOptions) => void;
      prompt: (momentListener?: (notification: GisPromptNotification) => void) => void;
      cancel: () => void;
      disableAutoSelect: () => void;
    };
  };
}

declare global {
  interface Window {
    google?: GoogleIdentityGlobal;
  }
}

export class GisClientError extends Error {
  readonly code: 'script_unavailable' | 'cancelled' | 'timeout' | 'configuration_missing';

  constructor(
    code: 'script_unavailable' | 'cancelled' | 'timeout' | 'configuration_missing',
    message: string
  ) {
    super(message);
    this.name = 'GisClientError';
    this.code = code;
  }
}

let scriptLoadPromise: Promise<void> | null = null;
let lastInitializedKey: string | null = null;
let activeCallback: ((response: GisCredentialResponse) => void) | null = null;

function getGisIdApi() {
  if (typeof window === 'undefined') return null;
  return window.google?.accounts?.id ?? null;
}

export function isGoogleIdentityScriptLoaded(): boolean {
  return Boolean(getGisIdApi());
}

/**
 * Lazily injects the official GIS client script once. Safe against duplicate calls.
 */
export function loadGoogleIdentityScript(options?: { timeoutMs?: number }): Promise<void> {
  if (isGoogleIdentityScriptLoaded()) {
    return Promise.resolve();
  }
  if (typeof document === 'undefined') {
    return Promise.reject(
      new GisClientError('script_unavailable', 'Google Identity Services requires a browser environment.')
    );
  }
  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  const timeoutMs = options?.timeoutMs ?? 12_000;

  scriptLoadPromise = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        scriptLoadPromise = null;
        reject(err);
      } else {
        resolve();
      }
    };

    const timer = setTimeout(() => {
      const existing = document.getElementById(GIS_SCRIPT_ELEMENT_ID);
      if (existing && !isGoogleIdentityScriptLoaded()) {
        existing.remove();
      }
      finish(new GisClientError('timeout', 'Timed out loading Google Identity Services script.'));
    }, timeoutMs);

    const existing = document.getElementById(GIS_SCRIPT_ELEMENT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (isGoogleIdentityScriptLoaded()) {
        finish();
        return;
      }
      existing.addEventListener(
        'load',
        () => {
          if (isGoogleIdentityScriptLoaded()) finish();
          else finish(new GisClientError('script_unavailable', 'Google Identity Services API did not initialize.'));
        },
        { once: true }
      );
      existing.addEventListener(
        'error',
        () => {
          existing.remove();
          finish(new GisClientError('script_unavailable', 'Failed to load Google Identity Services script.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.id = GIS_SCRIPT_ELEMENT_ID;
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.referrerPolicy = 'strict-origin-when-cross-origin';
    script.onload = () => {
      if (isGoogleIdentityScriptLoaded()) {
        finish();
      } else {
        script.remove();
        finish(new GisClientError('script_unavailable', 'Google Identity Services loaded without expected API.'));
      }
    };
    script.onerror = () => {
      script.remove();
      finish(new GisClientError('script_unavailable', 'Unable to load Google Identity Services script.'));
    };
    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

/**
 * Initializes Google Identity Services with a specific client ID and server-issued nonce.
 * Re-initializes ONLY when clientId or nonce changes, avoiding redundant GIS warnings.
 */
export async function initializeGoogleIdentityClient(params: {
  clientId: string;
  nonce: string;
  onCredential: (idToken: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const cleanClientId = params.clientId.trim();
  const cleanNonce = params.nonce.trim();
  if (!cleanClientId) {
    throw new GisClientError('configuration_missing', 'Google OAuth Client ID is missing.');
  }
  if (!cleanNonce) {
    throw new GisClientError('configuration_missing', 'A server-issued nonce is required to initialize Google Sign-In.');
  }

  await loadGoogleIdentityScript({ timeoutMs: params.timeoutMs });
  const api = getGisIdApi();
  if (!api) {
    throw new GisClientError('script_unavailable', 'Google Identity Services API is unavailable.');
  }

  activeCallback = (response: GisCredentialResponse) => {
    const token = typeof response?.credential === 'string' ? response.credential.trim() : '';
    if (token) {
      params.onCredential(token);
    }
  };

  const initKey = `${cleanClientId}::${cleanNonce}`;
  if (lastInitializedKey !== initKey) {
    api.initialize({
      client_id: cleanClientId,
      nonce: cleanNonce,
      auto_select: false,
      cancel_on_tap_outside: true,
      context: 'signin',
      itp_support: true,
      use_fedcm_for_prompt: true,
      callback: (response) => {
        activeCallback?.(response);
      },
    });
    lastInitializedKey = initKey;
  }
}

export function renderGoogleSignInButton(container: HTMLElement, options?: GisButtonOptions): boolean {
  const api = getGisIdApi();
  if (!api) return false;
  container.textContent = '';
  api.renderButton(container, {
    type: options?.type ?? 'standard',
    theme: options?.theme ?? 'outline',
    size: options?.size ?? 'large',
    text: options?.text ?? 'signin_with',
    shape: options?.shape ?? 'rectangular',
    width: options?.width,
    locale: options?.locale,
  });
  return true;
}

/**
 * Triggers the official GIS credential prompt bound to a single-use backend nonce.
 * Resolves with the in-memory ID token string; never logs or persists it.
 */
export async function promptGoogleIdToken(params: {
  clientId: string;
  nonce: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<string> {
  if (params.signal?.aborted) {
    throw new GisClientError('cancelled', 'Sign-in was cancelled.');
  }

  let resolveToken: ((token: string) => void) | null = null;
  let rejectToken: ((err: Error) => void) | null = null;

  await initializeGoogleIdentityClient({
    clientId: params.clientId,
    nonce: params.nonce,
    timeoutMs: params.timeoutMs,
    onCredential: (idToken) => {
      resolveToken?.(idToken);
    },
  });

  const api = getGisIdApi();
  if (!api) {
    throw new GisClientError('script_unavailable', 'Google Identity Services API is unavailable.');
  }

  const promptTimeoutMs = params.timeoutMs ?? 90_000;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      resolveToken = null;
      rejectToken = null;
    };

    const settleResolve = (token: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(token);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    resolveToken = settleResolve;
    rejectToken = settleReject;

    const onAbort = () => {
      try {
        api.cancel();
      } catch {
        // Ignore cancel failure if prompt already closed
      }
      settleReject(new GisClientError('cancelled', 'Google Sign-In was cancelled.'));
    };

    params.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      try {
        api.cancel();
      } catch {
        // Ignore
      }
      settleReject(new GisClientError('timeout', 'Google Sign-In prompt timed out.'));
    }, promptTimeoutMs);

    try {
      api.prompt((notification) => {
        if (settled) return;
        if (notification?.isNotDisplayed?.()) {
          const reason = notification.getNotDisplayedReason?.() ?? 'not_displayed';
          settleReject(
            new GisClientError(
              'script_unavailable',
              `Google Sign-In prompt could not be displayed (${reason}). Try the Google Sign-In button directly.`
            )
          );
        } else if (notification?.isSkippedMoment?.()) {
          settleReject(new GisClientError('cancelled', 'Google Sign-In prompt was skipped or closed.'));
        } else if (notification?.isDismissedMoment?.()) {
          const reason = notification.getDismissedReason?.() ?? 'dismissed';
          if (reason !== 'credential_returned') {
            settleReject(new GisClientError('cancelled', 'Google Sign-In was dismissed.'));
          }
        }
      });
    } catch {
      rejectToken?.(new GisClientError('script_unavailable', 'Unable to open Google Sign-In prompt.'));
    }
  });
}

export function cancelGooglePrompt(): void {
  try {
    getGisIdApi()?.cancel();
  } catch {
    // Ignore
  }
}

export function disableGoogleAutoSelect(): void {
  try {
    getGisIdApi()?.disableAutoSelect();
  } catch {
    // Ignore
  }
}

export function resetGoogleIdentityClientForTests(): void {
  scriptLoadPromise = null;
  lastInitializedKey = null;
  activeCallback = null;
}
