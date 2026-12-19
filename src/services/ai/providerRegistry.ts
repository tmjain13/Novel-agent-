import { AIProviderId, ProviderConfig, ProviderConnectionStatus, AIUsageRecord } from '../../types';
import { UsageTracker } from './usageTracker';
import { StorageService } from '../../db/storage';

export interface ProviderMetadata {
  id: AIProviderId;
  name: string;
  shortName: string;
  consoleUrl: string;
  docsUrl: string;
  keyGuide: string;
  beginnerSteps: string[];
  defaultBaseUrl: string;
  defaultModel: string;
  authFormat: string;
  requestFormat: string;
  supportsModelDiscovery: boolean;
  supportsManualModelId: boolean;
  supportsStreaming: boolean;
  supportsCancellation: 'native-fetch-abort' | 'stream-iterator-break';
  supportsContextWindowMeta: boolean;
  browserCorsMode: 'supported' | 'conditional' | 'gateway-recommended';
  browserAccessPolicy: string;
  browserSecurityNote: string;
  gatewayRecommendation: string;
  requiresKey: boolean;
}

export interface DiscoveredModel {
  id: string;
  label: string;
  contextWindow?: number;
}

export interface GenerateOptions {
  providerId: AIProviderId;
  apiKey: string;
  baseUrl?: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  signal?: AbortSignal;
  onToken?: (partialText: string) => void;
  usageContext?: {
    projectId?: string;
    projectTitle?: string;
    task?: AIUsageRecord['task'];
  };
}

export interface GenerateResult {
  text: string;
  model: string;
  providerId: AIProviderId;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export const PROVIDER_CATALOG: Record<AIProviderId, ProviderMetadata> = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    consoleUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    keyGuide: 'Create an API key in Google AI Studio and paste it here for this session.',
    beginnerSteps: [
      'Open Google AI Studio and sign in with your Google account.',
      'Click Create API Key and copy the key starting with AIza...',
      'Paste it below, click Refresh Models if desired, and run Test Connection.',
    ],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    authFormat: 'Google GenAI SDK key / x-goog-api-key header for REST models list',
    requestFormat: 'Google Gemini Server API',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'stream-iterator-break',
    supportsContextWindowMeta: true,
    browserCorsMode: 'supported',
    browserAccessPolicy: 'Direct browser requests supported by Google Gemini REST/SDK endpoints.',
    browserSecurityNote:
      'Browser BYOK Mode: Your key stays in session RAM only and is sent directly from your browser to Google Gemini. Use a key with spend/API restrictions and avoid untrusted shared devices.',
    gatewayRecommendation: 'Optional for team/production use; direct browser BYOK works for personal use.',
    requiresKey: true,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    shortName: 'OpenAI',
    consoleUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
    keyGuide: 'Generate a personal API key in OpenAI Platform Settings → API Keys.',
    beginnerSteps: [
      'Sign in at platform.openai.com and open API Keys.',
      'Create a new secret key with a monthly budget limit.',
      'Paste it below or route through your own private HTTPS proxy if browser CORS is blocked.',
    ],
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    authFormat: 'Authorization: Bearer <key>',
    requestFormat: 'OpenAI Chat Completions (/v1/chat/completions)',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: false,
    browserCorsMode: 'conditional',
    browserAccessPolicy: 'OpenAI warns against exposing secret keys in public client apps; direct browser CORS may vary by policy/account.',
    browserSecurityNote:
      'Experimental Browser BYOK: OpenAI discourages exposing secret keys in client browsers. Your key is kept in session memory only and never saved to disk.',
    gatewayRecommendation: 'Recommended: use a spend-capped personal key or your own private OpenAI-compatible gateway.',
    requiresKey: true,
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    shortName: 'Claude',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    docsUrl: 'https://docs.anthropic.com/en/api/messages',
    keyGuide: 'Create an API key in Anthropic Console. Browser requests send the official opt-in CORS header.',
    beginnerSteps: [
      'Open Anthropic Console and navigate to API Keys.',
      'Generate a personal key and set usage limits.',
      'Paste it below and test the connection.',
    ],
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    authFormat: 'x-api-key + anthropic-version + anthropic-dangerous-direct-browser-access',
    requestFormat: 'Anthropic Messages API (/v1/messages)',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: false,
    browserCorsMode: 'conditional',
    browserAccessPolicy: 'Requires explicit `anthropic-dangerous-direct-browser-access: true` header for CORS.',
    browserSecurityNote:
      'Direct Browser Opt-In: Uses Anthropic’s explicit `anthropic-dangerous-direct-browser-access` header for personal BYOK sessions. Keys clear on refresh.',
    gatewayRecommendation: 'For shared environments, route via Custom OpenAI-Compatible with your own gateway.',
    requiresKey: true,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    consoleUrl: 'https://openrouter.ai/keys',
    docsUrl: 'https://openrouter.ai/docs/quickstart',
    keyGuide: 'Create an OpenRouter API key to access multiple models through one compatible key.',
    beginnerSteps: [
      'Sign in at openrouter.ai and open Keys.',
      'Create a key with a clear credit limit.',
      'Paste it below and click Refresh Models to browse supported models.',
    ],
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    authFormat: 'Authorization: Bearer <key> + HTTP-Referer',
    requestFormat: 'OpenAI-Compatible Chat Completions',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: true,
    browserCorsMode: 'supported',
    browserAccessPolicy: 'Supports browser CORS directly for client-side BYOK apps.',
    browserSecurityNote:
      'OpenRouter supports browser CORS for BYOK apps. Set a credit limit on your OpenRouter key; keys are stored in session memory only.',
    gatewayRecommendation: 'Direct browser access supported.',
    requiresKey: true,
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    shortName: 'Groq',
    consoleUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs/quickstart',
    keyGuide: 'Create an API key in GroqCloud Console for fast inference on open-weights models.',
    beginnerSteps: [
      'Open console.groq.com and select API Keys.',
      'Create a new API key and copy it.',
      'Paste below and run Test Connection.',
    ],
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    authFormat: 'Authorization: Bearer <key>',
    requestFormat: 'OpenAI-Compatible Chat Completions',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: true,
    browserCorsMode: 'supported',
    browserAccessPolicy: 'Supports browser CORS on api.groq.com/openai/v1.',
    browserSecurityNote:
      'Groq supports browser CORS for personal BYOK sessions. Keys are held in RAM only and cleared on refresh.',
    gatewayRecommendation: 'Direct browser access supported.',
    requiresKey: true,
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral AI',
    shortName: 'Mistral',
    consoleUrl: 'https://console.mistral.ai/api-keys/',
    docsUrl: 'https://docs.mistral.ai/api/',
    keyGuide: 'Generate a Mistral API key in La Plateforme Console.',
    beginnerSteps: [
      'Open console.mistral.ai and go to API Keys.',
      'Generate a key and copy it.',
      'Paste below and click Refresh Models.',
    ],
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    authFormat: 'Authorization: Bearer <key>',
    requestFormat: 'OpenAI-Compatible Chat Completions',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: true,
    browserCorsMode: 'supported',
    browserAccessPolicy: 'Supports browser CORS for BYOK web clients.',
    browserSecurityNote:
      'Mistral supports browser CORS for personal BYOK sessions. Keys remain in session memory only.',
    gatewayRecommendation: 'Direct browser access supported.',
    requiresKey: true,
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    shortName: 'DeepSeek',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
    keyGuide: 'Create a DeepSeek API key in DeepSeek Platform.',
    beginnerSteps: [
      'Open platform.deepseek.com and create an API key.',
      'Paste the key below and test connection.',
      'If your browser blocks CORS, point Base URL to your personal compatible proxy.',
    ],
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    authFormat: 'Authorization: Bearer <key>',
    requestFormat: 'OpenAI-Compatible Chat Completions',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: false,
    browserCorsMode: 'conditional',
    browserAccessPolicy: 'Uses OpenAI-compatible API; direct browser CORS may be restricted depending on browser/network policy.',
    browserSecurityNote:
      'Uses OpenAI-compatible DeepSeek endpoint. Depending on network/CORS policies, a user-managed compatible gateway may be required if direct browser calls are blocked.',
    gatewayRecommendation: 'Use your own personal HTTPS CORS proxy if direct browser fetch fails.',
    requiresKey: true,
  },
  'openai-compatible': {
    id: 'openai-compatible',
    name: 'Custom OpenAI-Compatible',
    shortName: 'Custom Endpoint',
    consoleUrl: '',
    docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
    keyGuide: 'Enter the Base URL (e.g. https://your-gateway.example/v1) and optional API key for any OpenAI-compatible server or personal proxy.',
    beginnerSteps: [
      'Paste your personal gateway or compatible provider Base URL (ending in /v1).',
      'Enter an API key if required by your endpoint, plus a model ID.',
      'Ensure your server returns Access-Control-Allow-Origin headers for this app origin.',
    ],
    defaultBaseUrl: '',
    defaultModel: '',
    authFormat: 'Optional Authorization: Bearer <key>',
    requestFormat: 'OpenAI-Compatible Chat Completions (/models + /chat/completions)',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: true,
    browserCorsMode: 'gateway-recommended',
    browserAccessPolicy: 'Connects to user-provided endpoint; endpoint must allow browser CORS.',
    browserSecurityNote:
      'Connects directly to your own compatible endpoint or personal secure gateway. Never expose private gateway tokens on untrusted devices.',
    gatewayRecommendation: 'Designed for user-managed gateways (e.g. Cloudflare Worker, LiteLLM, vLLM, LM Studio).',
    requiresKey: false,
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (Local)',
    shortName: 'Ollama',
    consoleUrl: 'https://ollama.com',
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/openai.md',
    keyGuide: 'Run Ollama locally with OLLAMA_ORIGINS=* enabled to allow browser access at http://localhost:11434/v1.',
    beginnerSteps: [
      'Install Ollama on your computer and pull a model (e.g. `ollama pull llama3.2`).',
      'Start Ollama with `OLLAMA_ORIGINS=*` so the browser can connect to localhost.',
      'Click Refresh Models and test connection—no API key needed.',
    ],
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    authFormat: 'None (Localhost)',
    requestFormat: 'OpenAI-Compatible Chat Completions (/v1)',
    supportsModelDiscovery: true,
    supportsManualModelId: true,
    supportsStreaming: true,
    supportsCancellation: 'native-fetch-abort',
    supportsContextWindowMeta: false,
    browserCorsMode: 'conditional',
    browserAccessPolicy: 'Requires OLLAMA_ORIGINS configuration; HTTPS origins may block http://localhost on some mobile browsers.',
    browserSecurityNote:
      'Local-only endpoint. Prompts stay on your local machine when connected to localhost Ollama. HTTPS pages may block http://localhost on some mobile browsers.',
    gatewayRecommendation: 'Use an HTTPS local tunnel/reverse proxy if accessing from an HTTPS mobile browser.',
    requiresKey: false,
  },
};

export function getProviderConnectionStatus(
  providerId: AIProviderId,
  config: ProviderConfig | undefined,
  hasSessionKey: boolean
): ProviderConnectionStatus {
  const meta = PROVIDER_CATALOG[providerId];
  const hasBaseUrl = Boolean(config?.baseUrl?.trim() || meta.defaultBaseUrl);
  const hasModel = Boolean(config?.defaultModel?.trim());
  const hasAuth = !meta.requiresKey || hasSessionKey;

  if (!hasBaseUrl) {
    return 'Requires Compatible Endpoint';
  }
  if (config?.connectionStatus === 'connected' && hasAuth && hasModel) {
    return 'Verified Working';
  }
  if (hasAuth && hasModel) {
    return 'Configured, Not Tested';
  }
  if (meta.browserCorsMode === 'conditional' || meta.browserCorsMode === 'gateway-recommended') {
    return 'Requires Compatible Endpoint';
  }
  return 'Configured, Not Tested';
}

export function scrubApiKey(message: string, apiKey?: string): string {
  let clean = message || 'Unknown error occurred.';
  const trimmed = apiKey?.trim();
  if (trimmed && trimmed.length >= 6) {
    clean = clean.split(trimmed).join('[REDACTED_KEY]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      clean = clean.split(encoded).join('[REDACTED_KEY]');
    }
  }
  // Redact common key/token formats and query/header leaks so no secret enters UI, diagnostics, or usage logs
  clean = clean.replace(/([?&]key=)[^&\s"'`]+/gi, '$1[REDACTED_KEY]');
  clean = clean.replace(/(x-goog-api-key['":\s=]+)[^\s"',;]+/gi, '$1[REDACTED_KEY]');
  clean = clean.replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]');
  clean = clean.replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_ANTHROPIC_KEY]');
  clean = clean.replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_API_KEY]');
  clean = clean.replace(/gsk_[0-9A-Za-z\-_]{16,}/g, '[REDACTED_GROQ_KEY]');
  clean = clean.replace(/Bearer\s+[0-9A-Za-z\-_.]{12,}/gi, 'Bearer [REDACTED_TOKEN]');
  return clean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

async function raceWithAbort<T>(
  promiseOrValue: Promise<T> | T,
  signal?: AbortSignal,
  onAbort?: () => void
): Promise<T> {
  throwIfAborted(signal);
  const resolvedPromise = Promise.resolve(promiseOrValue);
  if (!signal) {
    return await resolvedPromise;
  }
  let abortHandler: (() => void) | null = null;
  // Prevent unhandled rejections if the underlying request settles after abort wins the race
  resolvedPromise.catch(() => {});
  try {
    const abortPromise = new Promise<never>((_, reject) => {
      abortHandler = () => {
        try {
          onAbort?.();
        } catch {
          // ignore stream/reader cleanup errors
        }
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    });
    return await Promise.race([resolvedPromise, abortPromise]);
  } finally {
    if (abortHandler) {
      signal.removeEventListener('abort', abortHandler);
    }
  }
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
const DEFAULT_GENERATION_TIMEOUT_MS = 90_000;

function createRequestControl(userSignal?: AbortSignal, timeoutMs: number = DEFAULT_GENERATION_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const armTimeout = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  armTimeout(timeoutMs);

  const onUserAbort = () => {
    if (timer) clearTimeout(timer);
    controller.abort();
  };

  if (userSignal) {
    if (userSignal.aborted) {
      if (timer) clearTimeout(timer);
      controller.abort();
    } else {
      userSignal.addEventListener('abort', onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut && !userSignal?.aborted,
    bumpTimeout: (ms: number = timeoutMs) => {
      if (!controller.signal.aborted) armTimeout(ms);
    },
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (userSignal) {
        userSignal.removeEventListener('abort', onUserAbort);
      }
    },
  };
}

export function normalizeProviderError(
  err: unknown,
  providerId: AIProviderId,
  apiKey?: string,
  timedOut = false
): string {
  const raw = err instanceof Error ? err.message : String(err);
  const scrubbed = scrubApiKey(raw, apiKey);
  const meta = PROVIDER_CATALOG[providerId];

  if (timedOut || /REQUEST_TIMEOUT|timed out/i.test(scrubbed)) {
    return `Request timed out waiting for ${meta.name}. Check your network connection or try a shorter prompt.`;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return 'Request cancelled by user.';
  }
  if (/abort/i.test(scrubbed)) {
    return 'Request cancelled by user.';
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false && providerId !== 'ollama') {
    return 'Internet connection is unavailable. You can continue writing offline or use Manual Mode.';
  }
  if (/Failed to fetch|NetworkError|Load failed|CORS|ECONNREFUSED/i.test(scrubbed)) {
    return `Network or browser CORS error reaching ${meta.name} (${meta.browserCorsMode}). Check your internet connection, endpoint URL, or browser CORS settings.`;
  }
  if (/401|403|invalid.*key|unauthorized|authentication|api.?key.*not.*valid/i.test(scrubbed)) {
    return `Invalid or unauthorized API key for ${meta.name}. Verify your key and account permissions in AI Connections.`;
  }
  if (/404|model.*not.*found|does not exist|not supported for generateContent|decommissioned/i.test(scrubbed)) {
    return `The selected model is unavailable or unsupported on ${meta.name}. Click "Refresh Models" or enter a valid model ID.`;
  }
  if (/429|quota|rate limit|resource_exhausted|too many requests/i.test(scrubbed)) {
    return `Rate limit or quota reached on your ${meta.name} account. Wait briefly or switch models/providers.`;
  }
  if (/500|502|503|504|service unavailable|overloaded|bad gateway|gateway timeout/i.test(scrubbed)) {
    return `${meta.name} is temporarily unavailable or overloaded. Try again shortly or switch to another provider.`;
  }
  return scrubbed.replace(/\s+at\s+.*$/gm, '').trim();
}

function cleanBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

async function discoverOpenAICompatibleModels(
  baseUrl: string,
  apiKey: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal
): Promise<DiscoveredModel[]> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  const res = await fetch(`${cleanBaseUrl(baseUrl)}/models`, { headers, signal });
  if (!res.ok) {
    const txt = await res.text().catch(() => res.statusText);
    throw new Error(`HTTP ${res.status}: ${txt}`);
  }
  const json = await res.json();
  const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
  return list
    .map((m: { id?: string; name?: string; context_length?: number }) => ({
      id: m.id || m.name || '',
      label: m.name || m.id || '',
      contextWindow: m.context_length,
    }))
    .filter((m: DiscoveredModel) => Boolean(m.id))
    .slice(0, 120);
}

export async function listProviderModels(
  providerId: AIProviderId,
  apiKey: string,
  baseUrl?: string
): Promise<DiscoveredModel[]> {
  const control = createRequestControl(undefined, DEFAULT_DISCOVERY_TIMEOUT_MS);
  try {
    if (providerId === 'gemini') {
      if (!apiKey.trim()) throw new Error('Enter a Gemini API key to fetch available models.');
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
        signal: control.signal,
        headers: {
          'x-goog-api-key': apiKey.trim(),
        },
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => res.statusText);
        throw new Error(`HTTP ${res.status}: ${txt}`);
      }
      const json = await res.json();
      const models = Array.isArray(json.models) ? json.models : [];
      return models
        .filter(
          (m: { supportedGenerationMethods?: string[]; name?: string }) =>
            !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')
        )
        .map((m: { name: string; displayName?: string; inputTokenLimit?: number }) => ({
          id: m.name.replace(/^models\//, ''),
          label: m.displayName || m.name.replace(/^models\//, ''),
          contextWindow: m.inputTokenLimit,
        }));
    }

    if (providerId === 'anthropic') {
      const targetUrl = cleanBaseUrl(baseUrl || PROVIDER_CATALOG.anthropic.defaultBaseUrl);
      const res = await fetch(`${targetUrl}/models`, {
        signal: control.signal,
        headers: {
          'x-api-key': apiKey.trim(),
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => res.statusText);
        throw new Error(`HTTP ${res.status}: ${txt}`);
      }
      const json = await res.json();
      const data = Array.isArray(json.data) ? json.data : [];
      return data.map((m: { id: string; display_name?: string }) => ({
        id: m.id,
        label: m.display_name || m.id,
      }));
    }

    const targetBase = baseUrl?.trim() || PROVIDER_CATALOG[providerId].defaultBaseUrl;
    if (!targetBase) {
      throw new Error('Base URL is required to discover models.');
    }
    const extra: Record<string, string> =
      providerId === 'openrouter'
        ? { 'HTTP-Referer': typeof window !== 'undefined' ? window.location.origin : 'https://localhost', 'X-Title': 'AI Novel Studio' }
        : {};
    return await discoverOpenAICompatibleModels(targetBase, apiKey, extra, control.signal);
  } catch (err) {
    throw new Error(normalizeProviderError(err, providerId, apiKey, control.didTimeout()));
  } finally {
    control.cleanup();
  }
}

function extractHttpErrorMessage(status: number, rawBody: string, fallbackStatusText: string): string {
  try {
    const parsed = JSON.parse(rawBody);
    const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) {
      return `HTTP ${status}: ${msg.trim()}`;
    }
  } catch {
    // non-JSON body
  }
  return `HTTP ${status}: ${rawBody || fallbackStatusText}`;
}

export async function testProviderConnection(
  providerId: AIProviderId,
  apiKey: string,
  model: string,
  baseUrl?: string
): Promise<{ success: boolean; message: string }> {
  const meta = PROVIDER_CATALOG[providerId];
  if (meta.requiresKey && !apiKey.trim()) {
    return { success: false, message: `Please enter your ${meta.name} API key first.` };
  }
  if (!model.trim()) {
    return { success: false, message: 'Please select or enter a model ID.' };
  }
  try {
    const result = await generateWithProvider({
      providerId,
      apiKey,
      baseUrl,
      model: model.trim(),
      systemPrompt: 'Connection verification.',
      userPrompt: 'Reply with OK.',
      temperature: 0.1,
      usageContext: { task: 'test' },
    });
    if (result.text.trim()) {
      return { success: true, message: `Connected to ${meta.name} (${model}).` };
    }
    return { success: false, message: `${meta.name} responded with empty output.` };
  } catch (err) {
    return { success: false, message: normalizeProviderError(err, providerId, apiKey) };
  }
}

export async function generateWithProvider(options: GenerateOptions): Promise<GenerateResult> {
  const {
    providerId,
    apiKey,
    baseUrl,
    model,
    systemPrompt,
    userPrompt,
    temperature = 0.7,
    signal,
    onToken,
    usageContext,
  } = options;
  const meta = PROVIDER_CATALOG[providerId];
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const elapsedMs = () =>
    Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt));

  const globalAIState = StorageService.getGlobalAIState();
  const cfg = globalAIState.providers[providerId];
  const hasKey = Boolean(StorageService.getProviderApiKey(providerId));
  const tierStatus = getProviderConnectionStatus(providerId, cfg, hasKey);
  const task = usageContext?.task;
  const isTestOrDiagnostic = (task as string) === 'test' || (task as string) === 'diagnostic';

  if (!isTestOrDiagnostic && tierStatus !== 'Verified Working') {
    const errorMsg = `Provider ${meta.name} is not verified. Please run "Test Connection" in AI Connections and ensure it returns Verified Working before generating AI content.`;
    await UsageTracker.record({
      providerId,
      model: model.trim() || meta.defaultModel,
      projectId: usageContext?.projectId,
      projectTitle: usageContext?.projectTitle,
      task: usageContext?.task || 'writer',
      success: false,
      errorMessage: errorMsg,
      latencyMs: elapsedMs(),
    });
    throw new Error(errorMsg);
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false && providerId !== 'ollama') {
    const offlineMsg =
      'Internet connection is unavailable. AI generation requires an online connection, or you can use Manual Mode.';
    await UsageTracker.record({
      providerId,
      model: model.trim() || meta.defaultModel,
      projectId: usageContext?.projectId,
      projectTitle: usageContext?.projectTitle,
      task: usageContext?.task || 'writer',
      success: false,
      errorMessage: offlineMsg,
      latencyMs: elapsedMs(),
    });
    throw new Error(offlineMsg);
  }
  if (meta.requiresKey && !apiKey.trim()) {
    throw new Error(`No API key configured for ${meta.name}. Add your key in AI Connections or use Manual Mode.`);
  }
  if (!model.trim()) {
    throw new Error(`No model selected for ${meta.name}.`);
  }

  const recordResult = async (result: GenerateResult): Promise<GenerateResult> => {
    await UsageTracker.record({
      providerId,
      model: result.model,
      projectId: usageContext?.projectId,
      projectTitle: usageContext?.projectTitle,
      task: usageContext?.task || 'writer',
      success: true,
      inputTokens: result.usage?.inputTokens,
      outputTokens: result.usage?.outputTokens,
      totalTokens: result.usage?.totalTokens,
      latencyMs: elapsedMs(),
    });
    return result;
  };

  const control = createRequestControl(signal, DEFAULT_GENERATION_TIMEOUT_MS);

  try {
    throwIfAborted(signal);
    // 1. Google Gemini Adapter (dynamically loaded so @google/genai stays out of initial bundle)
    if (providerId === 'gemini') {
      const { GoogleGenAI } = await import('@google/genai');
      throwIfAborted(signal);
      const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
      const config = {
        temperature,
        ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      };

      if (onToken) {
        const stream = await raceWithAbort(
          ai.models.generateContentStream({
            model: model.trim(),
            contents: userPrompt,
            config,
          }),
          control.signal
        );
        let fullText = '';
        let usage: GenerateResult['usage'] | undefined;
        const iterator = stream[Symbol.asyncIterator]();
        let iteratorClosed = false;
        const closeIterator = () => {
          if (iteratorClosed) return Promise.resolve();
          iteratorClosed = true;
          const ret = (iterator as { return?: (val?: unknown) => unknown }).return?.(undefined);
          return Promise.resolve(ret).catch(() => {});
        };
        try {
          while (true) {
            const nextStep = await raceWithAbort(iterator.next(), control.signal, () => {
              void closeIterator();
            });
            if (nextStep.done) break;
            control.bumpTimeout();
            throwIfAborted(signal);
            const chunk = nextStep.value;
            const part = chunk.text || '';
            if (part) {
              fullText += part;
              onToken(fullText);
            }
            const metaUsage = (chunk as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } }).usageMetadata;
            if (metaUsage) {
              usage = {
                inputTokens: metaUsage.promptTokenCount,
                outputTokens: metaUsage.candidatesTokenCount,
                totalTokens: metaUsage.totalTokenCount,
              };
            }
          }
        } finally {
          if (control.signal.aborted) {
            await closeIterator();
          }
        }
        return await recordResult({ text: fullText, model, providerId, usage });
      }

      const response = await raceWithAbort(
        ai.models.generateContent({
          model: model.trim(),
          contents: userPrompt,
          config,
        }),
        control.signal
      );
      throwIfAborted(signal);
      const metaUsage = (response as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } }).usageMetadata;
      return await recordResult({
        text: response.text || '',
        model,
        providerId,
        usage: metaUsage
          ? {
              inputTokens: metaUsage.promptTokenCount,
              outputTokens: metaUsage.candidatesTokenCount,
              totalTokens: metaUsage.totalTokenCount,
            }
          : undefined,
      });
    }

    // 2. Anthropic Claude Adapter
    if (providerId === 'anthropic') {
      const targetUrl = cleanBaseUrl(baseUrl || meta.defaultBaseUrl);
      const useStream = Boolean(onToken);
      const res = await fetch(`${targetUrl}/messages`, {
        method: 'POST',
        signal: control.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.trim(),
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: model.trim(),
          max_tokens: 4096,
          temperature,
          system: systemPrompt || undefined,
          messages: [{ role: 'user', content: userPrompt }],
          stream: useStream,
        }),
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => res.statusText);
        throw new Error(extractHttpErrorMessage(res.status, txt, res.statusText));
      }

      if (useStream && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        while (true) {
          if (control.signal.aborted) {
            await reader.cancel().catch(() => {});
            throw new DOMException('Aborted', 'AbortError');
          }
          const { done, value } = await raceWithAbort(reader.read(), control.signal, () => {
            void reader.cancel().catch(() => {});
          });
          if (done) break;
          control.bumpTimeout();
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const dataStr = line.slice(6).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const evt = JSON.parse(dataStr);
              if (evt.type === 'message_start' && evt.message?.usage?.input_tokens !== undefined) {
                inputTokens = evt.message.usage.input_tokens;
              }
              if (evt.type === 'message_delta' && evt.usage?.output_tokens !== undefined) {
                outputTokens = evt.usage.output_tokens;
              }
              if (evt.type === 'content_block_delta' && evt.delta?.text) {
                fullText += evt.delta.text;
                onToken?.(fullText);
              }
            } catch {
              // ignore non-JSON SSE lines
            }
          }
        }
        const usage =
          inputTokens !== undefined || outputTokens !== undefined
            ? {
                inputTokens,
                outputTokens,
                totalTokens:
                  inputTokens !== undefined && outputTokens !== undefined
                    ? inputTokens + outputTokens
                    : undefined,
              }
            : undefined;
        return await recordResult({ text: fullText, model, providerId, usage });
      }

      const json = await res.json();
      const text = Array.isArray(json.content)
        ? json.content.map((b: { text?: string }) => b.text || '').join('')
        : '';
      return await recordResult({
        text,
        model,
        providerId,
        usage: json.usage
          ? {
              inputTokens: json.usage.input_tokens,
              outputTokens: json.usage.output_tokens,
              totalTokens:
                json.usage.input_tokens !== undefined && json.usage.output_tokens !== undefined
                  ? json.usage.input_tokens + json.usage.output_tokens
                  : undefined,
            }
          : undefined,
      });
    }

    // 3. OpenAI & OpenAI-Compatible Adapters (OpenAI, OpenRouter, Groq, Mistral, DeepSeek, Custom, Ollama)
    const targetBase = cleanBaseUrl(baseUrl?.trim() || meta.defaultBaseUrl);
    if (!targetBase) {
      throw new Error(`Base URL is required for ${meta.name}.`);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey.trim()) {
      headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }
    if (providerId === 'openrouter') {
      headers['HTTP-Referer'] = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
      headers['X-Title'] = 'AI Novel Studio';
    }

    const useStream = Boolean(onToken);
    const messages = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      { role: 'user', content: userPrompt },
    ];

    const res = await fetch(`${targetBase}/chat/completions`, {
      method: 'POST',
      signal: control.signal,
      headers,
      body: JSON.stringify({
        model: model.trim(),
        messages,
        temperature,
        stream: useStream,
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => res.statusText);
      throw new Error(extractHttpErrorMessage(res.status, txt, res.statusText));
    }

    if (useStream && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullText = '';
      let usage: GenerateResult['usage'] | undefined;
      while (true) {
        if (control.signal.aborted) {
          await reader.cancel().catch(() => {});
          throw new DOMException('Aborted', 'AbortError');
        }
        const { done, value } = await raceWithAbort(reader.read(), control.signal, () => {
          void reader.cancel().catch(() => {});
        });
        if (done) break;
        control.bumpTimeout();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(dataStr);
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              onToken?.(fullText);
            }
            if (parsed.usage) {
              usage = {
                inputTokens: parsed.usage.prompt_tokens,
                outputTokens: parsed.usage.completion_tokens,
                totalTokens: parsed.usage.total_tokens,
              };
            }
          } catch {
            // ignore partial SSE chunks
          }
        }
      }
      return await recordResult({ text: fullText, model, providerId, usage });
    }

    const json = await res.json();
    const text = json.choices?.[0]?.message?.content || '';
    return await recordResult({
      text,
      model,
      providerId,
      usage: json.usage
        ? {
            inputTokens: json.usage.prompt_tokens,
            outputTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens,
          }
        : undefined,
    });
  } catch (err) {
    const normalized = normalizeProviderError(err, providerId, apiKey, control.didTimeout());
    await UsageTracker.record({
      providerId,
      model: model.trim() || meta.defaultModel,
      projectId: usageContext?.projectId,
      projectTitle: usageContext?.projectTitle,
      task: usageContext?.task || 'writer',
      success: false,
      errorMessage: normalized,
      latencyMs: elapsedMs(),
    });
    throw new Error(normalized);
  } finally {
    control.cleanup();
  }
}

export interface GuidedDiagnosticStep {
  id: 'credentials' | 'discovery' | 'completion' | 'streaming';
  label: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
  latencyMs?: number;
}

export interface GuidedDiagnosticResult {
  providerId: AIProviderId;
  model: string;
  overallSuccess: boolean;
  steps: GuidedDiagnosticStep[];
}

export async function runGuidedProviderDiagnostic(params: {
  providerId: AIProviderId;
  apiKey: string;
  model: string;
  baseUrl?: string;
  onStepUpdate?: (steps: GuidedDiagnosticStep[]) => void;
}): Promise<GuidedDiagnosticResult> {
  const { providerId, apiKey, model, baseUrl, onStepUpdate } = params;
  const meta = PROVIDER_CATALOG[providerId];
  const steps: GuidedDiagnosticStep[] = [];
  const emit = () => onStepUpdate?.([...steps]);

  const targetBase = cleanBaseUrl(baseUrl?.trim() || meta.defaultBaseUrl);
  if (meta.requiresKey && !apiKey.trim()) {
    steps.push({
      id: 'credentials',
      label: '1. Credentials & Endpoint',
      status: 'failed',
      detail: `Missing API key for ${meta.name}. Keys stay in session memory only.`,
    });
    emit();
    return { providerId, model, overallSuccess: false, steps };
  }
  if (!targetBase || !model.trim()) {
    steps.push({
      id: 'credentials',
      label: '1. Credentials & Endpoint',
      status: 'failed',
      detail: !targetBase ? `Base URL is required for ${meta.name}.` : 'Enter or select a model ID first.',
    });
    emit();
    return { providerId, model, overallSuccess: false, steps };
  }
  steps.push({
    id: 'credentials',
    label: '1. Credentials & Endpoint',
    status: 'passed',
    detail: `Endpoint ${targetBase} and model "${model.trim()}" configured in session memory.`,
  });
  emit();

  // Step 2: Model Discovery
  const tDisc = Date.now();
  try {
    const models = await listProviderModels(providerId, apiKey, baseUrl);
    const matched = models.some((m) => m.id === model.trim());
    steps.push({
      id: 'discovery',
      label: '2. Model Discovery',
      status: 'passed',
      latencyMs: Math.max(1, Date.now() - tDisc),
      detail:
        models.length > 0
          ? `Discovered ${models.length} model(s).${matched ? ` "${model.trim()}" found in catalogue.` : ` "${model.trim()}" not in list (manual ID will be tested next).`}`
          : 'Endpoint reachable; returned empty model list.',
    });
  } catch (err) {
    steps.push({
      id: 'discovery',
      label: '2. Model Discovery',
      status: 'skipped',
      latencyMs: Math.max(1, Date.now() - tDisc),
      detail: `Catalogue check skipped (${normalizeProviderError(err, providerId, apiKey)}). Testing direct model call next.`,
    });
  }
  emit();

  // Step 3: Completion Handshake
  const tComp = Date.now();
  try {
    const res = await generateWithProvider({
      providerId,
      apiKey,
      baseUrl,
      model: model.trim(),
      systemPrompt: 'Live connection verification.',
      userPrompt: 'Reply with OK.',
      temperature: 0.1,
      usageContext: { task: 'test' },
    });
    const tokenNote = res.usage?.totalTokens ? ` · Provider reported ${res.usage.totalTokens} tokens` : '';
    steps.push({
      id: 'completion',
      label: '3. Completion Handshake',
      status: res.text.trim() ? 'passed' : 'failed',
      latencyMs: Math.max(1, Date.now() - tComp),
      detail: res.text.trim()
        ? `Received reply ("${res.text.trim().slice(0, 40)}")${tokenNote}.`
        : 'Provider responded with empty output.',
    });
    emit();
    if (!res.text.trim()) {
      return { providerId, model, overallSuccess: false, steps };
    }
  } catch (err) {
    steps.push({
      id: 'completion',
      label: '3. Completion Handshake',
      status: 'failed',
      latencyMs: Math.max(1, Date.now() - tComp),
      detail: normalizeProviderError(err, providerId, apiKey),
    });
    emit();
    return { providerId, model, overallSuccess: false, steps };
  }

  // Step 4: Streaming Check
  const tStream = Date.now();
  try {
    let chunks = 0;
    const streamed = await generateWithProvider({
      providerId,
      apiKey,
      baseUrl,
      model: model.trim(),
      systemPrompt: 'Live stream verification.',
      userPrompt: 'Reply with OK.',
      temperature: 0.1,
      onToken: () => {
        chunks += 1;
      },
      usageContext: { task: 'test' },
    });
    steps.push({
      id: 'streaming',
      label: '4. Streaming Output',
      status: streamed.text.trim() ? 'passed' : 'failed',
      latencyMs: Math.max(1, Date.now() - tStream),
      detail: streamed.text.trim()
        ? `Received streamed output (${chunks} update${chunks === 1 ? '' : 's'}).`
        : 'Stream completed with empty output.',
    });
    emit();
    return { providerId, model, overallSuccess: Boolean(streamed.text.trim()), steps };
  } catch (err) {
    steps.push({
      id: 'streaming',
      label: '4. Streaming Output',
      status: 'failed',
      latencyMs: Math.max(1, Date.now() - tStream),
      detail: normalizeProviderError(err, providerId, apiKey),
    });
    emit();
    return { providerId, model, overallSuccess: false, steps };
  }
}

