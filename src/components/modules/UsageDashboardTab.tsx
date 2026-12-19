import React, { useState, useMemo } from 'react';
import { Novel, AIUsageRecord } from '../../types';
import { UsageTracker } from '../../services/ai/usageTracker';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { Activity, Trash2, RefreshCw, ShieldCheck, AlertCircle } from 'lucide-react';

interface UsageDashboardTabProps {
  project?: Novel | null;
  onOpenAIConnections: () => void;
}

export const UsageDashboardTab: React.FC<UsageDashboardTabProps> = ({
  project,
  onOpenAIConnections,
}) => {
  const [records, setRecords] = useState<AIUsageRecord[]>(() => UsageTracker.getRecords());
  const [projectScope, setProjectScope] = useState<'all' | 'current'>(project ? 'current' : 'all');
  const [taskFilter, setTaskFilter] = useState<string>('all');
  const [confirmClear, setConfirmClear] = useState(false);

  const handleRefresh = async () => {
    await UsageTracker.load();
    setRecords([...UsageTracker.getRecords()]);
  };

  const handleClear = async () => {
    await UsageTracker.clear();
    setRecords([]);
    setConfirmClear(false);
  };

  const filteredRecords = useMemo(() => {
    return records.filter((r) => {
      if (projectScope === 'current' && project && r.projectId !== project.id) {
        return false;
      }
      if (taskFilter !== 'all' && r.task !== taskFilter) {
        return false;
      }
      return true;
    });
  }, [records, projectScope, project, taskFilter]);

  const stats = useMemo(() => {
    const total = filteredRecords.length;
    const failed = filteredRecords.filter((r) => !r.success).length;
    const succeeded = total - failed;

    let reportedInput = 0;
    let reportedOutput = 0;
    let reportedTotal = 0;
    let recordsWithUsage = 0;

    filteredRecords.forEach((r) => {
      if (
        r.inputTokens !== undefined ||
        r.outputTokens !== undefined ||
        r.totalTokens !== undefined
      ) {
        recordsWithUsage += 1;
        reportedInput += r.inputTokens || 0;
        reportedOutput += r.outputTokens || 0;
        reportedTotal +=
          r.totalTokens ?? ((r.inputTokens || 0) + (r.outputTokens || 0));
      }
    });

    const byProviderModel = new Map<
      string,
      {
        providerId: AIUsageRecord['providerId'];
        model: string;
        requests: number;
        failures: number;
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        totalLatency: number;
      }
    >();

    filteredRecords.forEach((r) => {
      const key = `${r.providerId}::${r.model}`;
      const existing = byProviderModel.get(key) || {
        providerId: r.providerId,
        model: r.model,
        requests: 0,
        failures: 0,
        totalLatency: 0,
      };
      existing.requests += 1;
      if (!r.success) existing.failures += 1;
      existing.totalLatency += r.latencyMs || 0;
      if (r.inputTokens !== undefined) {
        existing.inputTokens = (existing.inputTokens || 0) + r.inputTokens;
      }
      if (r.outputTokens !== undefined) {
        existing.outputTokens = (existing.outputTokens || 0) + r.outputTokens;
      }
      if (r.totalTokens !== undefined) {
        existing.totalTokens = (existing.totalTokens || 0) + r.totalTokens;
      } else if (r.inputTokens !== undefined || r.outputTokens !== undefined) {
        existing.totalTokens =
          (existing.totalTokens || 0) + ((r.inputTokens || 0) + (r.outputTokens || 0));
      }
      byProviderModel.set(key, existing);
    });

    return {
      total,
      succeeded,
      failed,
      recordsWithUsage,
      reportedInput,
      reportedOutput,
      reportedTotal,
      breakdown: Array.from(byProviderModel.values()).sort((a, b) => b.requests - a.requests),
    };
  }, [filteredRecords]);

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              AI Usage & Transparency
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Local request ledger stored only in your browser IndexedDB · Zero telemetry · Never stores API keys
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleRefresh}
            className="min-h-[42px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button
            onClick={onOpenAIConnections}
            className="min-h-[42px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            AI Keys & Models
          </button>
          {records.length > 0 && !confirmClear && (
            <button
              onClick={() => setConfirmClear(true)}
              className="min-h-[42px] px-3.5 rounded-xl border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-1.5 hover:bg-red-50 dark:hover:bg-red-950/40"
            >
              <Trash2 className="w-3.5 h-3.5" /> Clear Log
            </button>
          )}
          {confirmClear && (
            <div className="flex items-center gap-1.5">
              <button
                onClick={handleClear}
                className="min-h-[42px] px-3 rounded-xl bg-red-600 text-white text-xs font-medium"
              >
                Confirm Clear
              </button>
              <button
                onClick={() => setConfirmClear(false)}
                className="min-h-[42px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Honest Reporting Notice */}
      <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-start gap-3 text-xs text-zinc-600 dark:text-zinc-400">
        <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          Token counts are shown <strong>only when returned directly by the AI provider&apos;s response metadata</strong>. If a provider or streaming endpoint omits usage fields, this dashboard reports &ldquo;Not reported by provider&rdquo; rather than estimating or inventing costs. Manual Mode never records network usage.
        </p>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setProjectScope('all')}
            className={`min-h-[40px] px-3.5 rounded-xl border text-xs font-medium ${
              projectScope === 'all'
                ? 'bg-indigo-700 text-white border-indigo-700'
                : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
            }`}
          >
            All Projects ({records.length})
          </button>
          {project && (
            <button
              onClick={() => setProjectScope('current')}
              className={`min-h-[40px] px-3.5 rounded-xl border text-xs font-medium ${
                projectScope === 'current'
                  ? 'bg-indigo-700 text-white border-indigo-700'
                  : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
              }`}
            >
              Project: {project.title}
            </button>
          )}
        </div>

        <select
          aria-label="Filter by task"
          value={taskFilter}
          onChange={(e) => setTaskFilter(e.target.value)}
          className="min-h-[40px] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs font-medium"
        >
          <option value="all">All Tasks</option>
          <option value="writer">Writer</option>
          <option value="planner">Planner</option>
          <option value="editor">Editor</option>
          <option value="continuity">Continuity Audit</option>
          <option value="writers-room">Writers&apos; Room</option>
          <option value="compare">Model Comparison</option>
          <option value="test">Connection Test</option>
        </select>
      </div>

      {/* Summary Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Requests Recorded</div>
          <div className="font-mono-tabular text-2xl font-semibold text-zinc-900 dark:text-zinc-100 mt-1">
            {stats.total.toLocaleString()}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1 font-mono-tabular">
            {stats.succeeded} succeeded · {stats.failed} failed
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Failed Requests</div>
          <div className={`font-mono-tabular text-2xl font-semibold mt-1 ${stats.failed > 0 ? 'text-red-600 dark:text-red-400' : 'text-zinc-900 dark:text-zinc-100'}`}>
            {stats.failed.toLocaleString()}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1">Includes cancelled or network errors</div>
        </div>

        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Provider-Reported Tokens</div>
          <div className="font-mono-tabular text-2xl font-semibold text-zinc-900 dark:text-zinc-100 mt-1">
            {stats.recordsWithUsage > 0 ? stats.reportedTotal.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1 font-mono-tabular">
            {stats.recordsWithUsage > 0
              ? `Across ${stats.recordsWithUsage} of ${stats.total} request(s)`
              : 'Not reported yet'}
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="text-xs text-zinc-500 dark:text-zinc-400">Input / Output Split</div>
          <div className="font-mono-tabular text-base font-semibold text-zinc-900 dark:text-zinc-100 mt-2">
            {stats.recordsWithUsage > 0
              ? `${stats.reportedInput.toLocaleString()} in · ${stats.reportedOutput.toLocaleString()} out`
              : 'No token metadata'}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1">Never estimated</div>
        </div>
      </div>

      {/* Breakdown by Provider & Model */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-3">
        <h3 className="font-display text-base font-semibold">Provider & Model Breakdown</h3>
        {stats.breakdown.length === 0 ? (
          <p className="text-xs text-zinc-500 py-6 text-center">
            No matching AI requests recorded yet in this scope.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-400">
                  <th className="py-2 pr-3 font-medium">Provider</th>
                  <th className="py-2 pr-3 font-medium">Model</th>
                  <th className="py-2 pr-3 font-medium text-right">Requests</th>
                  <th className="py-2 pr-3 font-medium text-right">Failed</th>
                  <th className="py-2 pr-3 font-medium text-right">Reported Tokens</th>
                  <th className="py-2 font-medium text-right">Avg Latency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                {stats.breakdown.map((row) => (
                  <tr key={`${row.providerId}-${row.model}`}>
                    <td className="py-2.5 pr-3 font-medium text-zinc-900 dark:text-zinc-100">
                      {PROVIDER_CATALOG[row.providerId]?.shortName || row.providerId}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-zinc-700 dark:text-zinc-300">
                      {row.model}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono-tabular">{row.requests}</td>
                    <td className="py-2.5 pr-3 text-right font-mono-tabular text-red-600 dark:text-red-400">
                      {row.failures}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono-tabular text-zinc-600 dark:text-zinc-400">
                      {row.totalTokens !== undefined ? row.totalTokens.toLocaleString() : 'Not reported'}
                    </td>
                    <td className="py-2.5 text-right font-mono-tabular text-zinc-500">
                      {(row.totalLatency / Math.max(1, row.requests) / 1000).toFixed(2)}s
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recent Requests Feed */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-3">
        <h3 className="font-display text-base font-semibold">
          Recent Local Requests ({Math.min(50, filteredRecords.length)} shown)
        </h3>
        {filteredRecords.length === 0 ? (
          <p className="text-xs text-zinc-500 py-4 text-center">No requests to display.</p>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
            {filteredRecords.slice(0, 50).map((r) => (
              <div
                key={r.id}
                className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-zinc-900 dark:text-zinc-100">
                    {PROVIDER_CATALOG[r.providerId]?.shortName || r.providerId} · {r.model} · {r.task}
                  </span>
                  <span className="font-mono-tabular text-zinc-500">
                    {new Date(r.timestamp).toLocaleString()} · {(r.latencyMs / 1000).toFixed(2)}s
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <span>
                    Project: {r.projectTitle || 'Global / Connection Test'}
                  </span>
                  <span className="font-mono-tabular">
                    {r.success
                      ? r.totalTokens !== undefined
                        ? `${r.totalTokens.toLocaleString()} tokens (${r.inputTokens ?? '—'} in / ${r.outputTokens ?? '—'} out)`
                        : 'Succeeded (tokens not reported by provider)'
                      : 'Failed'}
                  </span>
                </div>
                {!r.success && r.errorMessage && (
                  <div className="flex items-start gap-1.5 text-[11px] text-red-700 dark:text-red-300 pt-1">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{r.errorMessage}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
