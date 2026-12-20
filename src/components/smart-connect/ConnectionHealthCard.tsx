import React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Trash2,
  WifiOff,
  AlertTriangle,
} from 'lucide-react';
import { AIProviderId, ProviderConfig, ProviderConnectionStatus } from '../../types';
import {
  GENERAL_API_COST_WARNING,
  classifyConnectionError,
  getProviderAdapter,
} from '../../services/ai/providerAdapters';

interface ConnectionHealthCardProps {
  providerId: AIProviderId;
  config: ProviderConfig;
  status: ProviderConnectionStatus;
  testing?: boolean;
  onTest: () => void;
  onChangeModel: () => void;
  onDisconnect: () => void;
  canDisconnect: boolean;
}

function formatLastTested(ts?: number): string {
  if (!ts) return 'Not tested yet in this session';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return 'Recorded';
  }
}

export const ConnectionHealthCard: React.FC<ConnectionHealthCardProps> = ({
  providerId,
  config,
  status,
  testing = false,
  onTest,
  onChangeModel,
  onDisconnect,
  canDisconnect,
}) => {
  const adapter = getProviderAdapter(providerId);
  const isVerified = status === 'Verified Working';
  const hasError = config.connectionStatus === 'error' && !isVerified;
  const diagnosis = hasError
    ? classifyConnectionError(config.lastErrorSummary || 'Connection failed', providerId)
    : null;

  const isOffline = diagnosis?.category === 'offline';
  const isQuota = diagnosis?.category === 'quota-limit';

  return (
    <div
      className={`rounded-2xl border p-4 space-y-3 ${
        isVerified
          ? 'border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/60 dark:bg-emerald-950/25'
          : hasError
          ? 'border-red-200 dark:border-red-800/80 bg-red-50/50 dark:bg-red-950/25'
          : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          {isVerified ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          ) : isOffline ? (
            <WifiOff className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
          ) : isQuota ? (
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          ) : hasError ? (
            <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
          ) : (
            <Clock className="w-5 h-5 text-zinc-500 dark:text-zinc-400 shrink-0 mt-0.5" />
          )}
          <div className="min-w-0">
            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {isVerified
                ? `Connected to ${adapter.name}`
                : hasError && diagnosis
                ? diagnosis.headline
                : `${adapter.name} — ${status}`}
            </div>
            <div className="text-xs text-zinc-600 dark:text-zinc-400 mt-0.5">
              Model:{' '}
              <span className="font-mono-tabular text-zinc-900 dark:text-zinc-200">
                {config.defaultModel || 'Not selected'}
              </span>{' '}
              · Last test: {formatLastTested(config.lastTestedAt)}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onTest}
            disabled={testing}
            className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
            Test connection
          </button>
          <button
            type="button"
            onClick={onChangeModel}
            className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
          >
            <Sliders className="w-3.5 h-3.5" />
            Change model
          </button>
          {canDisconnect && (
            <button
              type="button"
              onClick={onDisconnect}
              className="min-h-[40px] px-3 py-1.5 rounded-xl border border-red-200 dark:border-red-900 bg-white dark:bg-zinc-900 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1.5"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Disconnect
            </button>
          )}
        </div>
      </div>

      {/* Actionable error diagnosis (credential-scrubbed) */}
      {hasError && diagnosis && (
        <div className="rounded-xl border border-red-200/80 dark:border-red-900/60 bg-white/80 dark:bg-zinc-900/70 p-3 space-y-1 text-xs text-red-900 dark:text-red-200">
          <div>{diagnosis.explanation}</div>
          <div className="text-zinc-700 dark:text-zinc-300">
            <span className="font-semibold">What to try:</span> {diagnosis.actionHint}
          </div>
        </div>
      )}

      <div className="flex items-start gap-2 text-[11px] text-zinc-600 dark:text-zinc-400">
        <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
        <span>
          Keys stay in session RAM only and clear on refresh. {GENERAL_API_COST_WARNING}
        </span>
      </div>
    </div>
  );
};
