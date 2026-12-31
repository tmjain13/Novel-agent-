import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BookOpen,
  Globe,
  Key,
  ListChecks,
  Menu,
  MessageSquare,
  Moon,
  MoonStar,
  Plug,
  ShieldCheck,
  Stethoscope,
  Sun,
  X,
} from 'lucide-react';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import { OfflineBanner } from '../PWAInstallButton';
import { AssistantChatMessage, AssistantChatView } from './AssistantChatView';
import {
  evaluateContextUsage,
  GuardianSessionState,
  HostReportedUsage,
  listGuardianSessions,
  loadThresholdConfig,
} from '../../services/guardian/contextGuardian';
import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  AiHostId,
  evaluateAiHostLifecycle,
  generateHostSetupGuide,
} from '../../services/mcp/aiHostRegistry';
import { defaultConnectorRegistry } from '../../services/agent/connectorRegistry';
import { ensureBuiltInLocalConnectorReady } from '../../services/agent/connectorSdk';
import { ConnectorMetadata } from '../../services/agent/connectorTypes';
import { ensurePhase4ConnectorsRegistered } from '../../services/connectors/phase4Registry';
import { copyTextSafely } from '../../utils/browserCapabilities';

const ContextGuardianPanel = lazy(() =>
  import('./ContextGuardianPanel').then((m) => ({ default: m.ContextGuardianPanel }))
);
const PermissionControlCenter = lazy(() =>
  import('../agent/PermissionControlCenter').then((m) => ({ default: m.PermissionControlCenter }))
);
const ExecutionHistoryPanel = lazy(() =>
  import('./ExecutionHistoryPanel').then((m) => ({ default: m.ExecutionHistoryPanel }))
);
const ConnectionsHubPanel = lazy(() =>
  import('./ConnectionsHubPanel').then((m) => ({ default: m.ConnectionsHubPanel }))
);
const ReadinessDiagnosticsPanel = lazy(() =>
  import('./ReadinessDiagnosticsPanel').then((m) => ({ default: m.ReadinessDiagnosticsPanel }))
);
const OnboardingWizardModal = lazy(() =>
  import('./OnboardingWizardModal').then((m) => ({ default: m.OnboardingWizardModal }))
);
const NightShiftPanel = lazy(() =>
  import('./NightShiftPanel').then((m) => ({ default: m.NightShiftPanel }))
);

export type AssistantSection =
  | 'assistant'
  | 'night-shift'
  | 'executions'
  | 'services'
  | 'hosts'
  | 'diagnostics'
  | 'permissions'
  | 'guardian';

interface StandaloneAssistantShellProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenAIConnections: () => void;
  onOpenLegacyStudio: () => void;
}

const ONBOARDING_PREF_KEY = 'novel_agent_onboarding_v1';

function readOnboardingDismissed(): boolean {
  try {
    return Boolean(globalThis.localStorage?.getItem(ONBOARDING_PREF_KEY));
  } catch {
    return true;
  }
}

function dismissOnboardingPreference(): void {
  try {
    globalThis.localStorage?.setItem(
      ONBOARDING_PREF_KEY,
      JSON.stringify({ status: 'skipped', updatedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota/privacy restrictions
  }
}

const NAV_ITEMS: Array<{ id: AssistantSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'assistant', label: 'Assistant', icon: MessageSquare },
  { id: 'night-shift', label: 'Night Shift', icon: MoonStar },
  { id: 'executions', label: 'Executions', icon: ListChecks },
  { id: 'services', label: 'Connected Services', icon: Plug },
  { id: 'hosts', label: 'AI Hosts', icon: Globe },
  { id: 'diagnostics', label: 'Diagnostics', icon: Stethoscope },
  { id: 'permissions', label: 'Permissions', icon: ShieldCheck },
  { id: 'guardian', label: 'Context Guardian', icon: Activity },
];

export const StandaloneAssistantShell: React.FC<StandaloneAssistantShellProps> = ({
  theme,
  onToggleTheme,
  onOpenAIConnections,
  onOpenLegacyStudio,
}) => {
  const [section, setSection] = useState<AssistantSection>('assistant');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(mobileNavOpen, mobileDrawerRef, () => setMobileNavOpen(false));

  // Assistant chat & Context Guardian shared telemetry
  const [messages, setMessages] = useState<AssistantChatMessage[]>([]);
  const [activeHostId, setActiveHostId] = useState<string>('chatgpt');
  const [activeModelId, setActiveModelId] = useState<string>('gpt-4o');
  const [reportedUsage, setReportedUsage] = useState<HostReportedUsage | null>(null);
  const [savedSessions, setSavedSessions] = useState<GuardianSessionState[]>([]);

  // Connected Services & AI Hosts state
  const [connectors, setConnectors] = useState<ConnectorMetadata[]>([]);
  const [selectedHost, setSelectedHost] = useState<AiHostId>('chatgpt');
  const [workerOrigin, setWorkerOrigin] = useState<string>('');
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => readOnboardingDismissed());

  useEffect(() => {
    void listGuardianSessions().then(setSavedSessions).catch(() => {});
    void ensureBuiltInLocalConnectorReady()
      .then(() => ensurePhase4ConnectorsRegistered(defaultConnectorRegistry, 'local_user'))
      .then(() => setConnectors(defaultConnectorRegistry.listConnectors()))
      .catch(() => {});
  }, []);

  const contextQuickSnapshot = evaluateContextUsage({
    modelId: activeModelId,
    hostId: activeHostId,
    reportedUsage,
    messages,
    thresholds: loadThresholdConfig(),
  });

  const setupGuide = generateHostSetupGuide(selectedHost, workerOrigin || null);

  const activeNavLabel = NAV_ITEMS.find((n) => n.id === section)?.label || 'Assistant';

  const sidebarContent = (isMobileDrawer = false) => (
    <aside
      aria-label="Novel Agent navigation"
      className="h-full flex flex-col bg-white dark:bg-zinc-900 border-r border-zinc-200 dark:border-zinc-800 text-zinc-900 dark:text-zinc-100"
    >
      <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between">
        <div className="font-display font-bold text-base tracking-tight whitespace-nowrap shrink-0">
          Novel Agent
        </div>
        {isMobileDrawer && (
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation"
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 md:hidden"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      <nav aria-label="Primary workspace sections" className="flex-1 p-3 space-y-1 overflow-y-auto">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                setSection(item.id);
                if (isMobileDrawer) setMobileNavOpen(false);
              }}
              className={`w-full min-h-[48px] px-3 py-2 rounded-lg flex items-center gap-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                  : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}

        {/* Context Guardian Quick Readout */}
        <div className="mt-4 pt-4 border-t border-zinc-200 dark:border-zinc-800 space-y-1 px-2">
          <div className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">Context Status</div>
          <div className="text-xs font-mono-tabular text-zinc-800 dark:text-zinc-200">
            {contextQuickSnapshot.sourceLabel} ·{' '}
            {contextQuickSnapshot.utilizationPercent !== null
              ? `${contextQuickSnapshot.utilizationPercent}%`
              : 'Unknown'}
          </div>
          <button
            type="button"
            onClick={() => {
              setSection('guardian');
              if (isMobileDrawer) setMobileNavOpen(false);
            }}
            className="w-full min-h-[44px] flex items-center text-xs text-indigo-700 dark:text-indigo-400 hover:underline font-medium text-left"
          >
            Open Context Guardian
          </button>
          <button
            type="button"
            onClick={() => {
              setOnboardingOpen(true);
              if (isMobileDrawer) setMobileNavOpen(false);
            }}
            className="w-full min-h-[44px] flex items-center text-xs text-zinc-600 dark:text-zinc-400 hover:underline font-medium text-left"
          >
            First-Run Setup Guide
          </button>
        </div>
      </nav>

      <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 space-y-1.5">
        <button
          type="button"
          onClick={() => {
            if (isMobileDrawer) setMobileNavOpen(false);
            onOpenAIConnections();
          }}
          className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-2 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
        >
          <Key className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
          AI Connections
        </button>
        <button
          type="button"
          onClick={() => {
            if (isMobileDrawer) setMobileNavOpen(false);
            onOpenLegacyStudio();
          }}
          className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-2 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
        >
          <BookOpen className="w-3.5 h-3.5" />
          Open Legacy Novel Studio
        </button>
      </div>
    </aside>
  );

  return (
    <div className="h-screen supports-[height:100dvh]:h-[100dvh] flex flex-col bg-[#FAF9F6] dark:bg-[#111113] text-zinc-900 dark:text-zinc-100 overflow-hidden">
      <OfflineBanner />

      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="hidden md:block w-64 shrink-0 h-full">{sidebarContent(false)}</div>

        {mobileNavOpen && (
          <div
            ref={mobileDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Workspace Navigation"
            className="fixed inset-0 z-50 md:hidden flex"
          >
            <div className="w-64 max-w-[85vw] h-full shadow-2xl">{sidebarContent(true)}</div>
            <div className="flex-1 bg-black/50" onClick={() => setMobileNavOpen(false)} />
          </div>
        )}

        <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
          {/* Top Header Bar: 3 clean zones */}
          <header className="min-h-16 px-3 sm:px-6 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex items-center justify-between gap-2 sm:gap-4 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation menu"
                aria-expanded={mobileNavOpen}
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-lg text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 md:hidden shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>
              <span className="font-display font-semibold text-sm sm:text-base truncate whitespace-nowrap">
                Novel Agent / {activeNavLabel}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onToggleTheme}
                aria-label="Toggle Light/Dark Theme"
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={onOpenAIConnections}
                className="min-h-[48px] px-3.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Key className="w-3.5 h-3.5" />
                AI Keys
              </button>
            </div>
          </header>

          <main className="flex-1 overflow-y-auto">
            {section === 'assistant' && !onboardingDismissed && (
              <div
                role="region"
                aria-label="First-run setup guide"
                className="max-w-6xl mx-auto px-4 sm:px-6 pt-4"
              >
                <div className="p-3.5 sm:p-4 rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/70 dark:bg-indigo-950/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      New to Novel Agent?
                    </p>
                    <p className="text-xs text-zinc-600 dark:text-zinc-300">
                      Take a quick 4-step local setup tour or skip straight to the Assistant. Remote writes stay disabled.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setOnboardingOpen(true)}
                      className="min-h-[48px] px-4 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold whitespace-nowrap"
                    >
                      Start Setup Guide
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        dismissOnboardingPreference();
                        setOnboardingDismissed(true);
                      }}
                      className="min-h-[48px] px-4 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-200 text-xs font-medium whitespace-nowrap hover:bg-zinc-50 dark:hover:bg-zinc-800"
                    >
                      Skip Setup
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'assistant' && (
              <AssistantChatView
                messages={messages}
                onMessagesChange={setMessages}
                onTelemetryUpdate={(t) => {
                  setActiveHostId(t.hostId);
                  setActiveModelId(t.modelId);
                  setReportedUsage(t.reportedUsage);
                }}
                onOpenAIConnections={onOpenAIConnections}
                onOpenPermissions={() => setSection('permissions')}
                onOpenContextGuardian={() => setSection('guardian')}
              />
            )}

            {section === 'night-shift' && (
              <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading Night Shift...</div>}>
                <NightShiftPanel />
              </Suspense>
            )}

            {section === 'executions' && (
              <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading Execution Engine...</div>}>
                <ExecutionHistoryPanel />
              </Suspense>
            )}

            {section === 'services' && (
              <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading Connected Services...</div>}>
                <ConnectionsHubPanel
                  connectors={connectors}
                  onOpenPermissions={() => setSection('permissions')}
                  onConnectorsRefreshed={setConnectors}
                />
              </Suspense>
            )}

            {section === 'hosts' && (
              <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-5">
                <div>
                  <h1 className="font-display text-xl sm:text-2xl font-semibold">AI Hosts Compatibility</h1>
                  <p className="text-sm text-zinc-600 dark:text-zinc-400">
                    Honest protocol readiness across external AI hosts. Hosts marked Not Live-Tested require deployed HTTPS staging before live confirmation.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {AI_HOST_COMPATIBILITY_REGISTRY.map((host) => {
                    const selected = selectedHost === host.id;
                    const lifecycle = evaluateAiHostLifecycle(host, {
                      hasConfiguredOrigin: workerOrigin.trim().startsWith('https://'),
                    });
                    return (
                      <button
                        key={host.id}
                        type="button"
                        onClick={() => setSelectedHost(host.id)}
                        className={`text-left p-4 rounded-xl border space-y-2 transition-colors ${
                          selected
                            ? 'border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/20'
                            : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold">{host.name}</span>
                          <span
                            className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded border ${
                              lifecycle.stage === 'Unsupported'
                                ? 'border-red-300 dark:border-red-800 text-red-700 dark:text-red-300'
                                : lifecycle.stage === 'Configured'
                                  ? 'border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300'
                                  : 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
                            }`}
                          >
                            {lifecycle.stage}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1.5 text-[10px] font-mono-tabular">
                          {(
                            [
                              ['Registered', lifecycle.badges.registered],
                              ['Configured', lifecycle.badges.configured],
                              ['Authenticated', lifecycle.badges.authenticated],
                              ['Connected', lifecycle.badges.connected],
                              ['Tested', lifecycle.badges.tested],
                            ] as const
                          ).map(([label, active]) => (
                            <span
                              key={label}
                              className={
                                active
                                  ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                                  : 'text-zinc-400 dark:text-zinc-600'
                              }
                            >
                              {active ? '✓' : '○'} {label}
                            </span>
                          ))}
                        </div>
                        <p className="text-xs text-zinc-600 dark:text-zinc-400">{host.sessionBehavior}</p>
                        <p className="text-[11px] text-zinc-500">{lifecycle.reason}</p>
                      </button>
                    );
                  })}
                </div>

                <div className="p-4 sm:p-5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold">Setup Guide — {setupGuide.hostName}</h2>
                    <span className="text-xs text-zinc-500">Zero secrets in config snippets</span>
                  </div>
                  <div>
                    <label htmlFor="assistant-worker-origin" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400 mb-1">
                      Staging / Worker HTTPS Origin (Optional)
                    </label>
                    <input
                      id="assistant-worker-origin"
                      type="url"
                      value={workerOrigin}
                      onChange={(e) => setWorkerOrigin(e.target.value)}
                      placeholder="https://your-staging-pages-origin.pages.dev"
                      className="w-full min-h-[48px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs text-zinc-600 dark:text-zinc-400">
                    <div>
                      <strong>Direct MCP:</strong> {setupGuide.directMcpSupport ? 'Supported' : 'Unsupported'}
                    </div>
                    <div>
                      <strong>Transport:</strong> {setupGuide.transport}
                    </div>
                    <div>
                      <strong>Auth:</strong> {setupGuide.authMethod}
                    </div>
                  </div>
                  <ol className="list-decimal list-inside space-y-1 text-xs text-zinc-700 dark:text-zinc-300">
                    {setupGuide.steps.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ol>
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-1">
                    <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">How to Verify Connection</div>
                    <ul className="list-disc list-inside space-y-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                      {setupGuide.verificationSteps.map((v, idx) => (
                        <li key={idx}>{v}</li>
                      ))}
                    </ul>
                  </div>
                  {setupGuide.configSnippet && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-zinc-500">MCP Config Snippet</span>
                        <button
                          type="button"
                          onClick={async () => {
                            if (!setupGuide.configSnippet) return;
                            const ok = await copyTextSafely(setupGuide.configSnippet);
                            if (ok) {
                              setCopiedSnippet(true);
                              setTimeout(() => setCopiedSnippet(false), 1600);
                            }
                          }}
                          className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          {copiedSnippet ? 'Copied' : 'Copy Snippet'}
                        </button>
                      </div>
                      <pre className="p-3 rounded-lg bg-zinc-950 text-zinc-100 text-xs overflow-x-auto">
                        {setupGuide.configSnippet}
                      </pre>
                    </div>
                  )}
                </div>
              </div>
            )}

            {section === 'diagnostics' && (
              <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading Diagnostics...</div>}>
                <ReadinessDiagnosticsPanel
                  onOpenOnboarding={() => setOnboardingOpen(true)}
                  onOpenServices={() => setSection('services')}
                />
              </Suspense>
            )}

            {section === 'permissions' && (
              <div className="max-w-5xl mx-auto p-4 sm:p-6">
                <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading permissions &amp; connections...</div>}>
                  <PermissionControlCenter />
                </Suspense>
              </div>
            )}

            {section === 'guardian' && (
              <Suspense fallback={<div className="p-6 text-xs text-zinc-500">Loading Context Guardian...</div>}>
                <ContextGuardianPanel
                  projectName="Novel Agent"
                  messages={messages}
                  activeHostId={activeHostId}
                  activeModelId={activeModelId}
                  reportedUsage={reportedUsage}
                  savedSessions={savedSessions}
                  onSessionsChanged={setSavedSessions}
                  onRestoreSession={(sess) => {
                    setActiveHostId(sess.hostId);
                    setActiveModelId(sess.modelId);
                    setReportedUsage(sess.reportedUsage);
                    if (sess.messages.length > 0) {
                      setMessages(
                        sess.messages.map((m, idx) => ({
                          ...m,
                          id: `restored_${idx}_${Date.now()}`,
                        }))
                      );
                    }
                  }}
                />
              </Suspense>
            )}
          </main>
        </div>
      </div>

      {onboardingOpen && (
        <Suspense fallback={null}>
          <OnboardingWizardModal
            open={onboardingOpen}
            onClose={() => {
              setOnboardingOpen(false);
              setOnboardingDismissed(readOnboardingDismissed());
            }}
            onNavigateSection={(target) => setSection(target)}
          />
        </Suspense>
      )}
    </div>
  );
};
