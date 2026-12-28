import 'fake-indexeddb/auto';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { StorageService, resetStorageStateForTests } from '../db/storage';
import {
  DEFAULT_CONTEXT_THRESHOLDS,
  evaluateContextUsage,
  estimateTokensFromText,
  generateLocalConversationSummary,
  listGuardianSessions,
  loadGuardianSession,
  loadThresholdConfig,
  normalizeThresholds,
  redactSensitiveSecrets,
  resetGuardianMemoryForTests,
  saveGuardianSession,
  saveThresholdConfig,
} from '../services/guardian/contextGuardian';
import { lookupModelContextCapacity } from '../services/guardian/contextModelRegistry';
import {
  buildSmartHandoffPackage,
  formatHandoffForNewChat,
  parseAndRestoreHandoff,
} from '../services/guardian/smartHandoff';
import { BROWSER_EXTENSION_FEASIBILITY } from '../services/guardian/extensionFeasibility';
import { PermissionEngine } from '../services/agent/permissionEngine';
import { PermissionDecisionOutcome, CapabilityAccessMode } from '../services/agent/permissionTypes';
import { RiskLevel } from '../services/agent/contracts';
import { TaskStoreService } from '../services/agent/taskStore';
import { AgentAuditLog } from '../services/agent/agentAuditLog';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('Phase 3–7: Standalone AI Assistant, Context Guardian & Smart Handoff', () => {
  let mockLocalStorage: Storage;
  let mockSessionStorage: Storage;

  beforeEach(async () => {
    resetStorageStateForTests();
    resetGuardianMemoryForTests();
    mockLocalStorage = createMemoryStorage();
    mockSessionStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: mockLocalStorage,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mockSessionStorage,
      configurable: true,
    });
    await StorageService.ensureInitialized();
  });

  afterEach(() => {
    resetGuardianMemoryForTests();
  });

  it('honestly marks ChatGPT browser & external host sessions without telemetry as Unknown', () => {
    const snap = evaluateContextUsage({
      modelId: 'chatgpt-browser-session',
      hostId: 'chatgpt',
      reportedUsage: null,
      messages: [],
      transcriptExcerpt: '',
    });

    expect(snap.source).toBe('unknown');
    expect(snap.sourceLabel).toBe('Unknown');
    expect(snap.usedTokens).toBeNull();
    expect(snap.remainingTokens).toBeNull();
    expect(snap.utilizationPercent).toBeNull();
    expect(snap.alertLevel).toBe('unknown');
    expect(snap.honestyNote).toContain('did not expose context token usage');
  });

  it('estimates tokens locally from accessible text and labels them Estimated', () => {
    const sample = 'Novel Agent validates local permissions before invoking any MCP tool call.';
    const estimated = estimateTokensFromText(sample);
    expect(estimated).toBeGreaterThan(8);
    expect(estimateTokensFromText('   ')).toBe(0);

    const snap = evaluateContextUsage({
      modelId: 'gpt-4o',
      hostId: 'chatgpt',
      messages: [{ role: 'user', content: sample }],
    });

    expect(snap.source).toBe('estimated');
    expect(snap.sourceLabel).toBe('Estimated');
    expect(snap.usedTokens).toBeGreaterThan(0);
    expect(snap.capacity.contextWindowTokens).toBe(128_000);
    expect(snap.remainingTokens).toBe(128_000 - (snap.usedTokens ?? 0));
    expect(snap.alertLevel).toBe('nominal');
  });

  it('prefers host-reported usage metadata over text estimation and labels Reported by Host', () => {
    const snap = evaluateContextUsage({
      modelId: 'claude-sonnet-4-20250514',
      hostId: 'claude',
      reportedUsage: {
        inputTokens: 150_000,
        outputTokens: 25_000,
        reportedBy: 'Anthropic API',
      },
      messages: [{ role: 'user', content: 'Tiny prompt' }],
    });

    expect(snap.source).toBe('reported_by_host');
    expect(snap.sourceLabel).toBe('Reported by Host');
    expect(snap.inputTokens).toBe(150_000);
    expect(snap.outputTokens).toBe(25_000);
    expect(snap.usedTokens).toBe(175_000);
    expect(snap.remainingTokens).toBe(25_000);
    expect(snap.utilizationPercent).toBe(87.5);
    expect(snap.alertLevel).toBe('warning_85');
  });

  it('handles unrecognized custom models honestly without inventing context capacity', () => {
    const unknownModel = lookupModelContextCapacity('my-private-custom-model-v9');
    expect(unknownModel.capacityKnown).toBe(false);
    expect(unknownModel.contextWindowTokens).toBeNull();

    const snap = evaluateContextUsage({
      modelId: 'my-private-custom-model-v9',
      reportedUsage: { inputTokens: 1200, outputTokens: 300 },
    });
    expect(snap.sourceLabel).toBe('Reported by Host');
    expect(snap.usedTokens).toBe(1500);
    expect(snap.remainingTokens).toBeNull();
    expect(snap.utilizationPercent).toBeNull();
    expect(snap.alertLevel).toBe('unknown');
  });

  it('enforces configurable 70% / 85% / 95% warning thresholds and persists preferences safely', () => {
    expect(DEFAULT_CONTEXT_THRESHOLDS).toEqual({ advisory: 70, warning: 85, critical: 95 });

    const snap70 = evaluateContextUsage({
      modelId: 'gpt-4o',
      reportedUsage: { totalTokens: 90_000 }, // 70.3%
    });
    expect(snap70.alertLevel).toBe('advisory_70');

    const snap95 = evaluateContextUsage({
      modelId: 'gpt-4o',
      reportedUsage: { totalTokens: 122_000 }, // 95.3%
    });
    expect(snap95.alertLevel).toBe('critical_95');

    const customSaved = saveThresholdConfig({ advisory: 60, warning: 75, critical: 90 });
    expect(customSaved).toEqual({ advisory: 60, warning: 75, critical: 90 });
    expect(loadThresholdConfig()).toEqual({ advisory: 60, warning: 75, critical: 90 });

    // Clamping invariants preserve strict advisory < warning < critical order
    expect(normalizeThresholds({ advisory: 88, warning: 50, critical: 40 })).toEqual({
      advisory: 88,
      warning: 89,
      critical: 90,
    });
  });

  it('generates local conversation summaries and scrubs API keys/tokens automatically', () => {
    const fakeGemini = 'AIzaSyDummySecretValueForRedactionCheck12345';
    const fakeGh = 'ghp_1234567890abcdefghijklmnop';

    const summary = generateLocalConversationSummary({
      objective: `Verify OAuth using key ${fakeGemini}`,
      completedWork: [`Rotated token ${fakeGh}`],
      pendingTasks: ['Deploy staging worker after owner review'],
      decisions: ['Keep ENABLE_REMOTE_WRITES=false'],
      constraints: ['Never push to main'],
      messages: [
        { role: 'user', content: `Please inspect ${fakeGemini} safely` },
        { role: 'assistant', content: 'Completed local permission inspection without outbound network calls.' },
      ],
    });

    expect(summary).toContain('Objective:');
    expect(summary).toContain('Pending (1):');
    expect(summary).not.toContain(fakeGemini);
    expect(summary).not.toContain(fakeGh);
    expect(summary).toContain('[REDACTED_GEMINI_KEY]');
    expect(summary).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(redactSensitiveSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')).toContain(
      'Bearer [REDACTED_TOKEN]'
    );
  });

  it('builds portable Smart Handoff packages, redacts secrets, and restores cleanly from JSON and Markdown', () => {
    const fakeOpenAi = 'sk-proj-fakeSecretKeyShouldBeScrubbed999999';
    const ctxSnap = evaluateContextUsage({
      modelId: 'gemini-2.5-pro',
      hostId: 'gemini_cli_api',
      reportedUsage: { inputTokens: 80_000, outputTokens: 12_000, reportedBy: 'Gemini API' },
    });

    const pkg = buildSmartHandoffPackage({
      projectName: 'Novel Agent',
      branch: 'feat/standalone-assistant-context-guardian',
      baseCommit: '7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9',
      headCommit: 'local-head-sha',
      currentObjective: `Complete standalone UI without leaking ${fakeOpenAi}`,
      completedWork: ['Built Context Guardian', 'Added Smart Handoff'],
      pendingTasks: ['Verify Playwright suite'],
      importantDecisions: ['Keep browser extension optional'],
      protectedFiles: ['worker/mcpWorker.ts', 'wrangler.jsonc', 'package.json', 'bun.lock'],
      userConstraints: ['Zero direct push to main'],
      testSummary: '29 Vitest suites passing',
      passedChecks: ['vitest', 'vite build'],
      nextRecommendedAction: 'Run QA quick checks and review diff.',
      contextSnapshot: ctxSnap,
    });

    const serializedJson = JSON.stringify(pkg);
    const markdownBrief = formatHandoffForNewChat(pkg);

    expect(serializedJson).not.toContain(fakeOpenAi);
    expect(markdownBrief).not.toContain(fakeOpenAi);
    expect(markdownBrief).toContain('# SMART HANDOFF');
    expect(markdownBrief).toContain('worker/mcpWorker.ts');
    expect(markdownBrief).toContain('Reported by Host');

    const restoredFromJson = parseAndRestoreHandoff(serializedJson);
    expect(restoredFromJson.currentObjective).toContain('[REDACTED_API_KEY]');
    expect(restoredFromJson.protectedFiles).toContain('wrangler.jsonc');

    const restoredFromMarkdown = parseAndRestoreHandoff(markdownBrief);
    expect(restoredFromMarkdown.projectIdentity.name).toBe('Novel Agent');
    expect(restoredFromMarkdown.gitState.branch).toBe('feat/standalone-assistant-context-guardian');
    expect(restoredFromMarkdown.completedWork).toEqual(['Built Context Guardian', 'Added Smart Handoff']);
    expect(restoredFromMarkdown.pendingTasks).toEqual(['Verify Playwright suite']);
    expect(restoredFromMarkdown.protectedFiles).toContain('package.json');
  });

  it('persists Context Guardian sessions locally in IndexedDB cleanly for cross-session continuation', async () => {
    const fakeKey = 'AIzaSyShouldNeverBeStoredInIndexedDB99887766';
    const saved = await saveGuardianSession({
      sessionId: 'sess_guardian_test_1',
      projectId: 'novel_agent_main',
      projectTitle: 'Novel Agent',
      hostId: 'chatgpt',
      modelId: 'gpt-4o',
      objective: 'Test IndexedDB project continuity',
      completedWork: ['Phase 1 audit'],
      pendingTasks: ['Stage D1 deployment verification'],
      decisions: ['RAM-only keys'],
      constraints: ['No push to main'],
      protectedFiles: ['worker/mcpWorker.ts'],
      messages: [{ role: 'user', content: `Keep key ${fakeKey} redacted` }],
      reportedUsage: null,
      transcriptExcerpt: '',
      summary: 'Test summary',
      updatedAt: 1700000005000,
    });

    expect(saved.messages[0].content).not.toContain(fakeKey);
    const loaded = await loadGuardianSession('sess_guardian_test_1');
    expect(loaded).not.toBeNull();
    expect(loaded?.objective).toBe('Test IndexedDB project continuity');
    expect(loaded?.messages[0].content).toContain('[REDACTED_GEMINI_KEY]');

    const all = await listGuardianSessions();
    expect(all.some((s) => s.sessionId === 'sess_guardian_test_1')).toBe(true);
  });

  it('keeps BYOK API keys strictly in RAM and never leaks them to localStorage or sessionStorage', () => {
    const testSecret = 'sk-proj-ramOnlyTestSecretKey987654321';
    StorageService.setProviderApiKey('openai', testSecret);
    expect(StorageService.getProviderApiKey('openai')).toBe(testSecret);

    expect(JSON.stringify(mockLocalStorage)).not.toContain(testSecret);
    expect(JSON.stringify(mockSessionStorage)).not.toContain(testSecret);
    for (let i = 0; i < mockLocalStorage.length; i++) {
      const k = mockLocalStorage.key(i);
      if (k) {
        expect(mockLocalStorage.getItem(k)).not.toContain(testSecret);
      }
    }
  });

  it('enforces fail-closed PermissionEngine approval gates for sensitive writes', async () => {
    const audit = new AgentAuditLog({ store: TaskStoreService });
    const engine = new PermissionEngine({ store: TaskStoreService, audit });

    const evalRes = await engine.evaluatePermission({
      userId: 'local_user_isolated_test',
      clientId: 'standalone_assistant_ui',
      connectorId: 'github.rest',
      capabilityId: 'github.repo.update_file',
      action: 'update_file',
      accessMode: CapabilityAccessMode.Write,
      resource: 'tmjain13/Novel-agent-',
      requestedRiskLevel: RiskLevel.High,
      reversible: false,
    });

    expect(evalRes.decision).toBe(PermissionDecisionOutcome.ApprovalRequired);
  });

  it('documents browser extension feasibility honestly without installing or requiring an extension', () => {
    expect(BROWSER_EXTENSION_FEASIBILITY.status).toBe('investigated_not_built');
    expect(BROWSER_EXTENSION_FEASIBILITY.pwaIndependence).toContain('100% independently');
    expect(BROWSER_EXTENSION_FEASIBILITY.browserPermissions.explicitlyForbidden).toContain('<all_urls> broad host access');
  });
});
