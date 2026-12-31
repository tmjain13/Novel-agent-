import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Download,
  FileJson,
  FileText,
  MoonStar,
  Pause,
  Play,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  defaultNightShiftEngine,
  formatMorningReportMarkdown,
  getUserTimezonePreference,
  readNightShiftEnabled,
  setNightShiftEnabled,
} from '../../services/nightShift/nightShiftEngine';
import {
  defaultNightShiftProviderRegistry,
} from '../../services/nightShift/nightShiftProviders';
import { defaultNightShiftStore } from '../../services/nightShift/nightShiftStore';
import {
  NightShiftApproval,
  NightShiftExecutionMode,
  NightShiftMorningReport,
  NightShiftPermissionProfile,
  NightShiftPriority,
  NightShiftSchedule,
  NightShiftScheduleKind,
  NightShiftState,
  NightShiftTask,
} from '../../services/nightShift/nightShiftTypes';

const LOCAL_USER_ID = 'local_user';

type NightShiftTab = 'operations' | 'report' | 'providers';

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function statusBadgeClass(state: NightShiftState): string {
  switch (state) {
    case NightShiftState.COMPLETED:
      return 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/30';
    case NightShiftState.FAILED:
    case NightShiftState.CANCELLED:
      return 'border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 bg-red-50/70 dark:bg-red-950/30';
    case NightShiftState.PAUSED:
    case NightShiftState.WAITING_FOR_APPROVAL:
    case NightShiftState.PARTIALLY_COMPLETED:
      return 'border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 bg-amber-50/70 dark:bg-amber-950/30';
    case NightShiftState.RUNNING:
    case NightShiftState.WAITING_FOR_PROVIDER:
    case NightShiftState.VERIFYING:
      return 'border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 bg-indigo-50/70 dark:bg-indigo-950/30';
    default:
      return 'border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 bg-zinc-50 dark:bg-zinc-900';
  }
}

export const NightShiftPanel: React.FC = () => {
  const [tab, setTab] = useState<NightShiftTab>('operations');
  const [enabled, setEnabled] = useState<boolean>(() => readNightShiftEnabled());
  const [tasks, setTasks] = useState<NightShiftTask[]>([]);
  const [schedules, setSchedules] = useState<NightShiftSchedule[]>([]);
  const [approvals, setApprovals] = useState<NightShiftApproval[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [report, setReport] = useState<NightShiftMorningReport | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  // Composer state
  const [prompt, setPrompt] = useState('');
  const [repository, setRepository] = useState('tmjain13/Novel-agent-');
  const [connectorId, setConnectorId] = useState('local_files');
  const [permissionProfile, setPermissionProfile] = useState<NightShiftPermissionProfile>(
    NightShiftPermissionProfile.OBSERVE
  );
  const [executionMode, setExecutionMode] = useState<NightShiftExecutionMode>('remote_background');
  const [scheduleKind, setScheduleKind] = useState<NightShiftScheduleKind>('start_tonight');
  const [maxRuntimeMinutes, setMaxRuntimeMinutes] = useState(30);
  const [maxSpendUsd, setMaxSpendUsd] = useState(0);
  const [priority, setPriority] = useState<NightShiftPriority>('normal');
  const [deliverables, setDeliverables] = useState('Verified Morning Report (Markdown & JSON)');
  const timezone = useMemo(() => getUserTimezonePreference(), []);
  const capabilityMatrix = useMemo(
    () => defaultNightShiftProviderRegistry.listCapabilityMatrix(),
    []
  );

  const refreshData = async () => {
    const [t, s, a] = await Promise.all([
      defaultNightShiftStore.listTasks(LOCAL_USER_ID),
      defaultNightShiftStore.listSchedules(LOCAL_USER_ID),
      defaultNightShiftStore.listApprovals(LOCAL_USER_ID),
    ]);
    setTasks(t);
    setSchedules(s);
    setApprovals(a);
    if (!selectedTaskId && t[0]) {
      setSelectedTaskId(t[0].taskId);
    }
  };

  useEffect(() => {
    void refreshData();
  }, []);

  const counts = useMemo(() => {
    return {
      running: tasks.filter(
        (t) =>
          t.state === NightShiftState.RUNNING ||
          t.state === NightShiftState.WAITING_FOR_PROVIDER ||
          t.state === NightShiftState.VERIFYING
      ).length,
      queued: tasks.filter(
        (t) => t.state === NightShiftState.QUEUED || t.state === NightShiftState.SCHEDULED
      ).length,
      paused: tasks.filter(
        (t) =>
          t.state === NightShiftState.PAUSED ||
          t.state === NightShiftState.WAITING_FOR_APPROVAL
      ).length,
      completed: tasks.filter(
        (t) =>
          t.state === NightShiftState.COMPLETED ||
          t.state === NightShiftState.PARTIALLY_COMPLETED
      ).length,
      failed: tasks.filter((t) => t.state === NightShiftState.FAILED).length,
    };
  }, [tasks]);

  const nextScheduledRun = useMemo(() => {
    const upcoming = schedules
      .filter((s) => s.enabled && s.nextRunAt !== null)
      .map((s) => s.nextRunAt!)
      .sort((a, b) => a - b)[0];
    if (!upcoming) return 'None scheduled';
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(upcoming));
  }, [schedules, timezone]);

  const selectedTask = tasks.find((t) => t.taskId === selectedTaskId) ?? tasks[0] ?? null;

  const handleToggleEnabled = () => {
    const next = !enabled;
    setEnabled(next);
    setNightShiftEnabled(next);
    setStatusNotice(
      next
        ? 'Night Shift enabled locally. Note: Unattended overnight runs still require a configured HTTPS remote provider endpoint.'
        : 'Night Shift paused locally.'
    );
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setStatusNotice(null);
    try {
      const { task, injectionWarnings } = await defaultNightShiftEngine.createTask({
        userId: LOCAL_USER_ID,
        prompt,
        repository: repository.trim() || undefined,
        connectorId,
        permissionProfile,
        executionMode,
        providerId:
          executionMode === 'local_companion'
            ? 'local_companion'
            : 'gemini_interactions_background',
        scheduleKind,
        timezone,
        priority,
        expectedDeliverables: deliverables
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean),
        budgetLimits: {
          maxRuntimeMinutes: Math.max(5, Math.min(240, maxRuntimeMinutes)),
          maxSpendPerTaskUsd: Math.max(0, maxSpendUsd),
        },
      });
      setPrompt('');
      setSelectedTaskId(task.taskId);
      setStatusNotice(
        injectionWarnings.length > 0
          ? `Task queued with security note: ${injectionWarnings.length} potential prompt-injection phrase(s) flagged.`
          : `Task "${task.title}" saved in state ${task.state}.`
      );
      await refreshData();
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Unable to create task.');
    } finally {
      setBusy(false);
    }
  };

  const handleDispatch = async (taskId: string) => {
    setBusy(true);
    try {
      const updated = await defaultNightShiftEngine.dispatchTask(taskId, LOCAL_USER_ID);
      setStatusNotice(`Task status updated honestly: ${updated.state} — ${updated.currentStep}`);
      await refreshData();
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Dispatch error.');
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async (taskId: string) => {
    setBusy(true);
    try {
      await defaultNightShiftEngine.pauseTask(taskId, LOCAL_USER_ID);
      setStatusNotice('Task paused.');
      await refreshData();
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Could not pause task.');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async (taskId: string) => {
    setBusy(true);
    try {
      await defaultNightShiftEngine.cancelTask(taskId, LOCAL_USER_ID);
      setStatusNotice('Task cancelled.');
      await refreshData();
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Could not cancel task.');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateReport = async (taskId: string) => {
    setBusy(true);
    try {
      const r = await defaultNightShiftEngine.generateMorningReport(taskId, LOCAL_USER_ID);
      setReport(r);
      setTab('report');
      setStatusNotice('Morning report generated honestly from persisted state.');
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Failed to build morning report.');
    } finally {
      setBusy(false);
    }
  };

  const handleApprovalDecision = async (approvalId: string, decision: 'approved' | 'rejected') => {
    await defaultNightShiftEngine.decideApproval(approvalId, LOCAL_USER_ID, decision);
    await refreshData();
  };

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl sm:text-2xl font-semibold flex items-center gap-2">
            <MoonStar className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0" />
            Night Shift
          </h1>
          <p className="text-xs sm:text-sm text-zinc-600 dark:text-zinc-400">
            Autonomous overnight AI execution queue with strict policy guardrails, durable checkpoints, and honest provider status.
          </p>
        </div>

        <button
          type="button"
          onClick={handleToggleEnabled}
          aria-pressed={enabled}
          className={`min-h-[48px] px-4 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors ${
            enabled
              ? 'border-emerald-500 bg-emerald-600 text-white'
              : 'border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800'
          }`}
        >
          <MoonStar className="w-4 h-4" />
          Night Shift: {enabled ? 'ON' : 'OFF'}
        </button>
      </div>

      {/* Honest Runtime Boundary Banner */}
      <div className="p-3.5 rounded-xl border border-amber-300/80 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/25 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <div className="font-semibold">Remote Provider Status: Not Configured (Local-Safe Mode)</div>
          <p>
            No HTTPS backend endpoint for the Gemini Interactions API is connected in this browser session. Tasks persist durably in IndexedDB, never fake live progress, and pause honestly until a server-side endpoint or desktop companion is available. <code>ENABLE_REMOTE_WRITES=false</code> stays enforced.
          </p>
        </div>
      </div>

      {/* Overview Stats Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5" aria-label="Night Shift overview metrics">
        <div className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 col-span-2 sm:col-span-2 lg:col-span-2">
          <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1">
            <CalendarClock className="w-3.5 h-3.5" /> Next Run ({timezone})
          </div>
          <div className="text-xs font-semibold mt-1 truncate">{nextScheduledRun}</div>
        </div>
        {[
          ['Running', counts.running],
          ['Queued', counts.queued],
          ['Paused', counts.paused],
          ['Completed', counts.completed],
          ['Failed', counts.failed],
        ].map(([label, val]) => (
          <div key={String(label)} className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{label}</div>
            <div className="text-base font-mono-tabular font-semibold mt-0.5">{val}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs flex items-center justify-between gap-2">
          <span className="text-zinc-500 dark:text-zinc-400">API Usage (Reported / Estimated)</span>
          <span className="font-mono-tabular font-semibold">Unknown (0 live runs)</span>
        </div>
        <div className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs flex items-center justify-between gap-2">
          <span className="text-zinc-500 dark:text-zinc-400">Remaining Task Budget Default</span>
          <span className="font-mono-tabular font-semibold">${maxSpendUsd.toFixed(2)} USD</span>
        </div>
      </div>

      {/* Workspace Sub-Tabs */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Night Shift views">
        {(
          [
            ['operations', 'Assign & Queue'],
            ['report', 'Morning Report'],
            ['providers', 'Provider Matrix'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`min-h-[48px] px-4 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
              tab === id
                ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100'
                : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {statusNotice && (
        <div role="status" className="p-3 rounded-lg border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/30 text-xs text-indigo-900 dark:text-indigo-200">
          {statusNotice}
        </div>
      )}

      {tab === 'operations' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Task Composer */}
          <form
            onSubmit={(e) => void handleCreateTask(e)}
            className="lg:col-span-5 p-4 sm:p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3"
          >
            <h2 className="text-sm font-semibold">Assign Overnight Task</h2>
            <div>
              <label htmlFor="ns-prompt" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                What should Novel Agent work on tonight?
              </label>
              <textarea
                id="ns-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Example: Audit the repository, identify security issues, run tests, and prepare a morning report."
                className="w-full p-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs sm:text-sm"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="ns-repo" className="block text-[11px] font-medium text-zinc-500 mb-1">Repository</label>
                <input
                  id="ns-repo"
                  type="text"
                  value={repository}
                  onChange={(e) => setRepository(e.target.value)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                />
              </div>
              <div>
                <label htmlFor="ns-connector" className="block text-[11px] font-medium text-zinc-500 mb-1">Connector</label>
                <select
                  id="ns-connector"
                  value={connectorId}
                  onChange={(e) => setConnectorId(e.target.value)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                >
                  <option value="local_files">Local Files (Read-Only)</option>
                  <option value="github">GitHub (RAM Token / Server Auth)</option>
                  <option value="cloudflare">Cloudflare (Read-Only)</option>
                  <option value="browser">Browser (Local Companion)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="ns-profile" className="block text-[11px] font-medium text-zinc-500 mb-1">Permission Profile</label>
                <select
                  id="ns-profile"
                  value={permissionProfile}
                  onChange={(e) => setPermissionProfile(e.target.value as NightShiftPermissionProfile)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                >
                  <option value={NightShiftPermissionProfile.OBSERVE}>OBSERVE (Safe Default)</option>
                  <option value={NightShiftPermissionProfile.ASSISTED_DEVELOPMENT}>ASSISTED DEVELOPMENT</option>
                  <option value={NightShiftPermissionProfile.AUTONOMOUS_DEVELOPMENT}>AUTONOMOUS DEV (Isolated Branch)</option>
                  <option value={NightShiftPermissionProfile.CUSTOM_POLICY}>CUSTOM POLICY</option>
                </select>
              </div>
              <div>
                <label htmlFor="ns-mode" className="block text-[11px] font-medium text-zinc-500 mb-1">Execution Mode</label>
                <select
                  id="ns-mode"
                  value={executionMode}
                  onChange={(e) => setExecutionMode(e.target.value as NightShiftExecutionMode)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                >
                  <option value="remote_background">Mode A: Remote Background</option>
                  <option value="local_companion">Mode B: Local Companion (Desktop)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label htmlFor="ns-sched" className="block text-[11px] font-medium text-zinc-500 mb-1">Schedule</label>
                <select
                  id="ns-sched"
                  value={scheduleKind}
                  onChange={(e) => setScheduleKind(e.target.value as NightShiftScheduleKind)}
                  className="w-full min-h-[48px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                >
                  <option value="start_immediately">Start Immediately</option>
                  <option value="start_tonight">Start Tonight (23:00)</option>
                  <option value="recurring_nightly">Recurring Nightly</option>
                </select>
              </div>
              <div>
                <label htmlFor="ns-runtime" className="block text-[11px] font-medium text-zinc-500 mb-1">Max Min</label>
                <input
                  id="ns-runtime"
                  type="number"
                  min={5}
                  max={240}
                  value={maxRuntimeMinutes}
                  onChange={(e) => setMaxRuntimeMinutes(Number(e.target.value) || 30)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                />
              </div>
              <div>
                <label htmlFor="ns-spend" className="block text-[11px] font-medium text-zinc-500 mb-1">Max USD</label>
                <input
                  id="ns-spend"
                  type="number"
                  min={0}
                  step={0.5}
                  value={maxSpendUsd}
                  onChange={(e) => setMaxSpendUsd(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="ns-priority" className="block text-[11px] font-medium text-zinc-500 mb-1">Priority</label>
                <select
                  id="ns-priority"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as NightShiftPriority)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                </select>
              </div>
              <div>
                <label htmlFor="ns-deliv" className="block text-[11px] font-medium text-zinc-500 mb-1">Deliverables</label>
                <input
                  id="ns-deliv"
                  type="text"
                  value={deliverables}
                  onChange={(e) => setDeliverables(e.target.value)}
                  className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={busy || !prompt.trim()}
              className="w-full min-h-[48px] px-4 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <ShieldCheck className="w-4 h-4" />
              Schedule Night Shift Task
            </button>
          </form>

          {/* Queue & Live Inspector */}
          <div className="lg:col-span-7 space-y-4">
            <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Task Queue ({tasks.length})</h2>
                <span className="text-[11px] text-zinc-500">No fake progress · IndexedDB persistent</span>
              </div>

              {tasks.length === 0 ? (
                <p className="text-xs text-zinc-500 py-6 text-center">
                  No Night Shift tasks assigned yet. Add one on the left to queue or schedule it safely.
                </p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {tasks.map((t) => (
                    <button
                      key={t.taskId}
                      type="button"
                      onClick={() => setSelectedTaskId(t.taskId)}
                      className={`w-full text-left p-3 rounded-lg border transition-colors min-h-[48px] ${
                        selectedTask?.taskId === t.taskId
                          ? 'border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/20'
                          : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold truncate">{t.title}</span>
                        <span className={`text-[10px] font-mono-tabular px-2 py-0.5 rounded border shrink-0 ${statusBadgeClass(t.state)}`}>
                          {t.state}
                        </span>
                      </div>
                      <div className="text-[11px] text-zinc-500 mt-1 truncate">
                        {t.permissionProfile} · {t.providerId} · {t.currentStep}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {selectedTask && (
              <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">{selectedTask.title}</h3>
                    <div className="text-[11px] font-mono-tabular text-zinc-500">{selectedTask.taskId}</div>
                  </div>
                  <span className={`text-[11px] font-mono-tabular px-2.5 py-1 rounded border ${statusBadgeClass(selectedTask.state)}`}>
                    {selectedTask.state}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                  <div><strong>Phase:</strong> {selectedTask.currentPhase}</div>
                  <div><strong>Provider:</strong> {selectedTask.providerId}</div>
                  <div><strong>Model:</strong> {selectedTask.modelId}</div>
                  <div><strong>Checkpoint:</strong> {selectedTask.lastCheckpointId || 'None yet'}</div>
                  <div><strong>Files Accessed:</strong> {selectedTask.filesAccessed.length}</div>
                  <div><strong>Files Modified:</strong> {selectedTask.filesModified.length}</div>
                </div>

                <div className="text-xs text-zinc-600 dark:text-zinc-400">
                  <strong>Current Step:</strong> {selectedTask.currentStep}
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy || selectedTask.state === NightShiftState.CANCELLED || selectedTask.state === NightShiftState.COMPLETED}
                    onClick={() => void handleDispatch(selectedTask.taskId)}
                    className="min-h-[48px] px-3.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" /> Validate &amp; Run
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedTask.state === NightShiftState.PAUSED || selectedTask.state === NightShiftState.CANCELLED || selectedTask.state === NightShiftState.COMPLETED}
                    onClick={() => void handlePause(selectedTask.taskId)}
                    className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Pause className="w-3.5 h-3.5" /> Pause
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedTask.state === NightShiftState.CANCELLED || selectedTask.state === NightShiftState.COMPLETED}
                    onClick={() => void handleCancel(selectedTask.taskId)}
                    className="min-h-[48px] px-3.5 rounded-lg border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleGenerateReport(selectedTask.taskId)}
                    className="min-h-[48px] px-3.5 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <FileText className="w-3.5 h-3.5" /> Morning Report
                  </button>
                </div>

                {approvals.filter((a) => a.taskId === selectedTask.taskId && a.status === 'pending').length > 0 && (
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
                    <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">Pending Approvals</div>
                    {approvals
                      .filter((a) => a.taskId === selectedTask.taskId && a.status === 'pending')
                      .map((a) => (
                        <div key={a.approvalId} className="p-2.5 rounded-lg border border-amber-300 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span>{a.action}: {a.reason}</span>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => void handleApprovalDecision(a.approvalId, 'approved')}
                              className="min-h-[48px] px-3 rounded-lg bg-emerald-600 text-white text-xs font-semibold"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleApprovalDecision(a.approvalId, 'rejected')}
                              className="min-h-[48px] px-3 rounded-lg border border-red-400 text-red-700 dark:text-red-300 text-xs font-semibold"
                            >
                              Reject
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'report' && (
        <div className="p-4 sm:p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Morning Report</h2>
            {report && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      `night-shift-${report.taskId}.md`,
                      formatMorningReportMarkdown(report),
                      'text/markdown'
                    )
                  }
                  className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" /> Export Markdown
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      `night-shift-${report.taskId}.json`,
                      JSON.stringify(report, null, 2),
                      'application/json'
                    )
                  }
                  className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold flex items-center gap-1.5"
                >
                  <FileJson className="w-3.5 h-3.5" /> Export JSON
                </button>
              </div>
            )}
          </div>

          {!report ? (
            <p className="text-xs text-zinc-500">
              Select a task in &ldquo;Assign &amp; Queue&rdquo; and click &ldquo;Morning Report&rdquo; to inspect or export its verified summary.
            </p>
          ) : (
            <pre
              data-testid="night-shift-morning-report"
              className="p-4 rounded-xl bg-zinc-950 text-zinc-100 text-xs overflow-x-auto whitespace-pre-wrap leading-relaxed"
            >
              {formatMorningReportMarkdown(report)}
            </pre>
          )}
        </div>
      )}

      {tab === 'providers' && (
        <div className="space-y-3">
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Honest capability matrix distinguishing <strong>Documented</strong>, <strong>Implemented</strong>, <strong>Locally Tested</strong>, <strong>Live Verified</strong>, and <strong>Unsupported</strong>. Google AI Studio Build is NOT an overnight unattended runtime.
          </p>
          <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
            <table className="w-full text-left text-xs min-w-[680px]">
              <thead className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950">
                <tr>
                  <th className="p-3 font-semibold">Provider</th>
                  <th className="p-3 font-semibold">Background</th>
                  <th className="p-3 font-semibold">Code Exec</th>
                  <th className="p-3 font-semibold">Cancel</th>
                  <th className="p-3 font-semibold">Usage</th>
                  <th className="p-3 font-semibold">Billing USD</th>
                  <th className="p-3 font-semibold">Runtime State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {capabilityMatrix.map((entry) => (
                  <tr key={entry.providerId}>
                    <td className="p-3">
                      <div className="font-semibold">{entry.displayName}</div>
                      <div className="text-[11px] text-zinc-500 mt-0.5">{entry.productDistinction}</div>
                    </td>
                    <td className="p-3 font-mono-tabular">{entry.backgroundExecution}</td>
                    <td className="p-3 font-mono-tabular">{entry.codeExecution}</td>
                    <td className="p-3 font-mono-tabular">{entry.cancellation}</td>
                    <td className="p-3 font-mono-tabular">{entry.usageReporting}</td>
                    <td className="p-3 font-mono-tabular">{entry.billingVisibility}</td>
                    <td className="p-3">
                      {entry.configuredInRuntime ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Configured
                        </span>
                      ) : (
                        <span className="text-zinc-500 font-medium">Not Configured</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
