import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Download,
  FileText,
  HelpCircle,
  History,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import { copyTextSafely } from '../../utils/browserCapabilities';
import {
  ContextThresholdConfig,
  ContextUsageSnapshot,
  DEFAULT_CONTEXT_THRESHOLDS,
  evaluateContextUsage,
  generateLocalConversationSummary,
  GuardianMessageInput,
  GuardianSessionState,
  loadThresholdConfig,
  saveGuardianSession,
  saveHandoffSnapshot,
  saveThresholdConfig,
} from '../../services/guardian/contextGuardian';
import { MODEL_CONTEXT_CAPACITIES } from '../../services/guardian/contextModelRegistry';
import {
  buildSmartHandoffPackage,
  formatHandoffForNewChat,
  parseAndRestoreHandoff,
  SmartHandoffPackage,
} from '../../services/guardian/smartHandoff';
import { BROWSER_EXTENSION_FEASIBILITY } from '../../services/guardian/extensionFeasibility';
import { AI_HOST_COMPATIBILITY_REGISTRY } from '../../services/mcp/aiHostRegistry';

interface ContextGuardianPanelProps {
  projectName: string;
  messages: GuardianMessageInput[];
  activeHostId: string;
  activeModelId: string;
  reportedUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number; reportedBy?: string } | null;
  savedSessions: GuardianSessionState[];
  onSessionsChanged: (sessions: GuardianSessionState[]) => void;
  onRestoreSession: (session: GuardianSessionState) => void;
}

const DEFAULT_PROTECTED_FILES = [
  'worker/mcpWorker.ts',
  'wrangler.jsonc',
  'package.json',
  'bun.lock',
];

function formatNum(n: number | null): string {
  return n === null ? 'Unknown' : n.toLocaleString();
}

export const ContextGuardianPanel: React.FC<ContextGuardianPanelProps> = ({
  projectName,
  messages,
  activeHostId,
  activeModelId,
  reportedUsage,
  savedSessions,
  onSessionsChanged,
  onRestoreSession,
}) => {
  const [hostId, setHostId] = useState<string>(activeHostId || 'chatgpt');
  const [modelId, setModelId] = useState<string>(activeModelId || 'gpt-4o');
  const [customCapInput, setCustomCapInput] = useState<string>('');
  const [thresholds, setThresholds] = useState<ContextThresholdConfig>(() => loadThresholdConfig());

  // Manual host usage override (optional, clears when user clears)
  const [manualInputTokens, setManualInputTokens] = useState<string>('');
  const [manualOutputTokens, setManualOutputTokens] = useState<string>('');
  const [transcriptExcerpt, setTranscriptExcerpt] = useState<string>('');

  // Project state & handoff fields
  const [objective, setObjective] = useState<string>(
    'Maintain Novel Agent execution workspace and preserve verified task state across sessions.'
  );
  const [completedWorkText, setCompletedWorkText] = useState<string>(
    'OAuth 2.1 + Google OIDC staging isolation hardened\nStandalone AI Assistant workspace & Context Guardian initialized'
  );
  const [pendingTasksText, setPendingTasksText] = useState<string>(
    'Provision isolated Cloudflare staging D1 and Pages service binding\nVerify live ChatGPT / Gemini CLI host connections post-staging deploy'
  );
  const [decisionsText, setDecisionsText] = useState<string>(
    'Keep local-first IndexedDB state and RAM-only API keys\nKeep ENABLE_REMOTE_WRITES=false until live verification'
  );
  const [constraintsText, setConstraintsText] = useState<string>(
    'Never push directly to main or deploy production\nDo not claim ChatGPT browser context usage when unknown'
  );
  const [protectedFilesText, setProtectedFilesText] = useState<string>(DEFAULT_PROTECTED_FILES.join('\n'));
  const [gitBranch, setGitBranch] = useState<string>('feat/standalone-assistant-context-guardian');
  const [gitBaseCommit, setGitBaseCommit] = useState<string>('7c9081d08cf5cdce63cd6a4cd7d78453bd262ca9');
  const [gitHeadCommit, setGitHeadCommit] = useState<string>('local-feature-branch');
  const [testSummary, setTestSummary] = useState<string>('Local unit tests & build verification');
  const [nextAction, setNextAction] = useState<string>('Review feature diff, verify CI, and prepare PR.');

  const [generatedSummary, setGeneratedSummary] = useState<string>('');
  const [handoffPreview, setHandoffPreview] = useState<string>('');
  const [handoffJson, setHandoffJson] = useState<string>('');
  const [restoreInput, setRestoreInput] = useState<string>('');
  const [statusNotice, setStatusNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [showExtensionSpec, setShowExtensionSpec] = useState<boolean>(false);

  const effectiveReportedUsage = useMemo(() => {
    const inNum = manualInputTokens.trim() ? Number(manualInputTokens) : undefined;
    const outNum = manualOutputTokens.trim() ? Number(manualOutputTokens) : undefined;
    if (
      (inNum !== undefined && Number.isFinite(inNum) && inNum >= 0) ||
      (outNum !== undefined && Number.isFinite(outNum) && outNum >= 0)
    ) {
      return {
        inputTokens: inNum,
        outputTokens: outNum,
        totalTokens: (inNum ?? 0) + (outNum ?? 0),
        reportedBy: `${hostId} manual usage`,
      };
    }
    return reportedUsage;
  }, [manualInputTokens, manualOutputTokens, hostId, reportedUsage]);

  const customCapacityTokens = useMemo(() => {
    const parsed = Number(customCapInput);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [customCapInput]);

  const snapshot: ContextUsageSnapshot = useMemo(
    () =>
      evaluateContextUsage({
        modelId,
        hostId,
        customCapacityTokens,
        reportedUsage: effectiveReportedUsage,
        messages,
        transcriptExcerpt,
        thresholds,
      }),
    [modelId, hostId, customCapacityTokens, effectiveReportedUsage, messages, transcriptExcerpt, thresholds]
  );

  const splitLines = (raw: string): string[] =>
    raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

  const handleThresholdUpdate = (key: keyof ContextThresholdConfig, rawVal: string) => {
    const num = Number(rawVal);
    if (!Number.isFinite(num)) return;
    const saved = saveThresholdConfig({ ...thresholds, [key]: num });
    setThresholds(saved);
  };

  const handleResetThresholds = () => {
    const reset = saveThresholdConfig(DEFAULT_CONTEXT_THRESHOLDS);
    setThresholds(reset);
    setStatusNotice({ ok: true, text: 'Warning thresholds reset to 70% / 85% / 95%.' });
  };

  const handleGenerateSummary = () => {
    const summary = generateLocalConversationSummary({
      objective,
      messages,
      transcriptExcerpt,
      completedWork: splitLines(completedWorkText),
      pendingTasks: splitLines(pendingTasksText),
      decisions: splitLines(decisionsText),
      constraints: splitLines(constraintsText),
    });
    setGeneratedSummary(summary);
    setStatusNotice({ ok: true, text: 'Local conversation summary generated (zero external AI calls).' });
  };

  const buildCurrentHandoff = (): SmartHandoffPackage => {
    const summary =
      generatedSummary ||
      generateLocalConversationSummary({
        objective,
        messages,
        transcriptExcerpt,
        completedWork: splitLines(completedWorkText),
        pendingTasks: splitLines(pendingTasksText),
        decisions: splitLines(decisionsText),
        constraints: splitLines(constraintsText),
      });
    return buildSmartHandoffPackage({
      projectName: projectName || 'Novel Agent',
      repository: 'tmjain13/Novel-agent-',
      branch: gitBranch,
      baseCommit: gitBaseCommit,
      headCommit: gitHeadCommit,
      currentObjective: objective,
      completedWork: splitLines(completedWorkText),
      pendingTasks: splitLines(pendingTasksText),
      importantDecisions: splitLines(decisionsText),
      protectedFiles: splitLines(protectedFilesText),
      userConstraints: splitLines(constraintsText),
      testSummary,
      nextRecommendedAction: nextAction,
      conversationSummary: summary,
      contextSnapshot: snapshot,
    });
  };

  const handleGenerateHandoff = async () => {
    const pkg = buildCurrentHandoff();
    const formatted = formatHandoffForNewChat(pkg);
    const json = JSON.stringify(pkg, null, 2);
    setHandoffPreview(formatted);
    setHandoffJson(json);
    await saveHandoffSnapshot(pkg.handoffId, pkg);
    setStatusNotice({ ok: true, text: `Smart Handoff ${pkg.handoffId} prepared locally.` });
  };

  const handleCopyHandoff = async () => {
    const text = handoffPreview || formatHandoffForNewChat(buildCurrentHandoff());
    if (!handoffPreview) {
      setHandoffPreview(text);
    }
    const ok = await copyTextSafely(text);
    setStatusNotice({
      ok,
      text: ok
        ? 'Compact Smart Handoff copied (secrets scrubbed). Paste into your next AI session.'
        : 'Clipboard blocked by browser; copy directly from the preview box.',
    });
  };

  const handleDownloadHandoffJson = () => {
    const pkg = buildCurrentHandoff();
    const json = handoffJson || JSON.stringify(pkg, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `novel-agent-handoff-${pkg.handoffId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveSession = async () => {
    const summary =
      generatedSummary ||
      generateLocalConversationSummary({
        objective,
        messages,
        transcriptExcerpt,
        completedWork: splitLines(completedWorkText),
        pendingTasks: splitLines(pendingTasksText),
        decisions: splitLines(decisionsText),
        constraints: splitLines(constraintsText),
      });
    const record: GuardianSessionState = {
      sessionId: `gsess_${Date.now().toString(36)}`,
      projectId: projectName || 'novel-agent',
      projectTitle: projectName || 'Novel Agent',
      hostId,
      modelId,
      objective,
      completedWork: splitLines(completedWorkText),
      pendingTasks: splitLines(pendingTasksText),
      decisions: splitLines(decisionsText),
      constraints: splitLines(constraintsText),
      protectedFiles: splitLines(protectedFilesText),
      messages,
      reportedUsage: effectiveReportedUsage,
      transcriptExcerpt,
      summary,
      updatedAt: Date.now(),
    };
    const saved = await saveGuardianSession(record);
    const next = [saved, ...savedSessions.filter((s) => s.sessionId !== saved.sessionId)].slice(0, 15);
    onSessionsChanged(next);
    setStatusNotice({ ok: true, text: 'Session snapshot saved locally in IndexedDB (credentials redacted).' });
  };

  const handleRestoreFromInput = () => {
    try {
      const pkg = parseAndRestoreHandoff(restoreInput);
      setObjective(pkg.currentObjective);
      setCompletedWorkText(pkg.completedWork.join('\n'));
      setPendingTasksText(pkg.pendingTasks.join('\n'));
      setDecisionsText(pkg.importantDecisions.join('\n'));
      setProtectedFilesText(pkg.protectedFiles.join('\n'));
      setConstraintsText(pkg.userConstraints.join('\n'));
      setGitBranch(pkg.gitState.branch);
      setGitBaseCommit(pkg.gitState.baseCommit);
      setGitHeadCommit(pkg.gitState.headCommit);
      setTestSummary(pkg.testResults.summary);
      setNextAction(pkg.nextRecommendedAction);
      if (pkg.conversationSummary) setGeneratedSummary(pkg.conversationSummary);
      setHandoffPreview(formatHandoffForNewChat(pkg));
      setRestoreInput('');
      setStatusNotice({ ok: true, text: `Restored handoff ${pkg.handoffId} into active workspace.` });
    } catch (err) {
      setStatusNotice({
        ok: false,
        text: err instanceof Error ? err.message : 'Could not restore handoff package.',
      });
    }
  };

  const alertDescriptor = (() => {
    switch (snapshot.alertLevel) {
      case 'critical_95':
        return {
          label: `Critical (${snapshot.utilizationPercent}% >= ${thresholds.critical}%) — Generate Smart Handoff now`,
          cls: 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200',
        };
      case 'warning_85':
        return {
          label: `Warning (${snapshot.utilizationPercent}% >= ${thresholds.warning}%) — Prepare summary & handoff`,
          cls: 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200',
        };
      case 'advisory_70':
        return {
          label: `Advisory (${snapshot.utilizationPercent}% >= ${thresholds.advisory}%) — Context filling up`,
          cls: 'border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-200',
        };
      case 'nominal':
        return {
          label: `Nominal (${snapshot.utilizationPercent}% used)`,
          cls: 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200',
        };
      default:
        return {
          label: 'Usage Unknown — Host does not expose live token metrics directly',
          cls: 'border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300',
        };
    }
  })();

  const utilWidth = snapshot.utilizationPercent !== null ? Math.min(100, Math.max(0, snapshot.utilizationPercent)) : 0;

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl sm:text-2xl font-semibold text-zinc-900 dark:text-zinc-100">
            Universal Context Guardian
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-0.5">
            Track host-reported vs. locally estimated context usage and preserve project continuity with Smart Handoff.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleSaveSession()}
            className="min-h-[42px] px-3.5 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            Save Session
          </button>
          <button
            type="button"
            onClick={() => void handleCopyHandoff()}
            className="min-h-[42px] px-4 py-2 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 hover:opacity-90 whitespace-nowrap"
          >
            <ClipboardCopy className="w-3.5 h-3.5" />
            Copy Handoff
          </button>
        </div>
      </div>

      {statusNotice && (
        <div
          role="status"
          className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
            statusNotice.ok
              ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
              : 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200'
          }`}
        >
          {statusNotice.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{statusNotice.text}</span>
        </div>
      )}

      {/* 1. Live Usage Dashboard + Honest Source Indicator */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            <span>Context Consumption</span>
            <span aria-hidden="true" className="text-zinc-400">·</span>
            <span data-testid="context-source-label" className="font-mono-tabular text-xs text-indigo-700 dark:text-indigo-400">
              Source: {snapshot.sourceLabel}
            </span>
          </div>
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            Model: {snapshot.capacity.label}
          </span>
        </div>

        {/* 4 Tabular KPI Columns */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800">
            <div className="text-xs text-zinc-500 dark:text-zinc-400">Tokens Used</div>
            <div data-testid="guardian-used-tokens" className="font-mono-tabular text-lg font-semibold mt-1">
              {formatNum(snapshot.usedTokens)}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800">
            <div className="text-xs text-zinc-500 dark:text-zinc-400">Remaining Tokens</div>
            <div data-testid="guardian-remaining-tokens" className="font-mono-tabular text-lg font-semibold mt-1">
              {formatNum(snapshot.remainingTokens)}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800">
            <div className="text-xs text-zinc-500 dark:text-zinc-400">Model Capacity</div>
            <div className="font-mono-tabular text-lg font-semibold mt-1">
              {formatNum(snapshot.capacity.contextWindowTokens)}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800">
            <div className="text-xs text-zinc-500 dark:text-zinc-400">Utilization</div>
            <div data-testid="guardian-utilization" className="font-mono-tabular text-lg font-semibold mt-1">
              {snapshot.utilizationPercent !== null ? `${snapshot.utilizationPercent}%` : 'Unknown'}
            </div>
          </div>
        </div>

        {/* Progress Track + Alert Banner */}
        <div className="space-y-2">
          <div className="h-2.5 w-full rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden relative" aria-label="Context utilization bar">
            <div
              className={`h-full transition-all ${
                snapshot.alertLevel === 'critical_95'
                  ? 'bg-red-600'
                  : snapshot.alertLevel === 'warning_85'
                  ? 'bg-amber-600'
                  : snapshot.alertLevel === 'advisory_70'
                  ? 'bg-sky-600'
                  : 'bg-emerald-600'
              }`}
              style={{ width: `${utilWidth}%` }}
            />
          </div>
          <div className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${alertDescriptor.cls}`}>
            <HelpCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-semibold">{alertDescriptor.label}</div>
              <div>{snapshot.honestyNote}</div>
            </div>
          </div>
        </div>

        {/* Host, Model & Threshold Configuration */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          <div>
            <label htmlFor="guardian-host" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              AI Host / Surface
            </label>
            <select
              id="guardian-host"
              value={hostId}
              onChange={(e) => setHostId(e.target.value)}
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            >
              {AI_HOST_COMPATIBILITY_REGISTRY.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
              <option value="byok_api">Direct BYOK API</option>
            </select>
          </div>
          <div>
            <label htmlFor="guardian-model" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Model Capacity Profile
            </label>
            <select
              id="guardian-model"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            >
              {MODEL_CONTEXT_CAPACITIES.map((m) => (
                <option key={m.modelId} value={m.modelId}>
                  {m.label} ({m.contextWindowTokens ? m.contextWindowTokens.toLocaleString() : 'Unknown'})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="guardian-custom-cap" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Custom Capacity Override (Optional)
            </label>
            <input
              id="guardian-custom-cap"
              type="number"
              min={1024}
              value={customCapInput}
              onChange={(e) => setCustomCapInput(e.target.value)}
              placeholder="e.g. 200000"
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
            />
          </div>
        </div>

        {/* Configurable Thresholds (70 / 85 / 95) + Host Usage / Transcript Inputs */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-zinc-200 dark:border-zinc-800">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Alert Thresholds (%)
              </span>
              <button
                type="button"
                onClick={handleResetThresholds}
                className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" /> Reset 70/85/95
              </button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="thresh-advisory" className="block text-[11px] text-zinc-500 mb-1">Advisory</label>
                <input
                  id="thresh-advisory"
                  type="number"
                  min={10}
                  max={90}
                  value={thresholds.advisory}
                  onChange={(e) => handleThresholdUpdate('advisory', e.target.value)}
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="thresh-warning" className="block text-[11px] text-zinc-500 mb-1">Warning</label>
                <input
                  id="thresh-warning"
                  type="number"
                  min={15}
                  max={96}
                  value={thresholds.warning}
                  onChange={(e) => handleThresholdUpdate('warning', e.target.value)}
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="thresh-critical" className="block text-[11px] text-zinc-500 mb-1">Critical</label>
                <input
                  id="thresh-critical"
                  type="number"
                  min={20}
                  max={99}
                  value={thresholds.critical}
                  onChange={(e) => handleThresholdUpdate('critical', e.target.value)}
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <div>
                <label htmlFor="reported-in" className="block text-[11px] text-zinc-500 mb-1">
                  Host-Reported Input Tokens
                </label>
                <input
                  id="reported-in"
                  type="number"
                  min={0}
                  value={manualInputTokens}
                  onChange={(e) => setManualInputTokens(e.target.value)}
                  placeholder="Optional exact count"
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="reported-out" className="block text-[11px] text-zinc-500 mb-1">
                  Host-Reported Output Tokens
                </label>
                <input
                  id="reported-out"
                  type="number"
                  min={0}
                  value={manualOutputTokens}
                  onChange={(e) => setManualOutputTokens(e.target.value)}
                  placeholder="Optional exact count"
                  className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
                />
              </div>
            </div>
          </div>

          <div>
            <label htmlFor="guardian-transcript" className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
              External Conversation Transcript / Excerpt (Local Estimate Only)
            </label>
            <textarea
              id="guardian-transcript"
              rows={4}
              value={transcriptExcerpt}
              onChange={(e) => setTranscriptExcerpt(e.target.value)}
              placeholder="Paste conversation text from ChatGPT or another external host to estimate token load locally without uploading anywhere..."
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
        </div>
      </section>

      {/* 2. Local Summary & Project State Preservation */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">Project Continuity &amp; Smart Handoff Builder</h2>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleGenerateSummary}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Generate Local Summary
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateHandoff()}
              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold flex items-center gap-1.5"
            >
              <FileText className="w-3.5 h-3.5" /> Build Smart Handoff
            </button>
            <button
              type="button"
              onClick={handleDownloadHandoffJson}
              className="min-h-[38px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              <Download className="w-3.5 h-3.5" /> Export JSON
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="md:col-span-2">
            <label htmlFor="handoff-objective" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Current Objective
            </label>
            <input
              id="handoff-objective"
              type="text"
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
          <div>
            <label htmlFor="handoff-completed" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Completed Work (one per line)
            </label>
            <textarea
              id="handoff-completed"
              rows={3}
              value={completedWorkText}
              onChange={(e) => setCompletedWorkText(e.target.value)}
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
          <div>
            <label htmlFor="handoff-pending" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Pending Tasks (one per line)
            </label>
            <textarea
              id="handoff-pending"
              rows={3}
              value={pendingTasksText}
              onChange={(e) => setPendingTasksText(e.target.value)}
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
          <div>
            <label htmlFor="handoff-decisions" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Important Decisions (one per line)
            </label>
            <textarea
              id="handoff-decisions"
              rows={3}
              value={decisionsText}
              onChange={(e) => setDecisionsText(e.target.value)}
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
          <div>
            <label htmlFor="handoff-constraints" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              User Constraints &amp; Protected Files (one per line)
            </label>
            <textarea
              id="handoff-constraints"
              rows={3}
              value={constraintsText}
              onChange={(e) => setConstraintsText(e.target.value)}
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
          <div>
            <label htmlFor="handoff-branch" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Git Branch &amp; Commits
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                id="handoff-branch"
                type="text"
                value={gitBranch}
                onChange={(e) => setGitBranch(e.target.value)}
                placeholder="Branch"
                className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
              />
              <input
                aria-label="Base commit SHA"
                type="text"
                value={gitBaseCommit}
                onChange={(e) => setGitBaseCommit(e.target.value)}
                placeholder="Base SHA"
                className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
              />
            </div>
          </div>
          <div>
            <label htmlFor="handoff-next" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Next Recommended Action &amp; Test Summary
            </label>
            <input
              id="handoff-next"
              type="text"
              value={nextAction}
              onChange={(e) => setNextAction(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>
        </div>

        {generatedSummary && (
          <div className="space-y-1">
            <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">Local Extractive Summary</div>
            <pre className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs whitespace-pre-wrap">
              {generatedSummary}
            </pre>
          </div>
        )}

        {handoffPreview && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Portable Smart Handoff (Ready to Paste Into New AI Chat)
              </span>
              <button
                type="button"
                onClick={() => void handleCopyHandoff()}
                className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
              >
                <ClipboardCopy className="w-3 h-3" /> Copy
              </button>
            </div>
            <pre
              data-testid="smart-handoff-preview"
              className="p-3 rounded-lg bg-zinc-950 text-zinc-100 text-xs whitespace-pre-wrap overflow-x-auto max-h-72"
            >
              {handoffPreview}
            </pre>
          </div>
        )}

        {/* Restore Previous Handoff or Saved Session */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-3 border-t border-zinc-200 dark:border-zinc-800">
          <div className="space-y-2">
            <label htmlFor="restore-handoff-input" className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              Restore From Handoff (JSON or Markdown)
            </label>
            <textarea
              id="restore-handoff-input"
              rows={3}
              value={restoreInput}
              onChange={(e) => setRestoreInput(e.target.value)}
              placeholder="Paste a Smart Handoff JSON or Markdown block to continue from an earlier conversation..."
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
            <button
              type="button"
              onClick={handleRestoreFromInput}
              className="min-h-[38px] px-3.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              <Upload className="w-3.5 h-3.5" /> Restore Handoff Package
            </button>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5">
              <History className="w-3.5 h-3.5" /> Saved Sessions in IndexedDB ({savedSessions.length})
            </div>
            {savedSessions.length === 0 ? (
              <p className="text-xs text-zinc-500 p-3 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700">
                No Context Guardian sessions saved yet. Click Save Session above to store project continuity locally.
              </p>
            ) : (
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {savedSessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className="p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate">{s.objective || s.projectTitle}</div>
                      <div className="text-[11px] text-zinc-500 truncate">
                        {s.hostId} · {s.modelId} · {new Date(s.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setHostId(s.hostId);
                        setModelId(s.modelId);
                        setObjective(s.objective);
                        setCompletedWorkText(s.completedWork.join('\n'));
                        setPendingTasksText(s.pendingTasks.join('\n'));
                        setDecisionsText(s.decisions.join('\n'));
                        setConstraintsText(s.constraints.join('\n'));
                        setProtectedFilesText(s.protectedFiles.join('\n'));
                        setTranscriptExcerpt(s.transcriptExcerpt);
                        setGeneratedSummary(s.summary);
                        onRestoreSession(s);
                        setStatusNotice({ ok: true, text: 'Restored session from IndexedDB.' });
                      }}
                      className="px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] font-medium shrink-0 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      Continue
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. Browser Extension Feasibility Investigation (Phase 5) */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <ShieldAlert className="w-4 h-4 text-amber-600" />
            <span>Browser Extension Feasibility Investigation (PWA Remains Independent)</span>
          </div>
          <button
            type="button"
            onClick={() => setShowExtensionSpec((v) => !v)}
            className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
          >
            {showExtensionSpec ? 'Hide Details' : 'Inspect Feasibility Report'}
          </button>
        </div>
        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          {BROWSER_EXTENSION_FEASIBILITY.pwaIndependence}
        </p>

        {showExtensionSpec && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-zinc-200 dark:border-zinc-800 text-xs">
            <div className="space-y-1.5">
              <div className="font-semibold text-emerald-700 dark:text-emerald-400">What Can Be Measured Reliably</div>
              <ul className="list-disc list-inside space-y-1 text-zinc-600 dark:text-zinc-300">
                {BROWSER_EXTENSION_FEASIBILITY.reliablyMeasurable.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="space-y-1.5">
              <div className="font-semibold text-red-700 dark:text-red-400">What Cannot Be Accessed</div>
              <ul className="list-disc list-inside space-y-1 text-zinc-600 dark:text-zinc-300">
                {BROWSER_EXTENSION_FEASIBILITY.inaccessibleData.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="space-y-1.5">
              <div className="font-semibold text-zinc-800 dark:text-zinc-200">Minimum Browser Permissions</div>
              <ul className="list-disc list-inside space-y-1 text-zinc-600 dark:text-zinc-300">
                {BROWSER_EXTENSION_FEASIBILITY.browserPermissions.minimumRequired.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="space-y-1.5">
              <div className="font-semibold text-zinc-800 dark:text-zinc-200">Privacy &amp; Compatibility Limits</div>
              <ul className="list-disc list-inside space-y-1 text-zinc-600 dark:text-zinc-300">
                {BROWSER_EXTENSION_FEASIBILITY.compatibilityLimitations.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
