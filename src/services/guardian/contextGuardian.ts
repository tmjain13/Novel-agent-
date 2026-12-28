import { lookupModelContextCapacity, ModelContextCapacity } from './contextModelRegistry';

export type ContextUsageSource = 'reported_by_host' | 'estimated' | 'unknown';

export type ContextAlertLevel = 'nominal' | 'advisory_70' | 'warning_85' | 'critical_95' | 'unknown';

export interface ContextThresholdConfig {
  advisory: number;
  warning: number;
  critical: number;
}

export const DEFAULT_CONTEXT_THRESHOLDS: ContextThresholdConfig = {
  advisory: 70,
  warning: 85,
  critical: 95,
};

export interface HostReportedUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reportedBy?: string;
}

export interface ContextUsageSnapshot {
  modelId: string;
  capacity: ModelContextCapacity;
  source: ContextUsageSource;
  sourceLabel: 'Reported by Host' | 'Estimated' | 'Unknown';
  usedTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  remainingTokens: number | null;
  utilizationPercent: number | null;
  alertLevel: ContextAlertLevel;
  thresholds: ContextThresholdConfig;
  honestyNote: string;
  measuredAt: number;
}

export interface GuardianMessageInput {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp?: number;
}

export interface GuardianSessionState {
  sessionId: string;
  projectId: string;
  projectTitle: string;
  hostId: string;
  modelId: string;
  objective: string;
  completedWork: string[];
  pendingTasks: string[];
  decisions: string[];
  constraints: string[];
  protectedFiles: string[];
  messages: GuardianMessageInput[];
  reportedUsage: HostReportedUsage | null;
  transcriptExcerpt: string;
  summary: string;
  updatedAt: number;
}

const PREFS_STORAGE_KEY = 'novel_agent_context_guardian_prefs';
const DB_NAME = 'novel_agent_context_guardian_db';
const DB_VERSION = 1;
const SESSIONS_STORE = 'sessions';
const HANDOFFS_STORE = 'handoffs';

const memorySessions = new Map<string, GuardianSessionState>();
const memoryHandoffs = new Map<string, unknown>();

/**
 * Redacts API keys, PATs, and Bearer tokens before storing or exporting context state.
 */
export function redactSensitiveSecrets(input: string): string {
  return String(input || '')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/sk-or-v1-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_OPENROUTER_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/gsk_[0-9A-Za-z\-_]{16,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/ghp_[0-9A-Za-z]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/github_pat_[0-9A-Za-z_]{16,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/Bearer\s+[0-9A-Za-z\-_.]{12,}/gi, 'Bearer [REDACTED_TOKEN]');
}

export function normalizeThresholds(input?: Partial<ContextThresholdConfig>): ContextThresholdConfig {
  const advisory = Math.min(90, Math.max(10, Math.round(input?.advisory ?? DEFAULT_CONTEXT_THRESHOLDS.advisory)));
  const warning = Math.min(96, Math.max(advisory + 1, Math.round(input?.warning ?? DEFAULT_CONTEXT_THRESHOLDS.warning)));
  const critical = Math.min(99, Math.max(warning + 1, Math.round(input?.critical ?? DEFAULT_CONTEXT_THRESHOLDS.critical)));
  return { advisory, warning, critical };
}

export function loadThresholdConfig(): ContextThresholdConfig {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_CONTEXT_THRESHOLDS };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONTEXT_THRESHOLDS };
    return normalizeThresholds(JSON.parse(raw) as Partial<ContextThresholdConfig>);
  } catch {
    return { ...DEFAULT_CONTEXT_THRESHOLDS };
  }
}

export function saveThresholdConfig(config: Partial<ContextThresholdConfig>): ContextThresholdConfig {
  const normalized = normalizeThresholds(config);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
  return normalized;
}

/**
 * Deterministic client-side token estimator for plain prose + code (~3.8 chars/token).
 * Clearly labelled "Estimated" in every UI and report — never presented as host-exact telemetry.
 */
export function estimateTokensFromText(text: string): number {
  const clean = text.trim();
  if (!clean) return 0;
  const charEstimate = Math.ceil(clean.length / 3.8);
  const words = clean.split(/\s+/).filter(Boolean).length;
  const wordEstimate = Math.ceil(words * 1.33);
  return Math.max(1, Math.round((charEstimate + wordEstimate) / 2));
}

export function formatUsageSourceLabel(source: ContextUsageSource): 'Reported by Host' | 'Estimated' | 'Unknown' {
  if (source === 'reported_by_host') return 'Reported by Host';
  if (source === 'estimated') return 'Estimated';
  return 'Unknown';
}

export function evaluateContextUsage(options: {
  modelId: string;
  hostId?: string | null;
  customCapacityTokens?: number | null;
  reportedUsage?: HostReportedUsage | null;
  messages?: GuardianMessageInput[];
  transcriptExcerpt?: string;
  thresholds?: Partial<ContextThresholdConfig>;
  now?: number;
}): ContextUsageSnapshot {
  const thresholds = normalizeThresholds(options.thresholds);
  const capacity = lookupModelContextCapacity(options.modelId, options.hostId, options.customCapacityTokens);
  const now = options.now ?? Date.now();

  const rep = options.reportedUsage;
  const hasReportedTotal = typeof rep?.totalTokens === 'number' && Number.isFinite(rep.totalTokens) && rep.totalTokens >= 0;
  const hasReportedSplit =
    (typeof rep?.inputTokens === 'number' && Number.isFinite(rep.inputTokens) && rep.inputTokens >= 0) ||
    (typeof rep?.outputTokens === 'number' && Number.isFinite(rep.outputTokens) && rep.outputTokens >= 0);

  let source: ContextUsageSource = 'unknown';
  let usedTokens: number | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let honestyNote =
    'Host did not expose context token usage. Paste a conversation transcript or enter host-reported usage to inspect context load.';

  if (hasReportedTotal || hasReportedSplit) {
    source = 'reported_by_host';
    inputTokens = typeof rep?.inputTokens === 'number' && rep.inputTokens >= 0 ? Math.round(rep.inputTokens) : null;
    outputTokens = typeof rep?.outputTokens === 'number' && rep.outputTokens >= 0 ? Math.round(rep.outputTokens) : null;
    usedTokens = hasReportedTotal
      ? Math.round(rep!.totalTokens!)
      : Math.round((inputTokens ?? 0) + (outputTokens ?? 0));
    honestyNote = `Exact token count reported by ${rep?.reportedBy || options.hostId || 'host metadata'}.`;
  } else {
    const messageText = (options.messages ?? [])
      .map((m) => `${m.role}: ${m.content}`)
      .join('\n')
      .trim();
    const excerpt = (options.transcriptExcerpt ?? '').trim();
    const combined = [messageText, excerpt].filter(Boolean).join('\n\n').trim();

    if (combined.length > 0) {
      source = 'estimated';
      usedTokens = estimateTokensFromText(combined);
      honestyNote =
        'Local approximation from accessible conversation/transcript text (~3.8 chars/token). Hidden host system prompts and tool schemas are excluded.';
    }
  }

  const windowTokens = capacity.contextWindowTokens;
  let remainingTokens: number | null = null;
  let utilizationPercent: number | null = null;
  let alertLevel: ContextAlertLevel = 'unknown';

  if (usedTokens !== null && windowTokens !== null && windowTokens > 0) {
    remainingTokens = Math.max(0, windowTokens - usedTokens);
    utilizationPercent = Math.min(100, Number(((usedTokens / windowTokens) * 100).toFixed(1)));
    if (utilizationPercent >= thresholds.critical) {
      alertLevel = 'critical_95';
    } else if (utilizationPercent >= thresholds.warning) {
      alertLevel = 'warning_85';
    } else if (utilizationPercent >= thresholds.advisory) {
      alertLevel = 'advisory_70';
    } else {
      alertLevel = 'nominal';
    }
  }

  return {
    modelId: capacity.modelId,
    capacity,
    source,
    sourceLabel: formatUsageSourceLabel(source),
    usedTokens,
    inputTokens,
    outputTokens,
    remainingTokens,
    utilizationPercent,
    alertLevel,
    thresholds,
    honestyNote,
    measuredAt: now,
  };
}

/**
 * Generates a compact, deterministic local conversation summary without paid AI calls.
 */
export function generateLocalConversationSummary(input: {
  objective?: string;
  messages?: GuardianMessageInput[];
  transcriptExcerpt?: string;
  completedWork?: string[];
  pendingTasks?: string[];
  decisions?: string[];
  constraints?: string[];
}): string {
  const safeObjective = redactSensitiveSecrets((input.objective ?? '').trim());
  const messages = (input.messages ?? []).filter((m) => m.content.trim().length > 0);
  const recentUsers = messages
    .filter((m) => m.role === 'user')
    .slice(-3)
    .map((m) => redactSensitiveSecrets(m.content.trim().replace(/\s+/g, ' ').slice(0, 180)));
  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant');

  const lines: string[] = [];
  if (safeObjective) {
    lines.push(`Objective: ${safeObjective}`);
  } else if (recentUsers[0]) {
    lines.push(`Primary Request: ${recentUsers[0]}`);
  }

  if (input.completedWork && input.completedWork.length > 0) {
    lines.push(`Completed (${input.completedWork.length}): ${input.completedWork.slice(0, 5).map(redactSensitiveSecrets).join('; ')}`);
  }
  if (input.pendingTasks && input.pendingTasks.length > 0) {
    lines.push(`Pending (${input.pendingTasks.length}): ${input.pendingTasks.slice(0, 5).map(redactSensitiveSecrets).join('; ')}`);
  }
  if (input.decisions && input.decisions.length > 0) {
    lines.push(`Key Decisions: ${input.decisions.slice(0, 4).map(redactSensitiveSecrets).join('; ')}`);
  }
  if (input.constraints && input.constraints.length > 0) {
    lines.push(`Constraints: ${input.constraints.slice(0, 4).map(redactSensitiveSecrets).join('; ')}`);
  }

  if (recentUsers.length > 0) {
    lines.push(`Recent Prompts: ${recentUsers.join(' | ')}`);
  }
  if (lastAssistant) {
    const snippet = redactSensitiveSecrets(lastAssistant.content.trim().replace(/\s+/g, ' ').slice(0, 220));
    lines.push(`Latest Assistant Output: ${snippet}${lastAssistant.content.length > 220 ? '…' : ''}`);
  } else if (input.transcriptExcerpt?.trim()) {
    const cleanTranscript = redactSensitiveSecrets(input.transcriptExcerpt.trim().replace(/\s+/g, ' ').slice(0, 240));
    lines.push(`Transcript Excerpt: ${cleanTranscript}${input.transcriptExcerpt.trim().length > 240 ? '…' : ''}`);
  }

  if (lines.length === 0) {
    return 'No conversation messages or project milestones recorded yet.';
  }
  return lines.join('\n');
}

function sanitizeSessionForStorage(session: GuardianSessionState): GuardianSessionState {
  return {
    ...session,
    objective: redactSensitiveSecrets(session.objective),
    completedWork: session.completedWork.map(redactSensitiveSecrets),
    pendingTasks: session.pendingTasks.map(redactSensitiveSecrets),
    decisions: session.decisions.map(redactSensitiveSecrets),
    constraints: session.constraints.map(redactSensitiveSecrets),
    protectedFiles: session.protectedFiles.map(redactSensitiveSecrets),
    transcriptExcerpt: redactSensitiveSecrets(session.transcriptExcerpt),
    summary: redactSensitiveSecrets(session.summary),
    messages: session.messages.map((m) => ({
      ...m,
      content: redactSensitiveSecrets(m.content),
    })),
    updatedAt: session.updatedAt || Date.now(),
  };
}

function openGuardianDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
          db.createObjectStore(SESSIONS_STORE, { keyPath: 'sessionId' });
        }
        if (!db.objectStoreNames.contains(HANDOFFS_STORE)) {
          db.createObjectStore(HANDOFFS_STORE, { keyPath: 'handoffId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveGuardianSession(session: GuardianSessionState): Promise<GuardianSessionState> {
  const sanitized = sanitizeSessionForStorage(session);
  memorySessions.set(sanitized.sessionId, sanitized);
  const db = await openGuardianDb();
  if (!db) return sanitized;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SESSIONS_STORE, 'readwrite');
      tx.objectStore(SESSIONS_STORE).put(sanitized);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return sanitized;
}

export async function loadGuardianSession(sessionId: string): Promise<GuardianSessionState | null> {
  const db = await openGuardianDb();
  if (!db) {
    return memorySessions.get(sessionId) ?? null;
  }
  try {
    const rec = await new Promise<GuardianSessionState | null>((resolve) => {
      const tx = db.transaction(SESSIONS_STORE, 'readonly');
      const req = tx.objectStore(SESSIONS_STORE).get(sessionId);
      req.onsuccess = () => resolve((req.result as GuardianSessionState | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
    return rec ?? memorySessions.get(sessionId) ?? null;
  } finally {
    db.close();
  }
}

export async function listGuardianSessions(): Promise<GuardianSessionState[]> {
  const db = await openGuardianDb();
  if (!db) {
    return Array.from(memorySessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  try {
    const rows = await new Promise<GuardianSessionState[]>((resolve) => {
      const tx = db.transaction(SESSIONS_STORE, 'readonly');
      const req = tx.objectStore(SESSIONS_STORE).getAll();
      req.onsuccess = () => resolve((req.result as GuardianSessionState[]) ?? []);
      req.onerror = () => resolve([]);
    });
    if (rows.length === 0 && memorySessions.size > 0) {
      return Array.from(memorySessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  } finally {
    db.close();
  }
}

export async function saveHandoffSnapshot(handoffId: string, payload: unknown): Promise<void> {
  memoryHandoffs.set(handoffId, payload);
  const db = await openGuardianDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HANDOFFS_STORE, 'readwrite');
      tx.objectStore(HANDOFFS_STORE).put({ handoffId, payload, savedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function resetGuardianMemoryForTests(): void {
  memorySessions.clear();
  memoryHandoffs.clear();
}
