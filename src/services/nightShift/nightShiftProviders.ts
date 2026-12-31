import {
  BackgroundAgentProvider,
  NightShiftArtifact,
  NightShiftCheckpoint,
  NightShiftTask,
  ProviderCapabilityEntry,
  ProviderTaskHandle,
  ProviderUsageReport,
  ProviderValidationResult,
} from './nightShiftTypes';

/**
 * Honest capability matrix based on verified Google official docs (`ai.google.dev`),
 * existing Novel Agent codebase, and runtime environment boundaries.
 *
 * IMPORTANT PRODUCT DISTINCTIONS:
 * - Google AI Studio Build: Interactive browser app builder; NOT an overnight unattended runtime.
 * - Gemini API Interactions (`ai.interactions.create`): HTTP API supporting `background: true`
 *   (requires `store: true`; 1-day free / 55-day paid retention) + GET polling + cancel.
 * - Gemini Managed Agents (`antigravity-preview-09-2026`, `deep-research-*`): Paid API key
 *   + server-side `@google/genai >= 2.25.0` sandboxed Linux environments + write-only `ai.credentials`.
 * - Gemini Batch API: Async bulk JSONL/inline jobs (~24h turnaround, 50% discount); NOT interactive coding.
 * - Gemini CLI: Local terminal developer tool; NOT a cloud PWA background service.
 */
export const NIGHT_SHIFT_PROVIDER_CAPABILITY_MATRIX: readonly ProviderCapabilityEntry[] = [
  {
    providerId: 'gemini_interactions_background',
    displayName: 'Gemini Background Agent Provider (Interactions API)',
    productDistinction:
      'Server-side Gemini API `ai.interactions.create({ background: true, store: true })` (distinct from Google AI Studio Build, Gemini CLI, and Consumer Gemini).',
    backgroundExecution: 'documented',
    longRunningTasks: 'documented',
    codeExecution: 'documented',
    filesystemAccess: 'documented',
    networkAccess: 'documented',
    toolCalling: 'documented',
    taskPersistence: 'documented',
    taskContinuation: 'documented',
    cancellation: 'documented',
    usageReporting: 'documented',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'Server-managed async interaction (1-day free / 55-day paid retention)',
    authMethod: 'Server-side `GEMINI_API_KEY` + write-only `ai.credentials` (never browser-stored)',
    knownLimitations: [
      'Requires an HTTPS server/Worker proxy endpoint — browser must NOT hold raw API keys.',
      'Managed Agents (Antigravity / Deep Research) require a billing-enabled paid API key.',
      '`store: true` is mandatory for `background: true` and `previous_interaction_id`.',
      'Does not automatically gain access to private GitHub repos unless authorized via write-only credentials.',
      'Exact billed USD cost is NOT returned by the API; USD figures must be labeled Estimated or Unknown.',
      'Not live-verified in this local build.',
    ],
    configuredInRuntime: false,
    requiresPaidTier: true,
    remoteExecutionAvailable: false,
  },
  {
    providerId: 'gemini_batch_api',
    displayName: 'Gemini Batch API (Async Bulk Jobs)',
    productDistinction:
      'Bulk offline JSONL/inline batch queue with ~24h target turnaround and 50% token discount; NOT an interactive repository coding agent.',
    backgroundExecution: 'documented',
    longRunningTasks: 'documented',
    codeExecution: 'unsupported',
    filesystemAccess: 'unsupported',
    networkAccess: 'unsupported',
    toolCalling: 'documented',
    taskPersistence: 'documented',
    taskContinuation: 'unsupported',
    cancellation: 'documented',
    usageReporting: 'documented',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'Target turnaround within 24 hours',
    authMethod: 'Server-side `GEMINI_API_KEY`',
    knownLimitations: [
      'Best for bulk audits/summarization, not iterative multi-step test-and-fix loops.',
      'Best-effort cancellation only (`POST /v1beta/batches/{id}:cancel`).',
    ],
    configuredInRuntime: false,
    requiresPaidTier: false,
    remoteExecutionAvailable: false,
  },
  {
    providerId: 'local_companion',
    displayName: 'Local Companion (Desktop Mode B)',
    productDistinction:
      'Optional loopback-only (`127.0.0.1:47821`) desktop companion running only while Windows/macOS/Linux computer stays awake.',
    backgroundExecution: 'locally_tested',
    longRunningTasks: 'implemented',
    codeExecution: 'unsupported',
    filesystemAccess: 'implemented',
    networkAccess: 'implemented',
    toolCalling: 'locally_tested',
    taskPersistence: 'implemented',
    taskContinuation: 'implemented',
    cancellation: 'locally_tested',
    usageReporting: 'unsupported',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'Limited to desktop uptime; pauses honestly on shutdown',
    authMethod: 'HMAC loopback pairing + timestamp/nonce replay protection',
    knownLimitations: [
      'Stops/pauses immediately if the desktop sleeps or shuts down.',
      'Unavailable on Android PWA (cannot run desktop companion or control phone OS).',
    ],
    configuredInRuntime: false,
    requiresPaidTier: false,
    remoteExecutionAvailable: false,
  },
  {
    providerId: 'openai_background_future',
    displayName: 'OpenAI (Future Adapter Boundary)',
    productDistinction: 'Placeholder registry entry only — not implemented in Night Shift v1.',
    backgroundExecution: 'unsupported',
    longRunningTasks: 'unsupported',
    codeExecution: 'unsupported',
    filesystemAccess: 'unsupported',
    networkAccess: 'unsupported',
    toolCalling: 'unsupported',
    taskPersistence: 'unsupported',
    taskContinuation: 'unsupported',
    cancellation: 'unsupported',
    usageReporting: 'unsupported',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'N/A',
    authMethod: 'User-owned server-side key (not configured)',
    knownLimitations: ['Not implemented yet to avoid speculative/fake provider support.'],
    configuredInRuntime: false,
    requiresPaidTier: true,
    remoteExecutionAvailable: false,
  },
  {
    providerId: 'anthropic_background_future',
    displayName: 'Anthropic (Future Adapter Boundary)',
    productDistinction: 'Placeholder registry entry only — not implemented in Night Shift v1.',
    backgroundExecution: 'unsupported',
    longRunningTasks: 'unsupported',
    codeExecution: 'unsupported',
    filesystemAccess: 'unsupported',
    networkAccess: 'unsupported',
    toolCalling: 'unsupported',
    taskPersistence: 'unsupported',
    taskContinuation: 'unsupported',
    cancellation: 'unsupported',
    usageReporting: 'unsupported',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'N/A',
    authMethod: 'User-owned server-side key (not configured)',
    knownLimitations: ['Not implemented yet to avoid speculative/fake provider support.'],
    configuredInRuntime: false,
    requiresPaidTier: true,
    remoteExecutionAvailable: false,
  },
  {
    providerId: 'openrouter_future',
    displayName: 'OpenRouter (Future Adapter Boundary)',
    productDistinction: 'Placeholder registry entry only — not implemented in Night Shift v1.',
    backgroundExecution: 'unsupported',
    longRunningTasks: 'unsupported',
    codeExecution: 'unsupported',
    filesystemAccess: 'unsupported',
    networkAccess: 'unsupported',
    toolCalling: 'unsupported',
    taskPersistence: 'unsupported',
    taskContinuation: 'unsupported',
    cancellation: 'unsupported',
    usageReporting: 'unsupported',
    billingVisibility: 'unsupported',
    maxExecutionDuration: 'N/A',
    authMethod: 'User-owned OAuth / server-side key (not configured)',
    knownLimitations: ['Not implemented yet to avoid speculative/fake provider support.'],
    configuredInRuntime: false,
    requiresPaidTier: false,
    remoteExecutionAvailable: false,
  },
];

function validateHttpsEndpoint(endpoint?: string | null): string | null {
  if (!endpoint || !endpoint.trim()) return null;
  try {
    const parsed = new URL(endpoint.trim());
    if (parsed.protocol === 'https:') return parsed.origin + parsed.pathname.replace(/\/$/, '');
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return parsed.origin + parsed.pathname.replace(/\/$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

export interface GeminiProviderOptions {
  /** Authorized HTTPS backend/Worker endpoint proxying server-side `@google/genai` Interactions API. */
  serverEndpointUrl?: string | null;
  fetchImpl?: typeof fetch;
  /** Optional short-lived bearer session token obtained at runtime (never raw GEMINI_API_KEY). */
  getSessionToken?: () => string | null;
}

/**
 * Gemini Background Agent Provider adapter.
 *
 * Security boundary: NEVER imports `@google/genai` in the browser and NEVER accepts or stores
 * raw `GEMINI_API_KEY` in client state/storage. Delegates exclusively to a user-configured
 * HTTPS server route (`/api/night-shift/gemini` or Worker proxy) invoking:
 *   - POST `${endpoint}/interactions` (`{ background: true, store: true, model|agent, input }`)
 *   - GET  `${endpoint}/interactions/{id}`
 *   - POST `${endpoint}/interactions/{id}/cancel`
 */
export class GeminiBackgroundAgentProvider implements BackgroundAgentProvider {
  readonly providerId = 'gemini_interactions_background';
  readonly displayName = 'Gemini Background Agent Provider (Interactions API)';

  private readonly endpoint: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly getSessionToken: () => string | null;

  constructor(options: GeminiProviderOptions = {}) {
    this.endpoint = validateHttpsEndpoint(options.serverEndpointUrl);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.getSessionToken = options.getSessionToken ?? (() => null);
  }

  getCapabilityEntry(): ProviderCapabilityEntry {
    const base = NIGHT_SHIFT_PROVIDER_CAPABILITY_MATRIX.find(
      (e) => e.providerId === this.providerId
    )!;
    return {
      ...base,
      configuredInRuntime: Boolean(this.endpoint),
      remoteExecutionAvailable: Boolean(this.endpoint),
    };
  }

  async validateProviderCapabilities(): Promise<ProviderValidationResult> {
    if (!this.endpoint) {
      return {
        ready: false,
        configured: false,
        supportedFeatures: [
          'Interactions API background contract (`background: true`, `store: true`)',
          'Lifecycle mapping (`in_progress`, `requires_action`, `completed`, `failed`, `cancelled`)',
          'Cancellation endpoint contract (`POST /interactions/{id}/cancel`)',
        ],
        unsupportedFeatures: [
          'Direct browser execution with persistent GEMINI_API_KEY (blocked by security policy)',
          'Exact billed USD cost reporting (not returned by API)',
          'Automatic Google AI Studio Build unattended execution after browser close',
        ],
        missingRequirements: [
          'Deploy/configure an HTTPS server-side proxy endpoint with `GEMINI_API_KEY` secret and D1/Queue persistence.',
          'For managed agents (`antigravity-preview-09-2026` / `deep-research-*`), configure a billing-enabled key.',
        ],
        connectionState: 'unconfigured',
        message:
          'No remote Gemini background execution server endpoint is configured. Tasks remain safely local/paused.',
      };
    }

    try {
      const headers = this.buildAuthHeaders();
      const resp = await this.fetchImpl(`${this.endpoint}/health`, { method: 'GET', headers });
      if (!resp.ok) {
        return {
          ready: false,
          configured: true,
          supportedFeatures: [],
          unsupportedFeatures: ['Remote execution currently unreachable'],
          missingRequirements: [`Server proxy returned HTTP ${resp.status}.`],
          connectionState: 'disconnected',
          message: `Configured Gemini server endpoint returned HTTP ${resp.status}.`,
        };
      }
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('application/json')) {
        return {
          ready: false,
          configured: true,
          supportedFeatures: [],
          unsupportedFeatures: ['Endpoint returned non-JSON (possible SPA fallback route)'],
          missingRequirements: ['Ensure `/api/night-shift/gemini/*` is served by backend Worker, not SPA HTML.'],
          connectionState: 'disconnected',
          message: 'Configured endpoint returned non-JSON response; refusing to treat as connected.',
        };
      }
      return {
        ready: true,
        configured: true,
        supportedFeatures: ['background_interactions', 'status_polling', 'cancel', 'continuation'],
        unsupportedFeatures: ['exact_billed_usd_reporting'],
        missingRequirements: [],
        connectionState: 'connected',
        message: 'Connected to configured Gemini background server proxy.',
      };
    } catch {
      return {
        ready: false,
        configured: true,
        supportedFeatures: [],
        unsupportedFeatures: [],
        missingRequirements: ['Network error reaching configured Gemini server endpoint.'],
        connectionState: 'disconnected',
        message: 'Unable to reach configured Gemini background server endpoint.',
      };
    }
  }

  private assertEndpoint(): string {
    if (!this.endpoint) {
      throw new Error(
        'Gemini Background Agent Provider is not configured with an HTTPS server proxy endpoint. Browser-side persistent API keys are prohibited.'
      );
    }
    return this.endpoint;
  }

  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = this.getSessionToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  async createTask(task: NightShiftTask): Promise<ProviderTaskHandle> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(`${endpoint}/interactions`, {
      method: 'POST',
      headers: this.buildAuthHeaders(),
      body: JSON.stringify({
        taskId: task.taskId,
        model: task.modelId,
        input: task.prompt,
        background: true,
        store: true,
        maxRuntimeMinutes: task.budgetLimits.maxRuntimeMinutes,
        permissionProfile: task.permissionProfile,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini server proxy rejected task creation (HTTP ${resp.status}).`);
    }
    const data = (await resp.json()) as { id?: string; environment_id?: string; status?: string };
    if (!data.id) {
      throw new Error('Gemini server proxy did not return a valid interaction ID.');
    }
    return {
      externalId: data.id,
      providerId: this.providerId,
      modelId: task.modelId,
      environmentId: data.environment_id,
      state: mapGeminiStatus(data.status),
      createdAt: Date.now(),
      honestyNote: 'Backed by configured HTTPS server proxy invoking Gemini Interactions API (`background: true`).',
    };
  }

  async startTask(handle: ProviderTaskHandle): Promise<ProviderTaskHandle> {
    // Interactions API starts immediately on create({ background: true }); refresh state honestly.
    return this.getTaskStatus(handle.externalId, 'current');
  }

  async getTaskStatus(externalId: string, ownerUserId: string): Promise<ProviderTaskHandle> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(
      `${endpoint}/interactions/${encodeURIComponent(externalId)}?userId=${encodeURIComponent(ownerUserId)}`,
      { method: 'GET', headers: this.buildAuthHeaders() }
    );
    if (!resp.ok) {
      throw new Error(`Failed to fetch Gemini interaction status (HTTP ${resp.status}).`);
    }
    const data = (await resp.json()) as { id?: string; model?: string; environment_id?: string; status?: string };
    return {
      externalId: data.id || externalId,
      providerId: this.providerId,
      modelId: data.model || 'gemini-helium',
      environmentId: data.environment_id,
      state: mapGeminiStatus(data.status),
      createdAt: Date.now(),
      honestyNote: 'Status fetched directly from configured Gemini server proxy.',
    };
  }

  async continueTask(
    externalId: string,
    ownerUserId: string,
    instruction: string,
    checkpoint?: NightShiftCheckpoint
  ): Promise<ProviderTaskHandle> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(`${endpoint}/interactions`, {
      method: 'POST',
      headers: this.buildAuthHeaders(),
      body: JSON.stringify({
        ownerUserId,
        previous_interaction_id: externalId,
        environment: checkpoint?.environmentId,
        input: checkpoint?.smartHandoffText
          ? `${instruction}\n\n${checkpoint.smartHandoffText}`
          : instruction,
        background: true,
        store: true,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini task continuation failed (HTTP ${resp.status}).`);
    }
    const data = (await resp.json()) as { id?: string; model?: string; environment_id?: string; status?: string };
    return {
      externalId: data.id || externalId,
      providerId: this.providerId,
      modelId: data.model || 'gemini-helium',
      environmentId: data.environment_id ?? checkpoint?.environmentId,
      state: mapGeminiStatus(data.status),
      createdAt: Date.now(),
      honestyNote: 'Continued using `previous_interaction_id` and secret-redacted checkpoint context.',
    };
  }

  async cancelTask(externalId: string, ownerUserId: string): Promise<{ cancelled: boolean; message: string }> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(
      `${endpoint}/interactions/${encodeURIComponent(externalId)}/cancel`,
      {
        method: 'POST',
        headers: this.buildAuthHeaders(),
        body: JSON.stringify({ ownerUserId }),
      }
    );
    if (!resp.ok) {
      return { cancelled: false, message: `Cancel request failed (HTTP ${resp.status}).` };
    }
    return { cancelled: true, message: 'Cancellation requested via Gemini Interactions API cancel endpoint.' };
  }

  async retrieveResult(
    externalId: string,
    ownerUserId: string
  ): Promise<{ summary: string; rawOutput: string; filesAccessed: string[]; filesModified: string[]; verified: boolean }> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(
      `${endpoint}/interactions/${encodeURIComponent(externalId)}/result?userId=${encodeURIComponent(ownerUserId)}`,
      { method: 'GET', headers: this.buildAuthHeaders() }
    );
    if (!resp.ok) {
      throw new Error(`Failed to retrieve Gemini interaction result (HTTP ${resp.status}).`);
    }
    const data = (await resp.json()) as {
      summary?: string;
      rawOutput?: string;
      filesAccessed?: string[];
      filesModified?: string[];
    };
    return {
      summary: data.summary || '',
      rawOutput: data.rawOutput || '',
      filesAccessed: Array.isArray(data.filesAccessed) ? data.filesAccessed : [],
      filesModified: Array.isArray(data.filesModified) ? data.filesModified : [],
      // Never trust model-reported completion; engine runs independent verification separately.
      verified: false,
    };
  }

  async retrieveArtifacts(): Promise<NightShiftArtifact[]> {
    // Environment file downloads require explicit user action and sandbox download endpoint.
    return [];
  }

  async getUsage(externalId: string, ownerUserId: string): Promise<ProviderUsageReport> {
    const endpoint = this.assertEndpoint();
    const resp = await this.fetchImpl(
      `${endpoint}/interactions/${encodeURIComponent(externalId)}/usage?userId=${encodeURIComponent(ownerUserId)}`,
      { method: 'GET', headers: this.buildAuthHeaders() }
    );
    if (!resp.ok) {
      return {
        providerId: this.providerId,
        modelId: 'gemini-helium',
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        usageSource: 'unknown',
        estimatedCostUsd: null,
        actualBilledCostUsd: null,
        costSource: 'unknown',
      };
    }
    const data = (await resp.json()) as {
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    const hasTokens = typeof data.inputTokens === 'number' || typeof data.totalTokens === 'number';
    return {
      providerId: this.providerId,
      modelId: data.model || 'gemini-helium',
      inputTokens: typeof data.inputTokens === 'number' ? data.inputTokens : null,
      outputTokens: typeof data.outputTokens === 'number' ? data.outputTokens : null,
      totalTokens: typeof data.totalTokens === 'number' ? data.totalTokens : null,
      usageSource: hasTokens ? 'actual' : 'unknown',
      estimatedCostUsd: null,
      actualBilledCostUsd: null, // Gemini API does not return exact billed USD per interaction.
      costSource: 'unknown',
    };
  }
}

function mapGeminiStatus(
  status?: string
): 'queued' | 'in_progress' | 'requires_action' | 'completed' | 'failed' | 'cancelled' {
  switch ((status || '').toLowerCase()) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'requires_action':
      return 'requires_action';
    case 'queued':
    case 'pending':
      return 'queued';
    default:
      return 'in_progress';
  }
}

/**
 * Mode B desktop-only honest provider adapter.
 * Never claims execution survives computer shutdown or runs on Android PWA.
 */
export class LocalCompanionNightShiftProvider implements BackgroundAgentProvider {
  readonly providerId = 'local_companion';
  readonly displayName = 'Local Companion (Desktop Mode B)';

  getCapabilityEntry(): ProviderCapabilityEntry {
    return NIGHT_SHIFT_PROVIDER_CAPABILITY_MATRIX.find((e) => e.providerId === this.providerId)!;
  }

  async validateProviderCapabilities(): Promise<ProviderValidationResult> {
    return {
      ready: false,
      configured: false,
      supportedFeatures: ['Approved local browser/file reads while desktop stays awake'],
      unsupportedFeatures: [
        'Overnight execution after desktop sleep/shutdown',
        'Android PWA desktop companion execution',
      ],
      missingRequirements: ['Start and pair optional Local Companion on Windows/macOS/Linux (`127.0.0.1:47821`).'],
      connectionState: 'disconnected',
      message: 'Local Companion is offline. Mode B tasks pause honestly whenever the computer sleeps or closes.',
    };
  }

  async createTask(): Promise<ProviderTaskHandle> {
    throw new Error('Local Companion is offline. Start and pair the desktop companion before executing Mode B tasks.');
  }
  async startTask(): Promise<ProviderTaskHandle> {
    throw new Error('Local Companion is offline.');
  }
  async getTaskStatus(): Promise<ProviderTaskHandle> {
    throw new Error('Local Companion is offline.');
  }
  async continueTask(): Promise<ProviderTaskHandle> {
    throw new Error('Local Companion is offline.');
  }
  async cancelTask(): Promise<{ cancelled: boolean; message: string }> {
    return { cancelled: false, message: 'Local Companion is offline; local task state marked cancelled.' };
  }
  async retrieveResult(): Promise<{ summary: string; rawOutput: string; filesAccessed: string[]; filesModified: string[]; verified: boolean }> {
    throw new Error('Local Companion is offline.');
  }
  async retrieveArtifacts(): Promise<NightShiftArtifact[]> {
    return [];
  }
  async getUsage(): Promise<ProviderUsageReport> {
    return {
      providerId: this.providerId,
      modelId: 'local_companion',
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      usageSource: 'unknown',
      estimatedCostUsd: null,
      actualBilledCostUsd: null,
      costSource: 'unknown',
    };
  }
}

export class NightShiftProviderRegistry {
  private readonly providers = new Map<string, BackgroundAgentProvider>();

  register(provider: BackgroundAgentProvider): void {
    this.providers.set(provider.providerId, provider);
  }

  get(providerId: string): BackgroundAgentProvider | undefined {
    return this.providers.get(providerId);
  }

  list(): BackgroundAgentProvider[] {
    return Array.from(this.providers.values());
  }

  listCapabilityMatrix(): ProviderCapabilityEntry[] {
    return NIGHT_SHIFT_PROVIDER_CAPABILITY_MATRIX.map((entry) => {
      const live = this.providers.get(entry.providerId);
      return live ? live.getCapabilityEntry() : entry;
    });
  }
}

export function createDefaultNightShiftProviderRegistry(
  geminiOptions?: GeminiProviderOptions
): NightShiftProviderRegistry {
  const registry = new NightShiftProviderRegistry();
  registry.register(new GeminiBackgroundAgentProvider(geminiOptions));
  registry.register(new LocalCompanionNightShiftProvider());
  return registry;
}

export const defaultNightShiftProviderRegistry = createDefaultNightShiftProviderRegistry();
