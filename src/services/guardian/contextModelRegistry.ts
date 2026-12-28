import { AIProviderId } from '../../types';
import { AiHostId } from '../mcp/aiHostRegistry';

export interface ModelContextCapacity {
  modelId: string;
  label: string;
  providerOrHost: string;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  capacityKnown: boolean;
  notes: string;
}

export const MODEL_CONTEXT_CAPACITIES: readonly ModelContextCapacity[] = [
  {
    modelId: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    providerOrHost: 'Google Gemini',
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    capacityKnown: true,
    notes: '1M context window; API usage reported via usageMetadata.',
  },
  {
    modelId: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    providerOrHost: 'Google Gemini',
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 65_536,
    capacityKnown: true,
    notes: '1M context window; API usage reported via usageMetadata.',
  },
  {
    modelId: 'gemini-2.0-flash',
    label: 'Gemini 2.0 Flash',
    providerOrHost: 'Google Gemini',
    contextWindowTokens: 1_048_576,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '1M context window; API usage reported via usageMetadata.',
  },
  {
    modelId: 'gemini-1.5-pro',
    label: 'Gemini 1.5 Pro',
    providerOrHost: 'Google Gemini',
    contextWindowTokens: 2_097_152,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '2M context window.',
  },
  {
    modelId: 'claude-sonnet-4-20250514',
    label: 'Claude Sonnet 4',
    providerOrHost: 'Anthropic Claude',
    contextWindowTokens: 200_000,
    maxOutputTokens: 64_000,
    capacityKnown: true,
    notes: '200K context window; API returns input_tokens and output_tokens.',
  },
  {
    modelId: 'claude-3-7-sonnet-latest',
    label: 'Claude 3.7 Sonnet',
    providerOrHost: 'Anthropic Claude',
    contextWindowTokens: 200_000,
    maxOutputTokens: 64_000,
    capacityKnown: true,
    notes: '200K context window.',
  },
  {
    modelId: 'claude-3-5-sonnet-latest',
    label: 'Claude 3.5 Sonnet',
    providerOrHost: 'Anthropic Claude',
    contextWindowTokens: 200_000,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '200K context window.',
  },
  {
    modelId: 'gpt-4o',
    label: 'GPT-4o',
    providerOrHost: 'OpenAI / ChatGPT',
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    capacityKnown: true,
    notes: '128K API window; ChatGPT web/app window varies by active plan and is not directly exposed.',
  },
  {
    modelId: 'gpt-4o-mini',
    label: 'GPT-4o mini',
    providerOrHost: 'OpenAI / ChatGPT',
    contextWindowTokens: 128_000,
    maxOutputTokens: 16_384,
    capacityKnown: true,
    notes: '128K context window.',
  },
  {
    modelId: 'gpt-4.1',
    label: 'GPT-4.1',
    providerOrHost: 'OpenAI / ChatGPT',
    contextWindowTokens: 1_047_576,
    maxOutputTokens: 32_768,
    capacityKnown: true,
    notes: '1M context window on OpenAI API.',
  },
  {
    modelId: 'o3',
    label: 'o3',
    providerOrHost: 'OpenAI / ChatGPT',
    contextWindowTokens: 200_000,
    maxOutputTokens: 100_000,
    capacityKnown: true,
    notes: '200K context window.',
  },
  {
    modelId: 'o4-mini',
    label: 'o4-mini',
    providerOrHost: 'OpenAI / ChatGPT',
    contextWindowTokens: 200_000,
    maxOutputTokens: 100_000,
    capacityKnown: true,
    notes: '200K context window.',
  },
  {
    modelId: 'deepseek-chat',
    label: 'DeepSeek Chat',
    providerOrHost: 'DeepSeek',
    contextWindowTokens: 64_000,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '64K context window.',
  },
  {
    modelId: 'llama-3.3-70b-versatile',
    label: 'Llama 3.3 70B',
    providerOrHost: 'Groq',
    contextWindowTokens: 128_000,
    maxOutputTokens: 32_768,
    capacityKnown: true,
    notes: '128K context window.',
  },
  {
    modelId: 'mistral-small-latest',
    label: 'Mistral Small',
    providerOrHost: 'Mistral',
    contextWindowTokens: 32_000,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '32K context window.',
  },
  {
    modelId: 'mistral-large-latest',
    label: 'Mistral Large',
    providerOrHost: 'Mistral',
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_192,
    capacityKnown: true,
    notes: '128K context window.',
  },
  {
    modelId: 'chatgpt-browser-session',
    label: 'ChatGPT Browser Session (Plan Dependent)',
    providerOrHost: 'ChatGPT Web',
    contextWindowTokens: null,
    maxOutputTokens: null,
    capacityKnown: false,
    notes: 'Browser ChatGPT does not expose exact live window or hidden system tokens to external apps.',
  },
] as const;

const HOST_DEFAULT_MODELS: Partial<Record<AiHostId, string>> = {
  chatgpt: 'gpt-4o',
  claude: 'claude-sonnet-4-20250514',
  gemini_consumer: 'gemini-2.5-flash',
  gemini_cli_api: 'gemini-2.5-pro',
  cursor: 'claude-sonnet-4-20250514',
  vscode: 'gpt-4o',
  claude_code: 'claude-sonnet-4-20250514',
};

const PROVIDER_DEFAULT_MODELS: Partial<Record<AIProviderId, string>> = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  openrouter: 'google/gemini-2.5-flash',
  groq: 'llama-3.3-70b-versatile',
  mistral: 'mistral-small-latest',
  deepseek: 'deepseek-chat',
};

/**
 * Resolves exact known model context capacity.
 * Returns capacityKnown: false (null tokens) for unrecognized custom models rather than guessing.
 */
export function lookupModelContextCapacity(
  modelId?: string | null,
  hostOrProvider?: AiHostId | AIProviderId | string | null,
  customCapacityTokens?: number | null
): ModelContextCapacity {
  if (typeof customCapacityTokens === 'number' && Number.isFinite(customCapacityTokens) && customCapacityTokens > 0) {
    const cleanId = (modelId ?? 'custom-model').trim() || 'custom-model';
    return {
      modelId: cleanId,
      label: cleanId,
      providerOrHost: String(hostOrProvider || 'Custom'),
      contextWindowTokens: Math.round(customCapacityTokens),
      maxOutputTokens: null,
      capacityKnown: true,
      notes: 'User-specified context capacity.',
    };
  }

  const raw = (modelId ?? '').trim();
  const normalized = raw.replace(/^[^/]+\//, '').toLowerCase();

  if (normalized) {
    const exact = MODEL_CONTEXT_CAPACITIES.find(
      (m) => m.modelId.toLowerCase() === normalized || m.modelId.toLowerCase() === raw.toLowerCase()
    );
    if (exact) return exact;

    const prefixMatch = MODEL_CONTEXT_CAPACITIES.find(
      (m) => m.capacityKnown && (normalized.startsWith(m.modelId.toLowerCase()) || m.modelId.toLowerCase().startsWith(normalized))
    );
    if (prefixMatch) return prefixMatch;
  }

  if (!raw && hostOrProvider) {
    const fallbackId =
      HOST_DEFAULT_MODELS[hostOrProvider as AiHostId] ||
      PROVIDER_DEFAULT_MODELS[hostOrProvider as AIProviderId];
    if (fallbackId) {
      const cleanFallback = fallbackId.replace(/^[^/]+\//, '');
      const matched = MODEL_CONTEXT_CAPACITIES.find((m) => m.modelId === cleanFallback);
      if (matched) return matched;
    }
  }

  return {
    modelId: raw || 'unknown',
    label: raw || 'Unknown Model',
    providerOrHost: String(hostOrProvider || 'External Host'),
    contextWindowTokens: null,
    maxOutputTokens: null,
    capacityKnown: false,
    notes: 'Context window capacity is unknown for this model unless configured explicitly.',
  };
}
