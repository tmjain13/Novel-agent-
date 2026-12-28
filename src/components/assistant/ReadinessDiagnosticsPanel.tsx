import React, { useState } from 'react';
import {
  CheckCircle2,
  CircleAlert,
  HelpCircle,
  Play,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { defaultBrowserCompanionClient } from '../../services/connectors/browser/browserCompanionClient';
import {
  AcceptanceStatus,
  AcceptanceTestResult,
  buildUnifiedDiagnosticsReport,
  DiagnosticState,
  FAILURE_RECOVERY_GUIDES,
  runReadOnlyAcceptanceSuite,
  UnifiedDiagnosticsReport,
} from '../../services/diagnostics/readinessDiagnostics';

type PanelTab = 'diagnostics' | 'acceptance' | 'recovery';

interface ReadinessDiagnosticsPanelProps {
  onOpenOnboarding?: () => void;
  onOpenServices?: () => void;
}

function stateBadgeClass(state: DiagnosticState): string {
  switch (state) {
    case 'Connected':
    case 'Tested':
      return 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300';
    case 'Authenticated':
    case 'Configured':
      return 'border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300';
    case 'Blocked':
    case 'Unsupported':
      return 'border-red-300 dark:border-red-800 text-red-700 dark:text-red-300';
    default:
      return 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300';
  }
}

function acceptanceIcon(status: AcceptanceStatus) {
  if (status === 'PASS') return <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  if (status === 'FAIL') return <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />;
  if (status === 'BLOCKED') return <CircleAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />;
  return <HelpCircle className="w-4 h-4 text-zinc-500 shrink-0" />;
}

export const ReadinessDiagnosticsPanel: React.FC<ReadinessDiagnosticsPanelProps> = ({
  onOpenOnboarding,
  onOpenServices,
}) => {
  const [tab, setTab] = useState<PanelTab>('diagnostics');
  const [mcpOrigin, setMcpOrigin] = useState('');
  const [publicRepo, setPublicRepo] = useState('');
  const [runningDiag, setRunningDiag] = useState(false);
  const [diagReport, setDiagReport] = useState<UnifiedDiagnosticsReport>(() =>
    buildUnifiedDiagnosticsReport({ companionHealth: null })
  );

  const [runningAccept, setRunningAccept] = useState(false);
  const [acceptResults, setAcceptResults] = useState<AcceptanceTestResult[]>([]);

  const handleRunDiagnostics = async () => {
    setRunningDiag(true);
    try {
      const health = await defaultBrowserCompanionClient.checkHealth();
      setDiagReport(
        buildUnifiedDiagnosticsReport({
          companionHealth: health,
          companionPaired: health.paired,
          mcpOrigin,
        })
      );
    } finally {
      setRunningDiag(false);
    }
  };

  const handleRunAcceptance = async () => {
    setRunningAccept(true);
    try {
      const results = await runReadOnlyAcceptanceSuite({
        publicGitHubRepo: publicRepo,
        mcpOrigin,
      });
      setAcceptResults(results);
    } finally {
      setRunningAccept(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-xl sm:text-2xl font-semibold">Diagnostics &amp; Readiness</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Unified read-only checks with zero background polling. External writes stay disabled (ENABLE_REMOTE_WRITES=false).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenOnboarding && (
            <button
              type="button"
              onClick={onOpenOnboarding}
              className="min-h-[40px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Open Setup Guide
            </button>
          )}
          {onOpenServices && (
            <button
              type="button"
              onClick={onOpenServices}
              className="min-h-[40px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Connected Services
            </button>
          )}
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2 border-b border-zinc-200 dark:border-zinc-800 pb-2" role="tablist">
        {(
          [
            ['diagnostics', 'Connection Diagnostics'],
            ['acceptance', 'Read-Only Acceptance Test'],
            ['recovery', 'Failure Recovery'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`min-h-[40px] px-3.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
              tab === id
                ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                : 'border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'diagnostics' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3 p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
            <label className="flex-1 min-w-[200px] text-xs space-y-1">
              <span className="font-medium text-zinc-600 dark:text-zinc-400">
                Optional HTTPS MCP Origin (leave blank before deployment)
              </span>
              <input
                type="url"
                value={mcpOrigin}
                onChange={(e) => setMcpOrigin(e.target.value)}
                placeholder="https://your-staging.pages.dev"
                className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
              />
            </label>
            <button
              type="button"
              disabled={runningDiag}
              onClick={() => void handleRunDiagnostics()}
              className="min-h-[40px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${runningDiag ? 'animate-spin' : ''}`} />
              {runningDiag ? 'Running…' : 'Run Diagnostics'}
            </button>
          </div>

          <div className="text-xs text-zinc-600 dark:text-zinc-400">
            Ready: <strong>{diagReport.readyCount}</strong> · Needs Setup/Check: <strong>{diagReport.setupNeededCount}</strong> · Unsupported: <strong>{diagReport.unsupportedCount}</strong> · Last checked: {new Date(diagReport.checkedAt).toLocaleTimeString()}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3" aria-label="Unified diagnostics results">
            {diagReport.items.map((item) => (
              <div
                key={item.id}
                className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-semibold min-w-0">{item.label}</span>
                  <span
                    className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded border whitespace-nowrap shrink-0 ${stateBadgeClass(item.state)}`}
                  >
                    {item.state}
                  </span>
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400 break-words">{item.explanation}</p>
                {item.requiresDesktop && (
                  <p className="text-[11px] text-zinc-500">Desktop only (Windows / macOS / Linux). Android PWA cannot run this helper.</p>
                )}
                {item.recoveryCode && (
                  <button
                    type="button"
                    onClick={() => setTab('recovery')}
                    className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline font-medium"
                  >
                    View recovery steps
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'acceptance' && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3">
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Runs strictly <strong>read-only</strong> checks with real execution evidence. Missing inputs or offline services honestly report <code>NOT TESTED</code> or <code>BLOCKED</code> — never mocked as PASS.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="text-xs space-y-1">
                <span className="font-medium text-zinc-600 dark:text-zinc-400">
                  Public GitHub Repo (Optional, owner/repo)
                </span>
                <input
                  type="text"
                  value={publicRepo}
                  onChange={(e) => setPublicRepo(e.target.value)}
                  placeholder="tmjain13/Novel-agent-"
                  className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
                />
              </label>
              <label className="text-xs space-y-1">
                <span className="font-medium text-zinc-600 dark:text-zinc-400">
                  HTTPS MCP Origin (Optional)
                </span>
                <input
                  type="url"
                  value={mcpOrigin}
                  onChange={(e) => setMcpOrigin(e.target.value)}
                  placeholder="https://your-staging.pages.dev"
                  className="w-full min-h-[40px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent text-xs"
                />
              </label>
            </div>
            <button
              type="button"
              disabled={runningAccept}
              onClick={() => void handleRunAcceptance()}
              className="min-h-[40px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-60"
            >
              <Play className="w-3.5 h-3.5" />
              {runningAccept ? 'Running Read-Only Checks…' : 'Run Read-Only Acceptance Test'}
            </button>
          </div>

          {acceptResults.length > 0 && (
            <ul className="space-y-2" aria-label="Read-only acceptance results">
              {acceptResults.map((res) => (
                <li
                  key={res.id}
                  className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex items-start gap-2.5 text-xs"
                >
                  {acceptanceIcon(res.status)}
                  <div className="min-w-0 space-y-0.5 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{res.name}</span>
                      <span className="font-mono-tabular font-semibold">{res.status}</span>
                    </div>
                    <div className="text-zinc-700 dark:text-zinc-300 break-words">{res.evidence}</div>
                    <div className="text-zinc-500 break-words">
                      {res.note} ({res.durationMs} ms)
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'recovery' && (
        <div className="space-y-3" aria-label="Failure recovery playbooks">
          <div className="p-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-950/20 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>Unsafe or mutating operations are never retried automatically. Verify state before trying again.</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {FAILURE_RECOVERY_GUIDES.map((guide) => (
              <div
                key={guide.code}
                className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-2"
              >
                <div className="text-sm font-semibold">{guide.title}</div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">{guide.summary}</p>
                <ol className="list-decimal list-inside space-y-1 text-xs text-zinc-700 dark:text-zinc-300">
                  {guide.steps.map((s, idx) => (
                    <li key={idx} className="break-words">{s}</li>
                  ))}
                </ol>
                <div className="text-[11px] text-zinc-500">Auto-retry allowed: No</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
