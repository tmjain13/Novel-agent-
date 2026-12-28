import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Download,
  History,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import { copyTextSafely } from '../../utils/browserCapabilities';
import { defaultConnectorRegistry } from '../../services/agent/connectorRegistry';
import { ConnectorStatus } from '../../services/agent/connectorTypes';
import { RiskLevel, TaskStatus, VerificationStatus } from '../../services/agent/contracts';
import {
  buildCapabilityExecutionMatrix,
  buildRedactedExecutionReport,
  CapabilityMatrixRow,
  defaultExecutionOrchestrator,
  ExecutionHistoryEntry,
  LifecyclePhaseName,
  OrchestratedTaskResult,
} from '../../services/agent/executionOrchestrator';
import { defaultPermissionEngine } from '../../services/agent/permissionEngine';
import { CapabilityAccessMode, PermissionLevel } from '../../services/agent/permissionTypes';
import { RecoveryReport } from '../../services/agent/taskRecovery';
import { AI_HOST_COMPATIBILITY_REGISTRY } from '../../services/mcp/aiHostRegistry';

const LOCAL_USER_ID = 'local_user';

const PIPELINE_PHASES: readonly LifecyclePhaseName[] = [
  'Receive',
  'Validate',
  'Discover',
  'Plan',
  'Check Permissions',
  'Approval Gate',
  'Execute',
  'Verify',
  'Retry / Recover',
  'Final Report',
];

function statusBadgeClasses(status: TaskStatus | VerificationStatus): string {
  switch (status) {
    case TaskStatus.Completed:
      return 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200';
    case TaskStatus.AwaitingApproval:
    case TaskStatus.Paused:
    case VerificationStatus.BlockedByPermission:
    case VerificationStatus.PartiallyCompleted:
      return 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200';
    case TaskStatus.Failed:
    case TaskStatus.Cancelled:
      return 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200';
    default:
      return 'border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300';
  }
}

export const ExecutionHistoryPanel: React.FC = () => {
  const [matrix, setMatrix] = useState<CapabilityMatrixRow[]>([]);
  const [history, setHistory] = useState<ExecutionHistoryEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Task runner form state
  const [goal, setGoal] = useState<string>('List selected local RAM files and verify inventory');
  const [aiHostId, setAiHostId] = useState<string>('chatgpt');
  const [selectedCapId, setSelectedCapId] = useState<string>('files.local.list_selected');
  const [inputJson, setInputJson] = useState<string>('{}');
  const [grantLocalRead, setGrantLocalRead] = useState<boolean>(true);

  // Live execution state
  const [running, setRunning] = useState<boolean>(false);
  const [activePhases, setActivePhases] = useState<LifecyclePhaseName[]>([]);
  const [lastResult, setLastResult] = useState<OrchestratedTaskResult | null>(null);
  const [recoveryReport, setRecoveryReport] = useState<RecoveryReport | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Collapsible sections (keep UI clean & calm by default)
  const [showMatrix, setShowMatrix] = useState<boolean>(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [rows, entries] = await Promise.all([
        buildCapabilityExecutionMatrix({ userId: LOCAL_USER_ID, remoteWritesEnabled: false }),
        defaultExecutionOrchestrator.listHistory(20),
      ]);
      setMatrix(rows);
      setHistory(entries);
      if (rows.length > 0 && !rows.some((r) => r.capabilityId === selectedCapId)) {
        const preferred = rows.find((r) => r.capabilityId === 'files.local.list_selected') ?? rows[0];
        setSelectedCapId(preferred.capabilityId);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load execution engine state.');
    } finally {
      setLoading(false);
    }
  }, [selectedCapId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const selectedRow = useMemo(
    () => matrix.find((r) => r.capabilityId === selectedCapId) ?? null,
    [matrix, selectedCapId]
  );

  const matrixSummary = useMemo(() => {
    const localExec = matrix.filter((r) => r.executionStatus === 'Executable (Local)').length;
    const authReq = matrix.filter((r) => r.executionStatus === 'Executable (Auth Required)').length;
    const locked = matrix.filter((r) => r.executionStatus === 'Blocked (Remote Writes Disabled)').length;
    const companion = matrix.filter((r) => r.executionStatus === 'Companion Required').length;
    return { total: matrix.length, localExec, authReq, locked, companion };
  }, [matrix]);

  const handleRunTask = async () => {
    if (!selectedRow || running) return;
    setStatusNotice(null);
    setLastResult(null);

    let parsedInput: Record<string, unknown> = {};
    try {
      const raw = inputJson.trim() ? JSON.parse(inputJson) : {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        setStatusNotice({ ok: false, text: 'Task input must be a JSON object (e.g. {}).' });
        return;
      }
      parsedInput = raw as Record<string, unknown>;
    } catch {
      setStatusNotice({ ok: false, text: 'Invalid JSON syntax in task input.' });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setActivePhases([]);

    try {
      // Explicit user-confirmed single-session read grant ONLY for low-risk local read capabilities
      const isSafeLocalRead =
        grantLocalRead &&
        selectedRow.accessMode === CapabilityAccessMode.Read &&
        selectedRow.executionStatus === 'Executable (Local)' &&
        selectedRow.riskLevel === RiskLevel.Low &&
        !selectedRow.requiresApproval;

      if (isSafeLocalRead) {
        if (
          selectedRow.authMethod === 'None (Local-First)' &&
          selectedRow.connectorStatus !== ConnectorStatus.Connected
        ) {
          await defaultConnectorRegistry.connectConnector(selectedRow.connectorId);
        }
        await defaultPermissionEngine.grantPermission({
          userId: LOCAL_USER_ID,
          clientId: aiHostId,
          connectorId: selectedRow.connectorId,
          capabilityId: selectedRow.capabilityId,
          resourceScope: `${selectedRow.connectorId}:${selectedRow.operation}`,
          allowedActions: [selectedRow.operation],
          permissionLevel: PermissionLevel.Read,
          riskLevel: RiskLevel.Low,
          durationMs: 10 * 60 * 1000,
          maxUses: 1,
        });
      }

      const result = await defaultExecutionOrchestrator.executeTask({
        goal: goal.trim() || `Execute ${selectedRow.name}`,
        aiHostId,
        connectorId: selectedRow.connectorId,
        capabilityId: selectedRow.capabilityId,
        operation: selectedRow.operation,
        input: parsedInput,
        userId: LOCAL_USER_ID,
        remoteWritesEnabled: false,
        signal: controller.signal,
        onPhaseChange: (phase) => {
          setActivePhases((prev) => (prev.includes(phase) ? prev : [...prev, phase]));
        },
      });

      setLastResult(result);
      setExpandedTaskId(result.taskId);
      setStatusNotice({
        ok: result.status === TaskStatus.Completed,
        text: `${result.status.toUpperCase()} — ${result.explanation}`,
      });
      await refreshAll();
    } catch (err) {
      setStatusNotice({
        ok: false,
        text: err instanceof Error ? err.message : 'Execution failed unexpectedly.',
      });
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      setStatusNotice({ ok: false, text: 'Cancellation signal sent to active execution.' });
    }
  };

  const handleRecoveryScan = async () => {
    setStatusNotice(null);
    try {
      const report = await defaultExecutionOrchestrator.runRecoveryScan();
      setRecoveryReport(report);
      setStatusNotice({
        ok: true,
        text: `Recovery scan inspected ${report.inspectedCount} unfinished task(s). Zero uncertain writes auto-replayed.`,
      });
      await refreshAll();
    } catch (err) {
      setStatusNotice({
        ok: false,
        text: err instanceof Error ? err.message : 'Recovery scan failed.',
      });
    }
  };

  const handleCopyReport = async (markdown: string, taskId: string) => {
    const ok = await copyTextSafely(markdown);
    setStatusNotice({
      ok,
      text: ok
        ? `Redacted execution report copied for ${taskId}.`
        : 'Clipboard blocked by browser; expand the report and copy manually.',
    });
  };

  const handleDownloadReport = (entry: ExecutionHistoryEntry) => {
    const report = buildRedactedExecutionReport(entry);
    const payload = JSON.stringify(
      {
        taskId: entry.task.taskId,
        aiHost: entry.task.externalClientId,
        status: entry.task.status,
        verificationStatus: entry.task.verificationStatus,
        durationMs: entry.durationMs,
        capabilities: entry.task.requiredCapabilities,
        redactedMarkdown: report,
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `novel-agent-exec-${entry.task.taskId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl sm:text-2xl font-semibold text-zinc-900 dark:text-zinc-100">
            Execution Engine &amp; Observability
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-0.5">
            Deterministic 10-stage local execution lifecycle with strict permissions, independent verification, and redacted reports.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRecoveryScan()}
            className="min-h-[42px] px-3.5 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Scan &amp; Recover Interrupted Tasks
          </button>
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="min-h-[42px] px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
          >
            Refresh
          </button>
        </div>
      </div>

      {/* Live Notice */}
      {statusNotice && (
        <div
          role="status"
          className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
            statusNotice.ok
              ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
              : 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200'
          }`}
        >
          {statusNotice.ok ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span>{statusNotice.text}</span>
        </div>
      )}

      {loadError && (
        <div className="p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-800 dark:text-red-200">
          {loadError}
        </div>
      )}

      {/* KPI Summary Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Registered Capabilities</div>
          <div data-testid="matrix-total-count" className="font-mono-tabular text-lg font-semibold mt-1">
            {matrixSummary.total}
          </div>
        </div>
        <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Local Executable</div>
          <div className="font-mono-tabular text-lg font-semibold text-emerald-700 dark:text-emerald-400 mt-1">
            {matrixSummary.localExec}
          </div>
        </div>
        <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Remote Writes Locked</div>
          <div className="font-mono-tabular text-lg font-semibold text-amber-700 dark:text-amber-400 mt-1">
            {matrixSummary.locked}
          </div>
        </div>
        <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Recorded Runs</div>
          <div className="font-mono-tabular text-lg font-semibold mt-1">{history.length}</div>
        </div>
      </div>

      {/* 1. Guided Task Runner */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">Run Deterministic Execution Task</h2>
          <span className="text-xs font-mono-tabular text-zinc-500">ENABLE_REMOTE_WRITES=false</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="md:col-span-2">
            <label htmlFor="exec-goal" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Task Goal
            </label>
            <input
              id="exec-goal"
              type="text"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder="Describe the task to execute and verify..."
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            />
          </div>

          <div>
            <label htmlFor="exec-host" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Requesting AI Host
            </label>
            <select
              id="exec-host"
              value={aiHostId}
              onChange={(e) => setAiHostId(e.target.value)}
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            >
              {AI_HOST_COMPATIBILITY_REGISTRY.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
              <option value="standalone_assistant_ui">Standalone Assistant UI</option>
            </select>
          </div>

          <div>
            <label htmlFor="exec-capability" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Capability (Live Registry)
            </label>
            <select
              id="exec-capability"
              value={selectedCapId}
              onChange={(e) => setSelectedCapId(e.target.value)}
              className="w-full min-h-[42px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
            >
              {matrix.map((row) => (
                <option key={row.capabilityId} value={row.capabilityId}>
                  {row.capabilityId} ({row.readWriteClass} · {row.executionStatus})
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-2">
            <label htmlFor="exec-input" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
              Input JSON
            </label>
            <textarea
              id="exec-input"
              rows={2}
              value={inputJson}
              onChange={(e) => setInputJson(e.target.value)}
              className="w-full p-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-mono-tabular"
            />
          </div>
        </div>

        {selectedRow && (
          <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{selectedRow.name}</span>
              <span className="font-mono-tabular text-zinc-500">
                {selectedRow.readWriteClass} · Risk: {selectedRow.riskLevel} · Verify: {selectedRow.verificationMethod}
              </span>
            </div>
            <div className="text-zinc-600 dark:text-zinc-400">
              Auth: {selectedRow.authMethod} · Status: {selectedRow.executionStatus}
            </div>
            {selectedRow.missingDependencies.length > 0 && (
              <div className="text-amber-700 dark:text-amber-400 flex items-start gap-1.5 pt-0.5">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{selectedRow.missingDependencies.join(' · ')}</span>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={grantLocalRead}
              onChange={(e) => setGrantLocalRead(e.target.checked)}
              className="rounded border-zinc-300 dark:border-zinc-700"
            />
            Issue single-use local read grant for low-risk local capabilities
          </label>
          <div className="flex items-center gap-2">
            {running && (
              <button
                type="button"
                onClick={handleCancel}
                className="min-h-[42px] px-3.5 rounded-lg border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-semibold flex items-center gap-1.5 hover:bg-red-50 dark:hover:bg-red-950/30"
              >
                <Square className="w-3.5 h-3.5" />
                Cancel
              </button>
            )}
            <button
              type="button"
              disabled={running || !selectedRow}
              onClick={() => void handleRunTask()}
              className="min-h-[42px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {running ? 'Running Pipeline...' : 'Run Task'}
            </button>
          </div>
        </div>

        {/* 10-Stage Lifecycle Progress Strip */}
        <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
            10-Stage Lifecycle Progress
          </div>
          <div className="flex flex-wrap gap-1.5">
            {PIPELINE_PHASES.map((phase) => {
              const hit = activePhases.includes(phase);
              return (
                <span
                  key={phase}
                  className={`px-2 py-1 rounded-md border text-[11px] font-mono-tabular ${
                    hit
                      ? 'border-indigo-400 dark:border-indigo-700 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-200'
                      : 'border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-500'
                  }`}
                >
                  {phase}
                </span>
              );
            })}
          </div>
        </div>

        {lastResult && (
          <div
            data-testid="exec-last-result"
            className="p-3.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 space-y-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold">
                {lastResult.status === TaskStatus.Completed ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                ) : (
                  <XCircle className="w-4 h-4 text-red-600" />
                )}
                <span>{lastResult.taskId}</span>
                <span className={`px-2 py-0.5 rounded border text-[11px] ${statusBadgeClasses(lastResult.status)}`}>
                  {lastResult.status}
                </span>
                <span
                  data-testid="exec-verification-badge"
                  className={`px-2 py-0.5 rounded border text-[11px] ${statusBadgeClasses(lastResult.verificationStatus)}`}
                >
                  verify: {lastResult.verificationStatus}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyReport(lastResult.reportMarkdown, lastResult.taskId)}
                className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
              >
                <ClipboardCopy className="w-3.5 h-3.5" />
                Copy Redacted Report
              </button>
            </div>
            <p className="text-zinc-700 dark:text-zinc-300">{lastResult.explanation}</p>
            <div className="font-mono-tabular text-[11px] text-zinc-500">
              Attempts: {lastResult.attempts} · Duration: {lastResult.durationMs} ms · Evidence:{' '}
              {lastResult.evidenceRefs.join(', ') || 'none'}
            </div>
          </div>
        )}
      </section>

      {/* Recovery Scan Result */}
      {recoveryReport && (
        <section
          data-testid="recovery-report-section"
          className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 space-y-2 text-xs"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Latest Recovery Scan</h2>
            <span className="font-mono-tabular text-zinc-500">
              {new Date(recoveryReport.scannedAt).toLocaleTimeString()} · Inspected: {recoveryReport.inspectedCount}
            </span>
          </div>
          {recoveryReport.recoveredTasks.length === 0 ? (
            <p className="text-zinc-600 dark:text-zinc-400">
              No interrupted or expired tasks found in local execution store.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {recoveryReport.recoveredTasks.map((t) => (
                <li
                  key={t.taskId}
                  className="p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 flex flex-wrap justify-between gap-2"
                >
                  <span className="font-mono-tabular font-medium">{t.taskId}</span>
                  <span>
                    {t.previousStatus} → <strong>{t.newStatus}</strong> ({t.action})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 2. Collapsible Live Capability Execution Matrix */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Live Capability Execution Matrix ({matrix.length})</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Generated directly from registered connectors — never fabricated or duplicated.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowMatrix((v) => !v)}
            className="min-h-[38px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1 hover:bg-zinc-50 dark:hover:bg-zinc-800 shrink-0"
          >
            {showMatrix ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {showMatrix ? 'Hide Matrix' : 'Show Matrix'}
          </button>
        </div>

        {showMatrix && (
          <div className="overflow-x-auto border border-zinc-200 dark:border-zinc-800 rounded-lg">
            <table className="w-full text-left text-xs border-collapse min-w-[680px]">
              <thead className="bg-zinc-50 dark:bg-zinc-950 border-b border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400">
                <tr>
                  <th className="py-2 px-3 font-medium">Capability</th>
                  <th className="py-2 px-3 font-medium">Class</th>
                  <th className="py-2 px-3 font-medium">Auth</th>
                  <th className="py-2 px-3 font-medium">Execution Status</th>
                  <th className="py-2 px-3 font-medium">Verification</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {matrix.map((row) => (
                  <tr key={row.capabilityId} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/40">
                    <td className="py-2 px-3 font-mono-tabular">
                      <div className="font-medium text-zinc-900 dark:text-zinc-100">{row.capabilityId}</div>
                      <div className="text-[11px] text-zinc-500">{row.connectorName}</div>
                    </td>
                    <td className="py-2 px-3">{row.readWriteClass}</td>
                    <td className="py-2 px-3 text-zinc-600 dark:text-zinc-400">{row.authMethod}</td>
                    <td className="py-2 px-3">
                      <span
                        className={`text-[11px] font-medium ${
                          row.executionStatus === 'Executable (Local)'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : row.executionStatus === 'Blocked (Remote Writes Disabled)'
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-zinc-600 dark:text-zinc-400'
                        }`}
                      >
                        {row.executionStatus}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono-tabular text-[11px] text-zinc-600 dark:text-zinc-400">
                      {row.verificationMethod}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. Execution History & Observability */}
      <section className="border border-zinc-200 dark:border-zinc-800 rounded-xl bg-white dark:bg-zinc-900 p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <History className="w-4 h-4 text-zinc-500" />
            <span>Execution History ({history.length})</span>
          </div>
          <span className="text-xs text-zinc-500">Stored locally in IndexedDB (credentials redacted)</span>
        </div>

        {loading ? (
          <p className="text-xs text-zinc-500 py-3">Loading local execution history...</p>
        ) : history.length === 0 ? (
          <p className="text-xs text-zinc-500 p-4 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700">
            No executions recorded yet. Run a safe local read-only task above to verify the 10-stage pipeline.
          </p>
        ) : (
          <div className="space-y-2.5">
            {history.map((entry) => {
              const expanded = expandedTaskId === entry.task.taskId;
              const report = expanded ? buildRedactedExecutionReport(entry) : '';
              const lastVerify = entry.verifications[entry.verifications.length - 1];
              return (
                <div
                  key={entry.task.taskId}
                  className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedTaskId(expanded ? null : entry.task.taskId)}
                    className="w-full p-3.5 text-left flex flex-wrap items-center justify-between gap-2 hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold truncate">{entry.task.goal}</div>
                      <div className="text-[11px] font-mono-tabular text-zinc-500 truncate">
                        {entry.task.taskId} · host: {entry.task.externalClientId} ·{' '}
                        {new Date(entry.task.createdAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`px-2 py-0.5 rounded border text-[11px] ${statusBadgeClasses(entry.task.status)}`}>
                        {entry.task.status}
                      </span>
                      {entry.task.verificationStatus && (
                        <span
                          className={`px-2 py-0.5 rounded border text-[11px] ${statusBadgeClasses(entry.task.verificationStatus)}`}
                        >
                          {entry.task.verificationStatus}
                        </span>
                      )}
                      {expanded ? <ChevronUp className="w-4 h-4 text-zinc-400" /> : <ChevronDown className="w-4 h-4 text-zinc-400" />}
                    </div>
                  </button>

                  {expanded && (
                    <div className="p-3.5 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 space-y-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono-tabular text-zinc-600 dark:text-zinc-400">
                          Duration: {entry.durationMs !== null ? `${entry.durationMs} ms` : 'N/A'} · Steps:{' '}
                          {entry.steps.length} · Events: {entry.events.length}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopyReport(report, entry.task.taskId)}
                            className="px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-medium flex items-center gap-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                          >
                            <ClipboardCopy className="w-3 h-3" />
                            Copy Report
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadReport(entry)}
                            className="px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-medium flex items-center gap-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                          >
                            <Download className="w-3 h-3" />
                            JSON
                          </button>
                        </div>
                      </div>

                      {lastVerify && (
                        <div className="p-2.5 rounded border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1">
                          <div className="font-semibold">
                            Verification Evidence ({lastVerify.method})
                          </div>
                          <div className="text-zinc-700 dark:text-zinc-300">{lastVerify.explanation}</div>
                          <div className="font-mono-tabular text-[11px] text-zinc-500">
                            {lastVerify.evidenceRefs.join(', ') || 'none'}
                          </div>
                        </div>
                      )}

                      <pre className="p-3 rounded-lg bg-zinc-950 text-zinc-100 text-[11px] whitespace-pre-wrap overflow-x-auto max-h-60">
                        {report}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
