import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Laptop,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import { AI_HOST_COMPATIBILITY_REGISTRY } from '../../services/mcp/aiHostRegistry';
import { defaultBrowserCompanionClient } from '../../services/connectors/browser/browserCompanionClient';
import {
  buildUnifiedDiagnosticsReport,
  UnifiedDiagnosticsReport,
} from '../../services/diagnostics/readinessDiagnostics';

export const ONBOARDING_PREF_KEY = 'novel_agent_onboarding_v1';

interface OnboardingWizardModalProps {
  open: boolean;
  onClose: (skipped?: boolean) => void;
  onNavigateSection: (section: 'services' | 'hosts' | 'permissions' | 'diagnostics') => void;
}

const TOTAL_STEPS = 4;

export function markOnboardingDismissed(mode: 'completed' | 'skipped'): void {
  try {
    globalThis.localStorage?.setItem(
      ONBOARDING_PREF_KEY,
      JSON.stringify({ status: mode, updatedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota/privacy restrictions
  }
}

export const OnboardingWizardModal: React.FC<OnboardingWizardModalProps> = ({
  open,
  onClose,
  onNavigateSection,
}) => {
  const [step, setStep] = useState(1);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<UnifiedDiagnosticsReport | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogAccessibility(open, dialogRef, () => {
    markOnboardingDismissed('skipped');
    onClose(true);
  });

  const supportedHosts = useMemo(
    () => AI_HOST_COMPATIBILITY_REGISTRY.filter((h) => h.supported),
    []
  );
  const unsupportedHosts = useMemo(
    () => AI_HOST_COMPATIBILITY_REGISTRY.filter((h) => !h.supported),
    []
  );

  if (!open) return null;

  const handleSkip = () => {
    markOnboardingDismissed('skipped');
    onClose(true);
  };

  const handleFinish = () => {
    markOnboardingDismissed('completed');
    onClose(false);
  };

  const handleRunReadinessCheck = async () => {
    setChecking(true);
    try {
      const health = await defaultBrowserCompanionClient.checkHealth();
      setReport(
        buildUnifiedDiagnosticsReport({
          companionHealth: health,
          companionPaired: health.paired,
        })
      );
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/50"
      role="presentation"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-xl flex flex-col"
      >
        <div className="px-4 sm:px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div>
            <h2 id="onboarding-title" className="font-display text-lg font-semibold">
              Welcome to Novel Agent
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Guided Setup · Step {step} of {TOTAL_STEPS}
            </p>
          </div>
          <button
            type="button"
            onClick={handleSkip}
            aria-label="Skip setup"
            className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
          >
            <X className="w-3.5 h-3.5" />
            Skip Setup
          </button>
        </div>

        <div className="p-4 sm:p-6 space-y-4 flex-1 text-sm">
          {step === 1 && (
            <div className="space-y-3">
              <p className="font-semibold text-base">What Novel Agent Does</p>
              <p className="text-xs sm:text-sm text-zinc-600 dark:text-zinc-300 leading-relaxed">
                Novel Agent is your <strong>secure execution, permissions, verification, and recovery layer</strong> for AI tools.
                External AI hosts handle reasoning — Novel Agent checks permissions, runs only approved tasks, verifies results, and keeps your secrets strictly in RAM.
              </p>
              <ul className="space-y-2 text-xs text-zinc-700 dark:text-zinc-300">
                <li className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  <strong>Local-First &amp; Private:</strong> No mandatory backend, no automatic uploads, no mandatory paid API.
                </li>
                <li className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  <strong>Honest Statuses:</strong> Services are never marked Connected or Tested until genuinely authenticated and verified.
                </li>
                <li className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  <strong>Safe Defaults:</strong> Remote writes stay disabled (<code>ENABLE_REMOTE_WRITES=false</code>).
                </li>
              </ul>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <p className="font-semibold text-base">Supported AI Hosts &amp; Connected Services</p>
              <div className="space-y-1.5 text-xs">
                <div className="font-medium text-zinc-500">MCP-Capable Hosts (configure HTTPS endpoint when deployed):</div>
                <div className="flex flex-wrap gap-1.5">
                  {supportedHosts.map((h) => (
                    <span
                      key={h.id}
                      className="px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950"
                    >
                      {h.name}
                    </span>
                  ))}
                </div>
                {unsupportedHosts.map((h) => (
                  <p key={h.id} className="text-amber-700 dark:text-amber-400 pt-1">
                    <strong>{h.name}:</strong> Unsupported — cannot connect directly to arbitrary custom MCP servers.
                  </p>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 text-xs">
                <div className="p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800">
                  <strong>Local Files:</strong> Ready in browser RAM (zero arbitrary disk access).
                </div>
                <div className="p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800">
                  <strong>GitHub &amp; Cloudflare:</strong> Read-only when you provide a RAM-only token.
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <p className="font-semibold text-base">Permissions, Approvals &amp; Optional Local Companion</p>
              <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 space-y-1.5 text-xs">
                <div className="flex items-center gap-2 font-semibold">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  Human Approval Required
                </div>
                <p className="text-zinc-600 dark:text-zinc-400">
                  Sensitive actions (clicks, form submissions, downloads, writes) require explicit single-use approval. Novel Agent never bypasses logins or CAPTCHAs.
                </p>
              </div>
              <div className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 space-y-1.5 text-xs">
                <div className="flex items-center gap-2 font-semibold">
                  <Laptop className="w-4 h-4 text-zinc-600 dark:text-zinc-300" />
                  Optional Desktop Local Companion (127.0.0.1)
                </div>
                <p className="text-zinc-600 dark:text-zinc-400">
                  Only needed for isolated Playwright browser automation on <strong>Windows, macOS, or Linux</strong>. Start manually using <code>companion/scripts/start-companion.sh</code> or <code>.bat</code>.
                </p>
                <p className="text-zinc-600 dark:text-zinc-400">
                  <strong>Android PWA:</strong> Cannot run the desktop companion or control the phone OS directly. Core PWA features work normally without it.
                </p>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-base">Safe System Readiness Check</p>
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void handleRunReadinessCheck()}
                  className="min-h-[48px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold disabled:opacity-60"
                >
                  {checking ? 'Checking…' : 'Run Readiness Check'}
                </button>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Runs real local read-only checks (zero writes, zero background polling, zero fake Connected badges).
              </p>

              {report && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    Ready: <strong>{report.readyCount}</strong> · Requires Setup: <strong>{report.setupNeededCount}</strong> · Unsupported: <strong>{report.unsupportedCount}</strong>
                  </div>
                  <ul className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                    {report.items.map((item) => {
                      const ready = item.state === 'Connected' || item.state === 'Tested';
                      return (
                        <li
                          key={item.id}
                          className="flex items-start gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs"
                        >
                          {ready ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                          ) : (
                            <CircleAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0">
                            <div className="font-semibold">
                              {item.label}: <span className="font-normal text-zinc-600 dark:text-zinc-400">{item.state}</span>
                            </div>
                            <div className="text-zinc-500 dark:text-zinc-400 break-words">{item.explanation}</div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    handleFinish();
                    onNavigateSection('diagnostics');
                  }}
                  className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
                >
                  Open Full Diagnostics
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleFinish();
                    onNavigateSection('services');
                  }}
                  className="min-h-[48px] px-3.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
                >
                  Open Connected Services
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="px-4 sm:px-6 py-3 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={step === 1}
            onClick={() => setStep((s) => Math.max(1, s - 1))}
            className="min-h-[48px] px-4 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back
          </button>

          {step < TOTAL_STEPS ? (
            <button
              type="button"
              onClick={() => setStep((s) => Math.min(TOTAL_STEPS, s + 1))}
              className="min-h-[48px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1"
            >
              Next
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleFinish}
              className="min-h-[48px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold"
            >
              Finish Setup
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
