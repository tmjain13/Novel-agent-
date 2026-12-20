import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { AIProviderId } from '../types';
import { StorageService, resetStorageStateForTests } from '../db/storage';
import { AIService } from '../services/aiService';
import {
  CONNECT_GOALS,
  PROVIDER_ADAPTERS,
  PROVIDER_ORDER,
  classifyConnectionError,
  pickRecommendedDefaultModel,
  recommendModelsFromList,
  recommendProvidersForGoal,
} from '../services/ai/providerAdapters';
import {
  OPENROUTER_OAUTH_AUTH_URL,
  OPENROUTER_OAUTH_EXCHANGE_URL,
  OPENROUTER_OAUTH_TX_STORAGE_KEY,
  completeOpenRouterPKCECallback,
  createOpenRouterPKCEAuthorizationRequest,
  deriveS256Challenge,
  readPendingOpenRouterTransaction,
  resetOpenRouterOAuthForTests,
} from '../services/ai/openRouterOAuth';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('Smart AI Connect — Adapters, OpenRouter PKCE, Diagnostics & Safety', () => {
  let mockSessionStorage: Storage;
  let mockLocalStorage: Storage;

  beforeEach(async () => {
    resetStorageStateForTests();
    await StorageService.ensureInitialized();
    mockSessionStorage = createMemoryStorage();
    mockLocalStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          href: 'https://novaka.pages.dev/',
          origin: 'https://novaka.pages.dev',
          pathname: '/',
          search: '',
          assign: vi.fn(),
        },
        history: {
          replaceState: vi.fn(),
        },
        sessionStorage: mockSessionStorage,
        localStorage: mockLocalStorage,
      },
    });
    resetOpenRouterOAuthForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Advertises OAuth ONLY for OpenRouter and preserves all 9 provider adapters honestly', () => {
    expect(PROVIDER_ORDER).toHaveLength(9);
    const oauthProviders = PROVIDER_ORDER.filter((id) => PROVIDER_ADAPTERS[id].oauth.supported);
    expect(oauthProviders).toEqual(['openrouter']);

    const nonOAuth = PROVIDER_ORDER.filter((id) => id !== 'openrouter') as AIProviderId[];
    for (const id of nonOAuth) {
      const adapter = PROVIDER_ADAPTERS[id];
      expect(adapter.oauth.supported).toBe(false);
      expect(adapter.oauth.unavailableReason?.length).toBeGreaterThan(10);
      expect(adapter.docsUrl.startsWith('https://')).toBe(true);
      expect(adapter.costDisclosure.length).toBeGreaterThan(10);
    }

    expect(PROVIDER_ADAPTERS.openrouter.oauth.authUrl).toBe(OPENROUTER_OAUTH_AUTH_URL);
    expect(PROVIDER_ADAPTERS.openrouter.oauth.tokenExchangeUrl).toBe(OPENROUTER_OAUTH_EXCHANGE_URL);
  });

  it('2. Creates valid OpenRouter S256 PKCE request and stores only ephemeral metadata in sessionStorage', async () => {
    const { authorizeUrl, tx } = await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const parsed = new URL(authorizeUrl);
    expect(parsed.origin + parsed.pathname).toBe(OPENROUTER_OAUTH_AUTH_URL);
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('callback_url')).toBe('https://novaka.pages.dev/?smart_ai_oauth=openrouter');

    const expectedChallenge = await deriveS256Challenge(tx.codeVerifier);
    expect(parsed.searchParams.get('code_challenge')).toBe(expectedChallenge);
    expect(tx.codeVerifier.length).toBeGreaterThanOrEqual(43);

    const stored = readPendingOpenRouterTransaction();
    expect(stored).not.toBeNull();
    expect(stored?.providerId).toBe('openrouter');
    expect(Object.keys(stored!).sort()).toEqual([
      'codeVerifier',
      'createdAt',
      'expiresAt',
      'localTxId',
      'providerId',
      'redirectUri',
    ]);
    expect(mockLocalStorage.length).toBe(0);
  });

  it('3. Completes OpenRouter PKCE WITHOUT requiring a returned state param and keeps returned key strictly in RAM', async () => {
    const secretKey = 'sk-or-v1-mock-returned-key-must-stay-ram-only-123456';
    const { tx } = await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      expect(body.code).toBe('or_auth_code_987654');
      expect(body.code_challenge_method).toBe('S256');
      expect(body.code_verifier).toBe(tx.codeVerifier);
      return new Response(JSON.stringify({ key: secretKey, user_id: 'or-user-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    window.location.href = 'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=or_auth_code_987654';
    const result = await completeOpenRouterPKCECallback(
      window.location.href,
      fetchMock as unknown as typeof fetch
    );

    expect(result.handled).toBe(true);
    expect(result.ok).toBe(true);
    expect(StorageService.getProviderApiKey('openrouter')).toBe(secretKey);

    // Temporary PKCE data wiped immediately and secret key never enters any browser storage or exports
    expect(mockSessionStorage.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY)).toBeNull();
    expect(mockSessionStorage.length).toBe(0);
    expect(mockLocalStorage.length).toBe(0);
    const exportJson = await StorageService.exportAllDataAsync();
    expect(exportJson).not.toContain(secretKey);
    expect(window.history.replaceState).toHaveBeenCalledWith(
      {},
      '',
      'https://novaka.pages.dev/'
    );

    // Duplicate callback replay is rejected safely without hitting fetch again
    const dup = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=or_auth_code_987654',
      fetchMock as unknown as typeof fetch
    );
    expect(dup.handled).toBe(true);
    expect(dup.ok).toBe(false);
    expect(dup.errorCode).toBe('duplicate-callback');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('4. Rejects missing tx, expired tx, origin mismatch, state mismatch, cancellation, malformed JSON, and HTTP errors', async () => {
    // Missing transaction
    const missing = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=code_missing_tx'
    );
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('missing-transaction');

    // Expired transaction
    const { tx: expTx } = await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    mockSessionStorage.setItem(
      OPENROUTER_OAUTH_TX_STORAGE_KEY,
      JSON.stringify({ ...expTx, expiresAt: Date.now() - 1000 })
    );
    const expired = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=code_expired'
    );
    expect(expired.ok).toBe(false);
    expect(expired.errorCode).toBe('expired-transaction');
    expect(mockSessionStorage.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY)).toBeNull();

    // Origin mismatch
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const originErr = await completeOpenRouterPKCECallback(
      'https://other.example.com/?smart_ai_oauth=openrouter&code=code_wrong_origin'
    );
    expect(originErr.ok).toBe(false);
    expect(originErr.errorCode).toBe('origin-mismatch');

    // Unexpected returned state mismatch
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const stateErr = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=code_bad_state&state=wrong-state-value'
    );
    expect(stateErr.ok).toBe(false);
    expect(stateErr.errorCode).toBe('state-mismatch');

    // Cancelled callback
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const cancelErr = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&error=access_denied'
    );
    expect(cancelErr.ok).toBe(false);
    expect(cancelErr.errorCode).toBe('cancelled');

    // Malformed JSON response
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const malformed = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=code_malformed',
      (async () => new Response(JSON.stringify({ wrongField: true }), { status: 200 })) as unknown as typeof fetch
    );
    expect(malformed.ok).toBe(false);
    expect(malformed.errorCode).toBe('malformed-response');
    expect(StorageService.getProviderApiKey('openrouter')).toBe('');

    // Failed HTTP exchange
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const httpErr = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=code_http_fail',
      (async () => new Response('HTTP 400 invalid sk-or-secret-value-99999', { status: 400 })) as unknown as typeof fetch
    );
    expect(httpErr.ok).toBe(false);
    expect(httpErr.errorCode).toBe('exchange-failed');
    expect(httpErr.message).not.toContain('sk-or-secret-value-99999');
  });

  it('5. Classifies connection errors cleanly and scrubs sensitive credentials from diagnostics', () => {
    const key = 'sk-proj-SensitiveKeyValueNeverLeak12345';
    expect(classifyConnectionError(new Error(`HTTP 401 invalid key ${key}`), 'openai', key).category).toBe(
      'invalid-key'
    );
    expect(classifyConnectionError(new Error(`HTTP 401 invalid key ${key}`), 'openai', key).sanitizedDetail).not.toContain(key);
    expect(classifyConnectionError(new Error('HTTP 429 quota exceeded'), 'gemini').category).toBe('quota-limit');
    expect(classifyConnectionError(new Error('HTTP 404 model not found'), 'groq').category).toBe('model-unavailable');
    expect(classifyConnectionError(new Error('Failed to fetch CORS'), 'deepseek').category).toBe('cors-blocked');
    expect(classifyConnectionError(new Error('HTTP 503 overloaded'), 'anthropic').category).toBe('provider-unavailable');
    expect(classifyConnectionError(new Error('timed out'), 'mistral', undefined, true).category).toBe('timeout');
    expect(classifyConnectionError(new DOMException('Aborted', 'AbortError'), 'openai').category).toBe('cancelled');
  });

  it('6. Recommends providers by goal and classifies discovered models without fake free labels', () => {
    for (const goal of CONNECT_GOALS) {
      const matches = recommendProvidersForGoal(goal.id);
      expect(matches.length).toBeGreaterThan(0);
    }

    const discovered = [
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', contextWindow: 200_000 },
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000 },
      { id: 'deepseek/deepseek-r1', label: 'DeepSeek R1', contextWindow: 64_000 },
    ];
    const groups = recommendModelsFromList('openrouter', discovered);
    expect(groups.longContext.some((m) => m.id === 'anthropic/claude-sonnet-4')).toBe(true);
    expect(groups.fast.some((m) => m.id === 'google/gemini-2.5-flash')).toBe(true);
    expect(groups.reasoning.some((m) => m.id === 'deepseek/deepseek-r1')).toBe(true);
    for (const m of groups.allTagged) {
      expect(m.note.toLowerCase()).not.toContain('free tier');
      expect(m.note.toLowerCase()).toContain('pricing');
    }

    expect(pickRecommendedDefaultModel('openrouter', discovered)).toBe('google/gemini-2.5-flash');
    expect(pickRecommendedDefaultModel('openai-compatible', [])).toBe('');
  });

  it('7. Keeps Manual Mode working with zero API keys and verifies UI security invariants', () => {
    expect(StorageService.getConnectedProviders()).toHaveLength(0);
    const manualPrompt = AIService.buildManualPrompt({
      mode: 'writer',
      prompt: 'Draft opening scene',
      novel: {
        id: 'n1',
        title: 'Test Novel',
        genre: 'Mystery',
        language: 'English',
        synopsis: '',
        targetWordCount: 50000,
        targetChapters: 10,
        tone: 'Tense',
        writingStyle: 'Crisp',
        status: 'Planning',
        createdAt: 1,
        updatedAt: 1,
      },
    });
    expect(manualPrompt).toContain('Draft opening scene');

    const uiFiles = [
      'src/components/AIConnectionsModal.tsx',
      'src/components/smart-connect/SmartConnectWizard.tsx',
      'src/components/smart-connect/HelpMeChoosePanel.tsx',
      'src/components/smart-connect/ConnectionHealthCard.tsx',
    ];
    for (const f of uiFiles) {
      const src = fs.readFileSync(path.resolve(f), 'utf-8');
      expect(src).not.toMatch(/\b(window\.open|window\.alert|window\.confirm)\s*\(/);
      expect(src).not.toContain('rel="noreferrer"');
      expect(src).not.toMatch(/localStorage\.setItem|sessionStorage\.setItem/);
    }
  });

  it('8. Enforces HTTPS/loopback redirect URIs, rejects tampered sessionStorage tx, and blocks cross-reload replay', async () => {
    await expect(
      createOpenRouterPKCEAuthorizationRequest('http://insecure.example.com/')
    ).rejects.toThrow(/HTTPS/i);

    const localReq = await createOpenRouterPKCEAuthorizationRequest('http://localhost:3000/');
    expect(localReq.tx.redirectUri).toBe('http://localhost:3000/?smart_ai_oauth=openrouter');

    // Tampered TTL exceeding 5 minutes must be rejected and wiped
    mockSessionStorage.setItem(
      OPENROUTER_OAUTH_TX_STORAGE_KEY,
      JSON.stringify({ ...localReq.tx, expiresAt: localReq.tx.createdAt + 60 * 60 * 1000 })
    );
    expect(readPendingOpenRouterTransaction()).toBeNull();
    expect(mockSessionStorage.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY)).toBeNull();

    // Tampered non-base64url verifier must be rejected and wiped
    mockSessionStorage.setItem(
      OPENROUTER_OAUTH_TX_STORAGE_KEY,
      JSON.stringify({ ...localReq.tx, codeVerifier: 'bad verifier with spaces!'.repeat(3) })
    );
    expect(readPendingOpenRouterTransaction()).toBeNull();
    expect(mockSessionStorage.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY)).toBeNull();

    // Tampered non-HTTPS redirectUri must be rejected and wiped
    mockSessionStorage.setItem(
      OPENROUTER_OAUTH_TX_STORAGE_KEY,
      JSON.stringify({ ...localReq.tx, redirectUri: 'http://evil.example/?smart_ai_oauth=openrouter' })
    );
    expect(readPendingOpenRouterTransaction()).toBeNull();
    expect(mockSessionStorage.getItem(OPENROUTER_OAUTH_TX_STORAGE_KEY)).toBeNull();

    // Cross-reload replay protection: once consumed, even a different code not in the in-memory Set fails closed
    const { tx } = await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const okFetch = vi.fn(async () =>
      new Response(JSON.stringify({ key: 'sk-or-v1-replay-check-key-123456' }), { status: 200 })
    );
    const first = await completeOpenRouterPKCECallback(
      `https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=first_code_111&state=${tx.localTxId}`,
      okFetch as unknown as typeof fetch
    );
    expect(first.ok).toBe(true);
    expect(mockSessionStorage.length).toBe(0);

    const replayDifferentCode = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=replayed_different_code_222',
      okFetch as unknown as typeof fetch
    );
    expect(replayDifferentCode.ok).toBe(false);
    expect(replayDifferentCode.errorCode).toBe('missing-transaction');
    expect(okFetch).toHaveBeenCalledTimes(1);
  });

  it('9. Hardens exchange fetch, redacts verifier/code from errors, rejects unsafe chars, and handles repeated cancel', async () => {
    const { tx } = await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const authCode = 'or_code_redact_check_777';
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.cache).toBe('no-store');
      expect(init?.referrerPolicy).toBe('no-referrer');
      expect(init?.redirect).toBe('error');
      return new Response(`Rejected verifier=${tx.codeVerifier} code=${authCode}`, { status: 400 });
    });

    const errRes = await completeOpenRouterPKCECallback(
      `https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=${authCode}`,
      fetchSpy as unknown as typeof fetch
    );
    expect(errRes.ok).toBe(false);
    expect(errRes.errorCode).toBe('exchange-failed');
    expect(errRes.message).not.toContain(tx.codeVerifier);
    expect(errRes.message).not.toContain(authCode);

    // Reject authorization code containing control/whitespace characters
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const badCodeRes = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=bad%0Acode',
      fetchSpy as unknown as typeof fetch
    );
    expect(badCodeRes.ok).toBe(false);
    expect(badCodeRes.errorCode).toBe('missing-code');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Reject returned API key containing whitespace / control characters
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const badKeyRes = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&code=valid_code_bad_key',
      (async () => new Response(JSON.stringify({ key: 'sk-or-bad\nkey-value' }), { status: 200 })) as unknown as typeof fetch
    );
    expect(badKeyRes.ok).toBe(false);
    expect(badKeyRes.errorCode).toBe('malformed-response');
    expect(StorageService.getProviderApiKey('openrouter')).toBe('');

    // Repeated legitimate cancellations both report 'cancelled' cleanly without hitting fetch
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const cancel1 = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&error=access_denied',
      fetchSpy as unknown as typeof fetch
    );
    await createOpenRouterPKCEAuthorizationRequest('https://novaka.pages.dev/');
    const cancel2 = await completeOpenRouterPKCECallback(
      'https://novaka.pages.dev/?smart_ai_oauth=openrouter&error=access_denied',
      fetchSpy as unknown as typeof fetch
    );
    expect(cancel1.errorCode).toBe('cancelled');
    expect(cancel2.errorCode).toBe('cancelled');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
