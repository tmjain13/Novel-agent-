import { StorageService } from '../../db/storage';
import { scrubApiKey } from './providerRegistry';

export const OPENROUTER_OAUTH_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_OAUTH_EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';
export const OPENROUTER_OAUTH_TX_STORAGE_KEY = 'novel_agent_openrouter_pkce_tx';
export const OPENROUTER_OAUTH_TX_TTL_MS = 5 * 60 * 1000;

export interface PendingOpenRouterOAuthTx {
  providerId: 'openrouter';
  codeVerifier: string;
  localTxId: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
}

export interface OpenRouterCallbackResult {
  handled: boolean;
  ok: boolean;
  message: string;
  providerId?: 'openrouter';
  errorCode?:
    | 'cancelled'
    | 'missing-code'
    | 'missing-transaction'
    | 'expired-transaction'
    | 'origin-mismatch'
    | 'state-mismatch'
    | 'duplicate-callback'
    | 'exchange-failed'
    | 'malformed-response';
}

// Guard against duplicate code callbacks within the same page lifecycle (e.g. React StrictMode double-effect)
const MAX_PROCESSED_CALLBACK_KEYS = 50;
const processedCallbackKeys = new Set<string>();
const BASE64URL_RE = /^[A-Za-z0-9\-_]+$/;
const UNSAFE_TOKEN_CHARS_RE = /[\s\u0000-\u001f\u007f]/;

function recordProcessedCallbackKey(key: string): void {
  if (processedCallbackKeys.size >= MAX_PROCESSED_CALLBACK_KEYS) {
    const oldest = processedCallbackKeys.values().next().value;
    if (oldest !== undefined) processedCallbackKeys.delete(oldest);
  }
  processedCallbackKeys.add(key);
}

function isAllowedCallbackOrigin(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  if (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
  ) {
    return true;
  }
  return false;
}

function scrubOAuthSecrets(message: string, secrets: string[]): string {
  let clean = scrubApiKey(message);
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (!trimmed || trimmed.length < 4) continue;
    clean = clean.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      clean = clean.split(encoded).join('[REDACTED]');
    }
  }
  return clean;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateRandomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function deriveS256Challenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toBase64Url(new Uint8Array(digest));
}

function getSafeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function clearPendingOpenRouterTransaction(): void {
  const ss = getSafeSessionStorage();
  if (!ss) return;
  try {
    ss.removeItem(OPENROUTER_OAUTH_TX_STORAGE_KEY);
  } catch {
    // ignore storage restriction errors
  }
}

export function readPendingOpenRouterTransaction(): PendingOpenRouterOAuthTx | null {
  const ss = getSafeSessionStorage();
  if (!ss) return null;
  try {
    const raw = ss.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingOpenRouterOAuthTx>;
    let parsedRedirect: URL | null = null;
    try {
      if (typeof parsed.redirectUri === 'string') {
        parsedRedirect = new URL(parsed.redirectUri);
      }
    } catch {
      parsedRedirect = null;
    }
    const validWindow =
      typeof parsed.createdAt === 'number' &&
      typeof parsed.expiresAt === 'number' &&
      Number.isFinite(parsed.createdAt) &&
      Number.isFinite(parsed.expiresAt) &&
      parsed.expiresAt - parsed.createdAt <= OPENROUTER_OAUTH_TX_TTL_MS;
    if (
      parsed?.providerId !== 'openrouter' ||
      typeof parsed.codeVerifier !== 'string' ||
      parsed.codeVerifier.length < 43 ||
      parsed.codeVerifier.length > 128 ||
      !BASE64URL_RE.test(parsed.codeVerifier) ||
      typeof parsed.localTxId !== 'string' ||
      parsed.localTxId.length < 16 ||
      parsed.localTxId.length > 128 ||
      !BASE64URL_RE.test(parsed.localTxId) ||
      !parsedRedirect ||
      !isAllowedCallbackOrigin(parsedRedirect) ||
      parsedRedirect.searchParams.get('smart_ai_oauth') !== 'openrouter' ||
      !validWindow
    ) {
      clearPendingOpenRouterTransaction();
      return null;
    }
    return parsed as PendingOpenRouterOAuthTx;
  } catch {
    clearPendingOpenRouterTransaction();
    return null;
  }
}

function buildCallbackUrl(baseOriginAndPath: string): string {
  const url = new URL(baseOriginAndPath);
  if (!isAllowedCallbackOrigin(url)) {
    throw new Error('OpenRouter OAuth requires HTTPS (or localhost for local development).');
  }
  url.search = '';
  url.hash = '';
  url.searchParams.set('smart_ai_oauth', 'openrouter');
  return url.toString();
}

export async function createOpenRouterPKCEAuthorizationRequest(
  currentUrl?: string
): Promise<{ authorizeUrl: string; tx: PendingOpenRouterOAuthTx }> {
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Your browser does not support secure WebCrypto PKCE. Please paste an OpenRouter API key instead.');
  }

  const baseHref =
    currentUrl ||
    (typeof window !== 'undefined' ? `${window.location.origin}${window.location.pathname}` : 'https://novaka.pages.dev/');
  const redirectUri = buildCallbackUrl(baseHref);

  const codeVerifier = generateRandomBase64Url(48); // 64 base64url chars (RFC 7636 valid)
  const localTxId = generateRandomBase64Url(24);
  const codeChallenge = await deriveS256Challenge(codeVerifier);
  const now = Date.now();

  const tx: PendingOpenRouterOAuthTx = {
    providerId: 'openrouter',
    codeVerifier,
    localTxId,
    redirectUri,
    createdAt: now,
    expiresAt: now + OPENROUTER_OAUTH_TX_TTL_MS,
  };

  const ss = getSafeSessionStorage();
  if (!ss) {
    throw new Error(
      'Temporary sessionStorage is unavailable in this browser. Please enter your OpenRouter API key directly.'
    );
  }
  // Stores ONLY temporary PKCE handshake metadata (never API keys or refresh tokens)
  ss.setItem(OPENROUTER_OAUTH_TX_STORAGE_KEY, JSON.stringify(tx));

  const authUrl = new URL(OPENROUTER_OAUTH_AUTH_URL);
  authUrl.searchParams.set('callback_url', redirectUri);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return { authorizeUrl: authUrl.toString(), tx };
}

export function stripOAuthParamsFromUrl(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const cleanUrl = new URL(window.location.href);
    const paramsToDrop = ['smart_ai_oauth', 'code', 'state', 'error', 'error_description'];
    let changed = false;
    for (const p of paramsToDrop) {
      if (cleanUrl.searchParams.has(p)) {
        cleanUrl.searchParams.delete(p);
        changed = true;
      }
    }
    if (changed) {
      window.history.replaceState({}, typeof document !== 'undefined' ? document.title : '', cleanUrl.toString());
    }
  } catch {
    // ignore history API failures
  }
}

export async function startOpenRouterPKCERedirect(): Promise<void> {
  const { authorizeUrl } = await createOpenRouterPKCEAuthorizationRequest();
  if (typeof window !== 'undefined') {
    window.location.assign(authorizeUrl);
  }
}

/**
 * Validates and completes an OpenRouter PKCE callback strictly against the local pending transaction.
 * Does NOT assume OpenRouter returns a `state` query parameter. If one is present, it is verified too.
 * SECURITY NOTE: Because OpenRouter's PKCE flow does not guarantee echoing `state`, this flow does NOT
 * claim classic OAuth `state`-parameter CSRF protection. Instead, it relies on PKCE S256 verifier binding
 * plus a single-use, 5-minute `sessionStorage` transaction to prevent code interception and reject
 * callbacks in tabs without an active sign-in request.
 * Clears temporary sessionStorage data immediately before exchanging the code.
 * Stores the returned API key ONLY in session RAM via StorageService.setProviderApiKey.
 */
export async function completeOpenRouterPKCECallback(
  callbackHref?: string,
  fetchImpl: typeof fetch = fetch
): Promise<OpenRouterCallbackResult> {
  const href = callbackHref ?? (typeof window !== 'undefined' ? window.location.href : '');
  if (!href) return { handled: false, ok: false, message: '' };

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { handled: false, ok: false, message: '' };
  }

  const marker = url.searchParams.get('smart_ai_oauth');
  const code = url.searchParams.get('code')?.trim() || '';
  const returnedState = url.searchParams.get('state')?.trim() || '';
  const errorParam = url.searchParams.get('error')?.trim() || '';

  if (marker !== 'openrouter') {
    return { handled: false, ok: false, message: '' };
  }

  // Deduplicate code-bearing callbacks within the same page lifecycle (e.g. React StrictMode double-effect)
  // without permanently blocking repeated legitimate user cancellations.
  const dedupeKey = code ? `${code}:${returnedState}` : '';
  if (dedupeKey && processedCallbackKeys.has(dedupeKey)) {
    stripOAuthParamsFromUrl();
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'duplicate-callback',
      message: 'This OpenRouter authorization callback was already processed.',
    };
  }
  if (dedupeKey) {
    recordProcessedCallbackKey(dedupeKey);
  }

  // Immediately read and remove temporary PKCE data AND scrub query params from the URL
  const pending = readPendingOpenRouterTransaction();
  clearPendingOpenRouterTransaction();
  stripOAuthParamsFromUrl();

  if (errorParam) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'cancelled',
      message: 'OpenRouter authorization was cancelled or denied. You can retry or enter an API key manually.',
    };
  }

  if (!pending) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'missing-transaction',
      message:
        'No active OpenRouter sign-in request was found in this browser tab. Please start "Authorize with OpenRouter" again.',
    };
  }

  if (Date.now() > pending.expiresAt) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'expired-transaction',
      message: 'Your OpenRouter sign-in session expired (5-minute limit). Please start again.',
    };
  }

  let expectedCallback: string;
  try {
    expectedCallback = buildCallbackUrl(`${url.origin}${url.pathname}`);
  } catch {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'origin-mismatch',
      message: 'OpenRouter callback did not match an allowed HTTPS/localhost origin. Please try again.',
    };
  }
  if (pending.redirectUri !== expectedCallback) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'origin-mismatch',
      message: 'OpenRouter callback did not match the page that started the authorization. Please try again.',
    };
  }

  // OpenRouter may omit `state`; if a state value is returned, it must match our local transaction ID.
  if (returnedState && returnedState !== pending.localTxId) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'state-mismatch',
      message: 'Authorization verification failed (unexpected state parameter). Please start again.',
    };
  }

  if (!code || code.length < 4 || code.length > 512 || UNSAFE_TOKEN_CHARS_RE.test(code)) {
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'missing-code',
      message: 'OpenRouter did not return a valid authorization code. Please retry or paste an API key.',
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetchImpl(OPENROUTER_OAUTH_EXCHANGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        code,
        code_challenge_method: 'S256',
        code_verifier: pending.codeVerifier,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      const safeErr = scrubOAuthSecrets(errText.slice(0, 140), [pending.codeVerifier, code]);
      return {
        handled: true,
        ok: false,
        providerId: 'openrouter',
        errorCode: 'exchange-failed',
        message: `OpenRouter could not finish authorization (HTTP ${res.status}): ${safeErr || 'Try again.'}`,
      };
    }

    const json = (await res.json().catch(() => null)) as { key?: unknown } | null;
    const apiKey = typeof json?.key === 'string' ? json.key.trim() : '';
    if (!apiKey || apiKey.length < 8 || UNSAFE_TOKEN_CHARS_RE.test(apiKey)) {
      return {
        handled: true,
        ok: false,
        providerId: 'openrouter',
        errorCode: 'malformed-response',
        message: 'OpenRouter returned an unexpected response without a valid key. Please retry or paste a key manually.',
      };
    }

    // Store strictly in session RAM — NEVER sessionStorage, localStorage, IndexedDB, cookies, URLs, or logs
    StorageService.setProviderApiKey('openrouter', apiKey);
    return {
      handled: true,
      ok: true,
      providerId: 'openrouter',
      message: 'OpenRouter authorization succeeded! Checking available models and verifying your connection...',
    };
  } catch (err) {
    const safeErr = scrubOAuthSecrets(err instanceof Error ? err.message : 'Network error', [
      pending.codeVerifier,
      code,
    ]);
    return {
      handled: true,
      ok: false,
      providerId: 'openrouter',
      errorCode: 'exchange-failed',
      message: `Could not complete OpenRouter key exchange: ${safeErr}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function resetOpenRouterOAuthForTests(): void {
  processedCallbackKeys.clear();
  clearPendingOpenRouterTransaction();
}
