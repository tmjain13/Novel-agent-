import { AIProviderId, ConnectionErrorCategory } from '../../types';
import {
  PROVIDER_CATALOG,
  DiscoveredModel,
  GenerateOptions,
  GenerateResult,
  generateWithProvider,
  listProviderModels,
  normalizeProviderError,
  scrubApiKey,
  testProviderConnection,
} from './providerRegistry';

export type ConnectGoalId =
  | 'low-cost'
  | 'writing-quality'
  | 'fast'
  | 'long-context'
  | 'reasoning'
  | 'local-offline';

export type ModelCapabilityTag =
  | 'writing'
  | 'reasoning'
  | 'editing'
  | 'fast'
  | 'long-context';

export interface ProviderOAuthSupport {
  supported: boolean;
  flowLabel: string;
  authUrl?: string;
  tokenExchangeUrl?: string;
  docsUrl?: string;
  permissionsSummary?: string;
  unavailableReason?: string;
}

export interface ConnectionErrorDiagnosis {
  category: ConnectionErrorCategory;
  headline: string;
  explanation: string;
  actionHint: string;
  sanitizedDetail: string;
}

export interface ProviderAdapter {
  id: AIProviderId;
  name: string;
  shortName: string;
  monogram: string;
  badgeColorClass: string;
  tagline: string;
  description: string;
  docsUrl: string;
  consoleUrl: string;
  officialKeyPageLabel: string;
  authMethod: 'oauth-pkce-or-api-key' | 'api-key' | 'optional-key-custom' | 'local-no-key';
  oauth: ProviderOAuthSupport;
  defaultEndpoint: string;
  defaultModel: string;
  supportsModelDiscovery: boolean;
  supportsManualModelId: boolean;
  supportsStreaming: boolean;
  supportsCancellation: 'native-fetch-abort' | 'stream-iterator-break';
  browserCorsMode: 'supported' | 'conditional' | 'gateway-recommended';
  browserAccessPolicy: string;
  browserSecurityNote: string;
  gatewayRecommendation: string;
  requiresKey: boolean;
  beginnerSteps: string[];
  bestFor: ConnectGoalId[];
  costDisclosure: string;
  discoverModels: (apiKey: string, baseUrl?: string) => Promise<DiscoveredModel[]>;
  testConnection: (
    apiKey: string,
    model: string,
    baseUrl?: string
  ) => Promise<{ success: boolean; message: string }>;
  generate: (options: Omit<GenerateOptions, 'providerId'>) => Promise<GenerateResult>;
  normalizeError: (err: unknown, apiKey?: string, timedOut?: boolean) => string;
  classifyError: (err: unknown, apiKey?: string, timedOut?: boolean) => ConnectionErrorDiagnosis;
}

export interface RecommendedModel {
  id: string;
  label: string;
  contextWindow?: number;
  tags: ModelCapabilityTag[];
  bestForLabel: string;
  note: string;
}

export interface ModelRecommendationGroups {
  writing: RecommendedModel[];
  reasoning: RecommendedModel[];
  editing: RecommendedModel[];
  fast: RecommendedModel[];
  longContext: RecommendedModel[];
  allTagged: RecommendedModel[];
}

export interface GoalOption {
  id: ConnectGoalId;
  title: string;
  subtitle: string;
  costNotice: string;
}

export const CONNECT_GOALS: GoalOption[] = [
  {
    id: 'low-cost',
    title: 'Low-cost / Budget AI',
    subtitle: 'Access flexible options and compare providers with spending limits you control.',
    costNotice: 'Check your provider dashboard for current pricing and limits before generating.',
  },
  {
    id: 'writing-quality',
    title: 'Best writing quality',
    subtitle: 'Nuanced narrative voice, dialogue, and polished long-form prose drafting.',
    costNotice: 'Higher-capability models generally cost more per token.',
  },
  {
    id: 'fast',
    title: 'Fast responses',
    subtitle: 'Quick brainstorming, scene beats, and rapid editing feedback.',
    costNotice: 'Speed and availability vary by provider account tier and network.',
  },
  {
    id: 'long-context',
    title: 'Long-context writing',
    subtitle: 'Work with larger chapter excerpts, story guides, and reference notes at once.',
    costNotice: 'Longer prompts consume more input tokens and may cost more.',
  },
  {
    id: 'reasoning',
    title: 'Reasoning & planning',
    subtitle: 'Plot outlining, timeline logic checks, and story continuity analysis.',
    costNotice: 'Reasoning models can take longer and use additional output tokens.',
  },
  {
    id: 'local-offline',
    title: 'Local / Offline AI',
    subtitle: 'Run open models on your own computer with no API key required.',
    costNotice: 'Runs on your own hardware; requires local setup (e.g., Ollama).',
  },
];

export const GENERAL_API_COST_WARNING =
  'API usage is billed directly by your chosen provider and may incur charges. Set a spending cap in your provider dashboard. Novel Agent never charges you for AI usage or stores your API key outside session memory.';

export function classifyConnectionError(
  err: unknown,
  providerId: AIProviderId,
  apiKey?: string,
  timedOut = false
): ConnectionErrorDiagnosis {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown error');
  const scrubbed = scrubApiKey(raw, apiKey);
  const normalized = normalizeProviderError(err, providerId, apiKey, timedOut);
  const meta = PROVIDER_CATALOG[providerId];

  if (timedOut || /REQUEST_TIMEOUT|timed out/i.test(scrubbed)) {
    return {
      category: 'timeout',
      headline: 'Request timed out',
      explanation: `${meta.name} did not respond in time.`,
      actionHint: 'Check your internet connection, try a faster model, or retry in a moment.',
      sanitizedDetail: normalized,
    };
  }
  if ((err instanceof DOMException && err.name === 'AbortError') || /cancelled by user|aborted/i.test(scrubbed)) {
    return {
      category: 'cancelled',
      headline: 'Connection check cancelled',
      explanation: 'The request was stopped before it finished.',
      actionHint: 'Click Test Connection when you are ready to try again.',
      sanitizedDetail: normalized,
    };
  }
  if (
    (typeof navigator !== 'undefined' && navigator.onLine === false && providerId !== 'ollama') ||
    /Internet connection is unavailable/i.test(scrubbed)
  ) {
    return {
      category: 'offline',
      headline: 'You appear to be offline',
      explanation: `Connecting to ${meta.name} requires an active internet connection.`,
      actionHint: 'Reconnect to the internet, use Local Ollama on your computer, or continue in Manual Mode.',
      sanitizedDetail: normalized,
    };
  }
  if (/Failed to fetch|NetworkError|Load failed|CORS|ECONNREFUSED/i.test(scrubbed)) {
    return {
      category: 'cors-blocked',
      headline: 'Browser connection blocked (Network / CORS)',
      explanation:
        providerId === 'ollama'
          ? 'Your browser could not reach Ollama at localhost.'
          : `${meta.name} blocked a direct browser request or the endpoint URL could not be reached.`,
      actionHint:
        providerId === 'ollama'
          ? 'Ensure Ollama is running with OLLAMA_ORIGINS allowed, or check that your HTTPS browser permits localhost access.'
          : meta.gatewayRecommendation,
      sanitizedDetail: normalized,
    };
  }
  if (/401|403|invalid.*key|unauthorized|authentication|api.?key.*not.*valid/i.test(scrubbed)) {
    return {
      category: 'invalid-key',
      headline: 'API key rejected',
      explanation: `${meta.name} could not verify the credential you entered.`,
      actionHint: `Double-check that you copied the full key from ${meta.name}, verify account permissions, or create a fresh key.`,
      sanitizedDetail: normalized,
    };
  }
  if (/429|quota|rate limit|resource_exhausted|too many requests/i.test(scrubbed)) {
    return {
      category: 'quota-limit',
      headline: 'Quota or rate limit reached',
      explanation: `Your ${meta.name} account has hit its rate limit or available quota.`,
      actionHint: 'Wait a minute and retry, check your billing/quota limits in your provider dashboard, or switch models.',
      sanitizedDetail: normalized,
    };
  }
  if (/404|model.*not.*found|does not exist|not supported for generateContent|decommissioned/i.test(scrubbed)) {
    return {
      category: 'model-unavailable',
      headline: 'Model unavailable',
      explanation: `The chosen model ID is not available for your ${meta.name} account.`,
      actionHint: 'Click Discover Models to pick an available model ID, or enter another valid model ID manually.',
      sanitizedDetail: normalized,
    };
  }
  if (/500|502|503|504|service unavailable|overloaded|bad gateway|gateway timeout/i.test(scrubbed)) {
    return {
      category: 'provider-unavailable',
      headline: 'Provider temporarily unavailable',
      explanation: `${meta.name} returned a temporary server error.`,
      actionHint: 'Try again shortly or switch to another connected provider.',
      sanitizedDetail: normalized,
    };
  }
  return {
    category: 'unknown',
    headline: 'Connection test failed',
    explanation: normalized,
    actionHint: 'Verify your settings and try again, or run Guided Live Test for step-by-step diagnostics.',
    sanitizedDetail: normalized,
  };
}

interface AdapterExtra {
  monogram: string;
  badgeColorClass: string;
  tagline: string;
  description: string;
  officialKeyPageLabel: string;
  authMethod: ProviderAdapter['authMethod'];
  oauth: ProviderOAuthSupport;
  bestFor: ConnectGoalId[];
  costDisclosure: string;
}

const ADAPTER_EXTRAS: Record<AIProviderId, AdapterExtra> = {
  gemini: {
    monogram: 'G',
    badgeColorClass: 'bg-blue-600 text-white',
    tagline: 'Google AI Studio · Direct browser access',
    description: 'Strong all-round drafting, planning, and long-context chapter support with direct browser access.',
    officialKeyPageLabel: 'Open Google AI Studio API Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (Google AI Studio)',
      unavailableReason:
        'Google does not offer a secretless third-party SPA OAuth flow for consumer Gemini API access. Creating a restricted API key in Google AI Studio is the official path.',
    },
    bestFor: ['writing-quality', 'long-context', 'low-cost', 'fast'],
    costDisclosure: 'Uses your own Google AI Studio account. Usage limits and charges depend on your Google plan.',
  },
  openai: {
    monogram: 'O',
    badgeColorClass: 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900',
    tagline: 'GPT models · Official Chat Completions API',
    description: 'Popular models for creative prose, outlining, and editing. Direct browser CORS may vary by setup.',
    officialKeyPageLabel: 'Open OpenAI API Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (OpenAI Platform)',
      unavailableReason:
        'OpenAI does not publish a client-side OAuth flow for third-party web apps to access the Chat Completions API.',
    },
    bestFor: ['writing-quality', 'reasoning'],
    costDisclosure: 'OpenAI API billing is separate from ChatGPT subscriptions. Set a monthly budget cap.',
  },
  anthropic: {
    monogram: 'A',
    badgeColorClass: 'bg-amber-700 text-white',
    tagline: 'Claude models · Direct browser opt-in',
    description: 'Highly regarded for literary voice, dialogue nuance, and careful editorial critique.',
    officialKeyPageLabel: 'Open Anthropic Console Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (Anthropic Console)',
      unavailableReason:
        'Anthropic does not provide a third-party OAuth flow for Claude API access in client-only web apps.',
    },
    bestFor: ['writing-quality', 'long-context', 'reasoning'],
    costDisclosure: 'Anthropic API billing is separate from Claude.ai subscriptions. Usage charges apply.',
  },
  openrouter: {
    monogram: 'OR',
    badgeColorClass: 'bg-indigo-700 text-white',
    tagline: 'Multi-model access · Official OAuth PKCE',
    description: 'Connect once using official OpenRouter OAuth PKCE or an API key to choose among many models.',
    officialKeyPageLabel: 'Open OpenRouter API Keys',
    authMethod: 'oauth-pkce-or-api-key',
    oauth: {
      supported: true,
      flowLabel: 'Official OAuth 2.0 PKCE (S256)',
      authUrl: 'https://openrouter.ai/auth',
      tokenExchangeUrl: 'https://openrouter.ai/api/v1/auth/keys',
      docsUrl: 'https://openrouter.ai/docs/guides/overview/auth/oauth',
      permissionsSummary:
        'Authorizes OpenRouter to issue a user-controlled API key for this browser session only. Novel Agent never sees your password and keeps the key in session RAM only.',
    },
    bestFor: ['low-cost', 'writing-quality', 'fast', 'long-context', 'reasoning'],
    costDisclosure: 'OpenRouter bills per model used. Some models may have limited tiers—verify directly on OpenRouter.',
  },
  groq: {
    monogram: 'Gr',
    badgeColorClass: 'bg-orange-600 text-white',
    tagline: 'Ultra-fast open-weights inference',
    description: 'Low-latency responses ideal for rapid brainstorming, dialogue iteration, and quick checks.',
    officialKeyPageLabel: 'Open GroqCloud API Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (GroqCloud Console)',
      unavailableReason:
        'Groq does not offer a public client-side OAuth authorization flow for API access.',
    },
    bestFor: ['fast', 'low-cost'],
    costDisclosure: 'Groq usage quotas and pricing are managed on your GroqCloud account.',
  },
  mistral: {
    monogram: 'M',
    badgeColorClass: 'bg-rose-700 text-white',
    tagline: 'Mistral models · Browser CORS supported',
    description: 'Balanced multilingual writing and editing models with direct browser access.',
    officialKeyPageLabel: 'Open Mistral API Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (Mistral La Plateforme)',
      unavailableReason:
        'Mistral does not offer a public browser-only OAuth flow for third-party API clients.',
    },
    bestFor: ['low-cost', 'fast', 'writing-quality'],
    costDisclosure: 'Usage and billing are managed directly through your Mistral La Plateforme account.',
  },
  deepseek: {
    monogram: 'DS',
    badgeColorClass: 'bg-cyan-700 text-white',
    tagline: 'Reasoning & drafting · OpenAI-compatible',
    description: 'Strong analytical and plotting capabilities. May require a personal CORS-enabled gateway.',
    officialKeyPageLabel: 'Open DeepSeek API Keys',
    authMethod: 'api-key',
    oauth: {
      supported: false,
      flowLabel: 'Personal API key (DeepSeek Platform)',
      unavailableReason:
        'DeepSeek does not provide a client-side OAuth authorization flow for API access.',
    },
    bestFor: ['reasoning', 'low-cost'],
    costDisclosure: 'DeepSeek bills per token on your DeepSeek Platform balance.',
  },
  'openai-compatible': {
    monogram: 'API',
    badgeColorClass: 'bg-slate-700 text-white',
    tagline: 'Universal custom OpenAI-compatible endpoint',
    description: 'Connect any personal HTTPS gateway, LiteLLM, vLLM, LM Studio, or custom provider using /v1.',
    officialKeyPageLabel: 'Open OpenAI-Compatible API Docs',
    authMethod: 'optional-key-custom',
    oauth: {
      supported: false,
      flowLabel: 'Custom endpoint (+ optional API key)',
      unavailableReason:
        'Custom endpoints use your own gateway URL and optional Bearer token; OAuth cannot be assumed universally.',
    },
    bestFor: ['low-cost', 'local-offline', 'fast'],
    costDisclosure: 'Any costs depend solely on the custom server or upstream provider you connect.',
  },
  ollama: {
    monogram: 'OL',
    badgeColorClass: 'bg-emerald-700 text-white',
    tagline: 'Local models on your computer · No API key',
    description: 'Keep prompts completely on your own machine by connecting to a local Ollama server.',
    officialKeyPageLabel: 'Visit Ollama',
    authMethod: 'local-no-key',
    oauth: {
      supported: false,
      flowLabel: 'Local connection (no API key required)',
      unavailableReason: 'Ollama runs locally on your own device and does not use cloud OAuth login.',
    },
    bestFor: ['local-offline', 'low-cost'],
    costDisclosure: 'Runs on your own hardware with no per-token API charges. Requires local installation.',
  },
};

export const PROVIDER_ORDER: AIProviderId[] = [
  'openrouter',
  'gemini',
  'openai',
  'anthropic',
  'groq',
  'mistral',
  'deepseek',
  'ollama',
  'openai-compatible',
];

function createAdapter(id: AIProviderId): ProviderAdapter {
  const meta = PROVIDER_CATALOG[id];
  const extra = ADAPTER_EXTRAS[id];
  return {
    id,
    name: meta.name,
    shortName: meta.shortName,
    monogram: extra.monogram,
    badgeColorClass: extra.badgeColorClass,
    tagline: extra.tagline,
    description: extra.description,
    docsUrl: meta.docsUrl,
    consoleUrl: meta.consoleUrl,
    officialKeyPageLabel: extra.officialKeyPageLabel,
    authMethod: extra.authMethod,
    oauth: extra.oauth,
    defaultEndpoint: meta.defaultBaseUrl,
    defaultModel: meta.defaultModel,
    supportsModelDiscovery: meta.supportsModelDiscovery,
    supportsManualModelId: meta.supportsManualModelId,
    supportsStreaming: meta.supportsStreaming,
    supportsCancellation: meta.supportsCancellation,
    browserCorsMode: meta.browserCorsMode,
    browserAccessPolicy: meta.browserAccessPolicy,
    browserSecurityNote: meta.browserSecurityNote,
    gatewayRecommendation: meta.gatewayRecommendation,
    requiresKey: meta.requiresKey,
    beginnerSteps: meta.beginnerSteps,
    bestFor: extra.bestFor,
    costDisclosure: extra.costDisclosure,
    discoverModels: (apiKey, baseUrl) => listProviderModels(id, apiKey, baseUrl),
    testConnection: (apiKey, model, baseUrl) => testProviderConnection(id, apiKey, model, baseUrl),
    generate: (options) => generateWithProvider({ ...options, providerId: id }),
    normalizeError: (err, apiKey, timedOut) => normalizeProviderError(err, id, apiKey, timedOut),
    classifyError: (err, apiKey, timedOut) => classifyConnectionError(err, id, apiKey, timedOut),
  };
}

export const PROVIDER_ADAPTERS: Record<AIProviderId, ProviderAdapter> = {
  gemini: createAdapter('gemini'),
  openai: createAdapter('openai'),
  anthropic: createAdapter('anthropic'),
  openrouter: createAdapter('openrouter'),
  groq: createAdapter('groq'),
  mistral: createAdapter('mistral'),
  deepseek: createAdapter('deepseek'),
  'openai-compatible': createAdapter('openai-compatible'),
  ollama: createAdapter('ollama'),
};

export function getProviderAdapter(providerId: AIProviderId): ProviderAdapter {
  return PROVIDER_ADAPTERS[providerId];
}

export function recommendProvidersForGoal(goal: ConnectGoalId): Array<{
  adapter: ProviderAdapter;
  reason: string;
}> {
  const ordered = PROVIDER_ORDER.map((id) => PROVIDER_ADAPTERS[id]).filter((a) =>
    a.bestFor.includes(goal)
  );

  const reasonByGoal: Record<ConnectGoalId, Partial<Record<AIProviderId, string>>> = {
    'low-cost': {
      openrouter: 'Official OAuth PKCE option plus access to many models across providers in one place.',
      gemini: 'Direct browser access via your own Google AI Studio API key.',
      groq: 'Fast open-weights model hosting through your GroqCloud account.',
      mistral: 'Direct browser support with Mistral Small and other options.',
      deepseek: 'Often used for budget-friendly drafting/reasoning (may require CORS gateway).',
      ollama: 'Runs on your own computer with zero per-token API fees.',
      'openai-compatible': 'Point to any affordable or self-hosted OpenAI-compatible provider.',
    },
    'writing-quality': {
      anthropic: 'Widely chosen for nuanced dialogue, tone consistency, and literary prose.',
      openai: 'Strong narrative versatility and structured editing feedback.',
      gemini: 'Great balance of drafting quality and long chapter context.',
      openrouter: 'Lets you switch between Claude, GPT, Gemini, and open models using one login.',
      mistral: 'Strong multilingual and creative prose capabilities.',
    },
    fast: {
      groq: 'Built specifically for very low-latency token generation.',
      gemini: 'Fast Flash-family models with direct browser support.',
      openrouter: 'Quickly pick fast models across multiple inference hosts.',
      mistral: 'Responsive lightweight models for rapid iteration.',
      'openai-compatible': 'Connect a fast local or hosted inference endpoint.',
    },
    'long-context': {
      gemini: 'Large context window support for chapters, guides, and research notes.',
      anthropic: 'Strong long-document comprehension for editing and continuity.',
      openrouter: 'Filter discovered models by reported context length.',
    },
    reasoning: {
      deepseek: 'Specializes in structured reasoning and analytical outlining.',
      openai: 'Strong planning, plot structuring, and continuity review.',
      anthropic: 'Thoughtful critique for pacing, logic, and character arcs.',
      openrouter: 'Access reasoning-tuned models from multiple providers.',
    },
    'local-offline': {
      ollama: 'Designed for private local models on localhost—no API key needed.',
      'openai-compatible': 'Connect local LM Studio, vLLM, or llama.cpp OpenAI-compatible servers.',
    },
  };

  return ordered.map((adapter) => ({
    adapter,
    reason: reasonByGoal[goal][adapter.id] || adapter.description,
  }));
}

function classifySingleModel(model: DiscoveredModel): RecommendedModel {
  const idLower = model.id.toLowerCase();
  const labelLower = (model.label || '').toLowerCase();
  const combined = `${idLower} ${labelLower}`;
  const tags = new Set<ModelCapabilityTag>();

  if (/(flash|mini|small|haiku|instant|turbo|8b|3b|lite|fast)/.test(combined)) {
    tags.add('fast');
    tags.add('editing');
  }
  if (/(reason|think|r1|o1|o3|o4|pro\b|deepseek-reasoner|opus)/.test(combined)) {
    tags.add('reasoning');
  }
  if (/(sonnet|opus|claude|gpt-4o|gpt-5|gemini-2\.5|mistral-large|llama-3\.3-70b|deepseek-chat|qwen)/.test(combined)) {
    tags.add('writing');
    tags.add('editing');
  }
  if ((model.contextWindow && model.contextWindow >= 100_000) || /(128k|200k|1m|long)/.test(combined)) {
    tags.add('long-context');
  }

  if (tags.size === 0) {
    tags.add('writing');
    tags.add('editing');
  }

  const tagArray = Array.from(tags);
  let bestForLabel = 'General writing & editing';
  if (tagArray.includes('reasoning') && tagArray.includes('writing')) {
    bestForLabel = 'Planning & drafting';
  } else if (tagArray.includes('reasoning')) {
    bestForLabel = 'Reasoning & planning';
  } else if (tagArray.includes('fast') && tagArray.includes('long-context')) {
    bestForLabel = 'Fast & long-context';
  } else if (tagArray.includes('fast')) {
    bestForLabel = 'Fast brainstorming & edits';
  } else if (tagArray.includes('long-context')) {
    bestForLabel = 'Long-context chapters';
  } else if (tagArray.includes('writing')) {
    bestForLabel = 'Creative writing & editing';
  }

  const ctxNote = model.contextWindow
    ? `Reported context: ~${Math.round(model.contextWindow / 1000)}k tokens.`
    : 'Context window not reported by provider.';

  return {
    id: model.id,
    label: model.label || model.id,
    contextWindow: model.contextWindow,
    tags: tagArray,
    bestForLabel,
    note: `${ctxNote} Check provider pricing before use.`,
  };
}

export function recommendModelsFromList(
  providerId: AIProviderId,
  models: DiscoveredModel[],
  fallbackModelId?: string
): ModelRecommendationGroups {
  const source: DiscoveredModel[] =
    models.length > 0
      ? models
      : fallbackModelId?.trim()
      ? [{ id: fallbackModelId.trim(), label: fallbackModelId.trim() }]
      : PROVIDER_CATALOG[providerId].defaultModel
      ? [{ id: PROVIDER_CATALOG[providerId].defaultModel, label: PROVIDER_CATALOG[providerId].defaultModel }]
      : [];

  const allTagged = source.map(classifySingleModel);
  const byTag = (tag: ModelCapabilityTag) => allTagged.filter((m) => m.tags.includes(tag)).slice(0, 6);

  return {
    writing: byTag('writing').length > 0 ? byTag('writing') : allTagged.slice(0, 4),
    reasoning: byTag('reasoning').length > 0 ? byTag('reasoning') : allTagged.slice(0, 4),
    editing: byTag('editing').length > 0 ? byTag('editing') : allTagged.slice(0, 4),
    fast: byTag('fast').length > 0 ? byTag('fast') : allTagged.slice(0, 4),
    longContext: byTag('long-context').length > 0 ? byTag('long-context') : allTagged.slice(0, 4),
    allTagged,
  };
}

export function pickRecommendedDefaultModel(
  providerId: AIProviderId,
  models: DiscoveredModel[]
): string {
  if (models.length === 0) {
    return PROVIDER_CATALOG[providerId].defaultModel || '';
  }
  const preferred = PROVIDER_CATALOG[providerId].defaultModel;
  if (preferred && models.some((m) => m.id === preferred)) {
    return preferred;
  }
  const groups = recommendModelsFromList(providerId, models);
  return groups.writing[0]?.id || groups.fast[0]?.id || models[0].id;
}
