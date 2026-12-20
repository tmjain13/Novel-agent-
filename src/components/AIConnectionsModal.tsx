import React, { useState, useRef } from 'react';
import {
  X,
  Key,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  ExternalLink,
  Search,
  Trash2,
  Sliders,
  Star,
  BookOpen,
  Info,
  Sparkles,
  ArrowRight,
  Lock,
} from 'lucide-react';
import { AIProviderId, GlobalAIState, WritingTaskType, Novel, ProviderConnectionStatus, ProviderConfig } from '../types';
import { StorageService } from '../db/storage';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import {
  PROVIDER_CATALOG,
  listProviderModels,
  testProviderConnection,
  getProviderConnectionStatus,
  runGuidedProviderDiagnostic,
  DiscoveredModel,
  GuidedDiagnosticStep,
} from '../services/ai/providerRegistry';
import {
  PROVIDER_ORDER as ADAPTER_PROVIDER_ORDER,
  GENERAL_API_COST_WARNING,
  classifyConnectionError,
  getProviderAdapter,
} from '../services/ai/providerAdapters';
import { HelpMeChoosePanel } from './smart-connect/HelpMeChoosePanel';
import { SmartConnectWizard, WizardEntryMode } from './smart-connect/SmartConnectWizard';
import { ConnectionHealthCard } from './smart-connect/ConnectionHealthCard';

interface AIConnectionsModalProps {
  activeProject: Novel | null;
  onUpdateProject: (updated: Novel) => void;
  onClose: () => void;
  initialProviderId?: AIProviderId;
  initialWizardMode?: WizardEntryMode | null;
  oauthNotice?: { ok: boolean; text: string } | null;
  onClearOAuthNotice?: () => void;
}

const PROVIDER_ORDER: AIProviderId[] = ADAPTER_PROVIDER_ORDER;

const TASK_LABELS: { id: WritingTaskType; label: string }[] = [
  { id: 'planner', label: 'Planner Mode' },
  { id: 'writer', label: 'Writer Mode' },
  { id: 'editor', label: 'Editor Mode' },
  { id: 'continuity', label: 'Continuity Guardian' },
  { id: 'writers-room', label: "Writers' Room" },
];

function statusColorClass(status: ProviderConnectionStatus): string {
  if (status === 'Verified Working') return 'text-emerald-700 dark:text-emerald-400';
  if (status === 'Configured, Not Tested') return 'text-amber-700 dark:text-amber-400';
  return 'text-zinc-500 dark:text-zinc-400';
}

export const AIConnectionsModal: React.FC<AIConnectionsModalProps> = ({
  activeProject,
  onUpdateProject,
  onClose,
  initialProviderId,
  initialWizardMode = null,
  oauthNotice = null,
  onClearOAuthNotice,
}) => {
  const [aiState, setAiState] = useState<GlobalAIState>(() => StorageService.getGlobalAIState());
  const startProvider = initialProviderId || aiState.defaultProviderId;
  const [selectedProvider, setSelectedProvider] = useState<AIProviderId>(startProvider);
  const [keyInput, setKeyInput] = useState<string>(() => StorageService.getProviderApiKey(startProvider));
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, DiscoveredModel[]>>({});
  const [modelSearch, setModelSearch] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(oauthNotice);
  const [tab, setTab] = useState<'smart' | 'providers' | 'live-test' | 'routing'>('smart');
  const [smartView, setSmartView] = useState<'home' | 'choose' | 'wizard'>(
    initialWizardMode ? 'wizard' : 'home'
  );
  const [wizardMode, setWizardMode] = useState<WizardEntryMode>(initialWizardMode || 'auto');
  const [diagnosticRunning, setDiagnosticRunning] = useState(false);
  const [diagnosticSteps, setDiagnosticSteps] = useState<GuidedDiagnosticStep[]>([]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(true, dialogRef);

  const meta = PROVIDER_CATALOG[selectedProvider];
  const providerConfig = aiState.providers[selectedProvider];
  const hasSavedSessionKey = Boolean(StorageService.getProviderApiKey(selectedProvider));
  const currentTierStatus = getProviderConnectionStatus(
    selectedProvider,
    providerConfig,
    hasSavedSessionKey || Boolean(keyInput.trim())
  );
  const favoriteModels = providerConfig.favoriteModels || [];

  const switchProviderTab = (pid: AIProviderId) => {
    setSelectedProvider(pid);
    setKeyInput(StorageService.getProviderApiKey(pid));
    setStatusMsg(null);
    setModelSearch('');
  };

  const openWizardFor = (pid: AIProviderId, mode: WizardEntryMode = 'auto') => {
    switchProviderTab(pid);
    setWizardMode(mode);
    setTab('smart');
    setSmartView('wizard');
  };

  const updateProviderConfigFor = (pid: AIProviderId, patch: Partial<ProviderConfig>) => {
    setAiState((prev) => {
      const next: GlobalAIState = {
        ...prev,
        providers: {
          ...prev.providers,
          [pid]: {
            ...prev.providers[pid],
            ...patch,
          },
        },
      };
      StorageService.saveGlobalAIState(next);
      return next;
    });
  };

  const updateProviderConfig = (patch: Partial<typeof providerConfig>) => {
    updateProviderConfigFor(selectedProvider, patch);
  };

  const handleDisconnectFor = (pid: AIProviderId) => {
    StorageService.clearProviderApiKey(pid);
    if (pid === selectedProvider) {
      setKeyInput('');
    }
    updateProviderConfigFor(pid, {
      connectionStatus: 'untested',
      lastErrorCategory: undefined,
      lastErrorSummary: undefined,
    });
    setStatusMsg({ ok: true, text: `Disconnected ${PROVIDER_CATALOG[pid].name} key from session memory.` });
  };

  const handleTestFor = async (pid: AIProviderId) => {
    switchProviderTab(pid);
    setTesting(true);
    setStatusMsg(null);
    const key = StorageService.getProviderApiKey(pid).trim();
    const cfg = aiState.providers[pid];
    const res = await testProviderConnection(pid, key, cfg.defaultModel, cfg.baseUrl);
    if (res.success) {
      updateProviderConfigFor(pid, {
        connectionStatus: 'connected',
        lastTestedAt: Date.now(),
        lastErrorCategory: undefined,
        lastErrorSummary: undefined,
      });
    } else {
      const diag = classifyConnectionError(res.message, pid, key);
      updateProviderConfigFor(pid, {
        connectionStatus: 'error',
        lastTestedAt: Date.now(),
        lastErrorCategory: diag.category,
        lastErrorSummary: diag.sanitizedDetail,
      });
    }
    setStatusMsg({ ok: res.success, text: res.message });
    setTesting(false);
  };

  const handleDiscoverFor = async (pid: AIProviderId) => {
    switchProviderTab(pid);
    setFetchingModels(true);
    setStatusMsg(null);
    const key = StorageService.getProviderApiKey(pid);
    const cfg = aiState.providers[pid];
    try {
      const models = await listProviderModels(pid, key, cfg.baseUrl);
      setDiscoveredModels((prev) => ({ ...prev, [pid]: models }));
      if (models.length > 0 && !cfg.defaultModel) {
        updateProviderConfigFor(pid, { defaultModel: models[0].id });
      }
      setStatusMsg({
        ok: true,
        text: `Discovered ${models.length} model(s) from ${PROVIDER_CATALOG[pid].name}.`,
      });
    } catch (err) {
      setStatusMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to discover models.',
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleToggleFavoriteModel = (modelId: string) => {
    const clean = modelId.trim();
    if (!clean) return;
    const exists = favoriteModels.includes(clean);
    const nextFavs = exists
      ? favoriteModels.filter((m) => m !== clean)
      : [clean, ...favoriteModels].slice(0, 12);
    updateProviderConfig({ favoriteModels: nextFavs });
  };

  const handleSaveKey = (e: React.FormEvent) => {
    e.preventDefault();
    StorageService.setProviderApiKey(selectedProvider, keyInput);
    const trimmedModel = providerConfig.defaultModel.trim();
    const recent = trimmedModel
      ? Array.from(new Set([trimmedModel, ...(providerConfig.recentModels || [])])).slice(0, 8)
      : providerConfig.recentModels || [];
    updateProviderConfig({ recentModels: recent });
    setStatusMsg({
      ok: true,
      text: `${meta.name} settings saved for this session. API keys stay in session RAM only and clear on refresh.`,
    });
  };

  const handleClearKey = () => {
    handleDisconnectFor(selectedProvider);
  };

  const handleTest = async () => {
    setTesting(true);
    setStatusMsg(null);
    if (keyInput.trim()) {
      StorageService.setProviderApiKey(selectedProvider, keyInput);
    }
    const res = await testProviderConnection(
      selectedProvider,
      keyInput.trim(),
      providerConfig.defaultModel,
      providerConfig.baseUrl
    );
    if (res.success) {
      updateProviderConfig({
        connectionStatus: 'connected',
        lastTestedAt: Date.now(),
        lastErrorCategory: undefined,
        lastErrorSummary: undefined,
      });
    } else {
      const diag = classifyConnectionError(res.message, selectedProvider, keyInput.trim());
      updateProviderConfig({
        connectionStatus: 'error',
        lastTestedAt: Date.now(),
        lastErrorCategory: diag.category,
        lastErrorSummary: diag.sanitizedDetail,
      });
    }
    setStatusMsg({ ok: res.success, text: res.message });
    setTesting(false);
  };

  const handleDiscoverModels = async () => {
    setFetchingModels(true);
    setStatusMsg(null);
    try {
      const models = await listProviderModels(selectedProvider, keyInput, providerConfig.baseUrl);
      setDiscoveredModels((prev) => ({ ...prev, [selectedProvider]: models }));
      if (models.length > 0 && !providerConfig.defaultModel) {
        updateProviderConfig({ defaultModel: models[0].id });
      }
      setStatusMsg({ ok: true, text: `Loaded ${models.length} models from ${meta.name}.` });
    } catch (err) {
      setStatusMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to fetch models.',
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleRunGuidedDiagnostic = async () => {
    setDiagnosticRunning(true);
    setDiagnosticSteps([]);
    if (keyInput.trim()) {
      StorageService.setProviderApiKey(selectedProvider, keyInput);
    }
    try {
      const res = await runGuidedProviderDiagnostic({
        providerId: selectedProvider,
        apiKey: keyInput.trim(),
        model: providerConfig.defaultModel,
        baseUrl: providerConfig.baseUrl,
        onStepUpdate: (steps) => setDiagnosticSteps(steps),
      });
      updateProviderConfig({
        connectionStatus: res.overallSuccess ? 'connected' : 'error',
        lastTestedAt: Date.now(),
        ...(res.overallSuccess
          ? { lastErrorCategory: undefined, lastErrorSummary: undefined }
          : {}),
      });
    } finally {
      setDiagnosticRunning(false);
    }
  };

  const handleSetDefaultProvider = (pid: AIProviderId) => {
    setAiState((prev) => {
      const next: GlobalAIState = { ...prev, defaultProviderId: pid };
      StorageService.saveGlobalAIState(next);
      return next;
    });
  };

  const handleTaskRouteChange = (task: WritingTaskType, providerId: AIProviderId, model?: string) => {
    const chosenModel = model ?? aiState.providers[providerId]?.defaultModel ?? '';
    const next: GlobalAIState = {
      ...aiState,
      taskRouting: {
        ...aiState.taskRouting,
        [task]: { providerId, model: chosenModel },
      },
    };
    setAiState(next);
    StorageService.saveGlobalAIState(next);
  };

  const modelsList = (discoveredModels[selectedProvider] || []).filter(
    (m) =>
      !modelSearch.trim() ||
      m.id.toLowerCase().includes(modelSearch.toLowerCase()) ||
      m.label.toLowerCase().includes(modelSearch.toLowerCase())
  );

  const defaultProviderId = aiState.defaultProviderId;
  const defaultProviderCfg = aiState.providers[defaultProviderId];
  const defaultHasKey = Boolean(StorageService.getProviderApiKey(defaultProviderId));
  const defaultStatus = getProviderConnectionStatus(
    defaultProviderId,
    defaultProviderCfg,
    defaultHasKey
  );

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Smart AI Connect"
      className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
    >
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-t-3xl sm:rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 shrink-0 gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                Smart AI Connect
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                Your own AI credentials · Session RAM only · Clears on refresh
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close AI Connections"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Sub-tabs */}
        <div
          role="tablist"
          aria-label="AI Connection Sections"
          className="px-4 sm:px-6 pt-2 border-b border-zinc-200 dark:border-zinc-800 flex items-center gap-1 overflow-x-auto shrink-0"
        >
          <button
            role="tab"
            aria-selected={tab === 'smart'}
            onClick={() => setTab('smart')}
            className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              tab === 'smart'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" /> Connect Your AI
          </button>
          <button
            role="tab"
            aria-selected={tab === 'providers'}
            onClick={() => setTab('providers')}
            className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
              tab === 'providers'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            Advanced Setup
          </button>
          <button
            role="tab"
            aria-selected={tab === 'live-test'}
            onClick={() => setTab('live-test')}
            className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              tab === 'live-test'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" /> Guided Live Test
          </button>
          <button
            role="tab"
            aria-selected={tab === 'routing'}
            onClick={() => setTab('routing')}
            className={`min-h-[44px] px-3.5 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
              tab === 'routing'
                ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400'
                : 'border-transparent text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            <Sliders className="w-3.5 h-3.5" /> Task & Project Routing
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-6 overflow-y-auto flex-1">
          {tab === 'smart' ? (
            smartView === 'choose' ? (
              <HelpMeChoosePanel
                onBack={() => setSmartView('home')}
                onSelectProvider={(pid) => openWizardFor(pid, 'auto')}
              />
            ) : smartView === 'wizard' ? (
              <SmartConnectWizard
                providerId={selectedProvider}
                entryMode={wizardMode}
                config={providerConfig}
                oauthNotice={oauthNotice}
                onUpdateConfig={(patch) => updateProviderConfigFor(selectedProvider, patch)}
                onSetDefaultProvider={handleSetDefaultProvider}
                onDisconnect={() => handleDisconnectFor(selectedProvider)}
                onBack={() => {
                  onClearOAuthNotice?.();
                  setSmartView('home');
                }}
                onDone={() => {
                  onClearOAuthNotice?.();
                  onClose();
                }}
              />
            ) : (
              <div className="space-y-6">
                {/* Main Hero */}
                <div className="space-y-3">
                  <div>
                    <h3 className="font-display text-xl sm:text-2xl font-semibold text-zinc-900 dark:text-zinc-100">
                      Connect Your AI
                    </h3>
                    <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">
                      Choose your AI provider. We&apos;ll help you connect it in a few simple steps.
                    </p>
                  </div>

                  {/* Primary Quick Actions */}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openWizardFor(defaultProviderId, 'auto')}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <Sparkles className="w-3.5 h-3.5" /> Connect AI
                    </button>
                    <button
                      type="button"
                      onClick={() => setSmartView('choose')}
                      className="min-h-[44px] px-4 py-2 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-950/70 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      Help me choose
                    </button>
                    <button
                      type="button"
                      onClick={() => openWizardFor(selectedProvider, 'have-key')}
                      className="min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
                    >
                      <Key className="w-3.5 h-3.5" /> I already have an API key
                    </button>
                    <button
                      type="button"
                      onClick={() => openWizardFor(selectedProvider, 'need-key')}
                      className="min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
                    >
                      I don&apos;t have an API key
                    </button>
                  </div>
                </div>

                {/* Inline Status Banner */}
                {statusMsg && (
                  <div
                    role="status"
                    aria-live="polite"
                    className={`p-3 rounded-xl text-xs flex items-start gap-2 border ${
                      statusMsg.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                        : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
                    }`}
                  >
                    {statusMsg.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span>{statusMsg.text}</span>
                  </div>
                )}

                {/* Connection Health Card */}
                <ConnectionHealthCard
                  providerId={defaultProviderId}
                  config={defaultProviderCfg}
                  status={defaultStatus}
                  testing={testing && selectedProvider === defaultProviderId}
                  onTest={() => void handleTestFor(defaultProviderId)}
                  onChangeModel={() => {
                    switchProviderTab(defaultProviderId);
                    setTab('providers');
                  }}
                  onDisconnect={() => handleDisconnectFor(defaultProviderId)}
                  canDisconnect={defaultHasKey}
                />

                {/* Provider Cards */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wide">
                      Choose a Provider ({PROVIDER_ORDER.length})
                    </h4>
                    <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      API usage may incur charges from your provider
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {PROVIDER_ORDER.map((pid) => {
                      const adapter = getProviderAdapter(pid);
                      const cfg = aiState.providers[pid];
                      const hasKey = Boolean(StorageService.getProviderApiKey(pid));
                      const pStatus = getProviderConnectionStatus(pid, cfg, hasKey);
                      const isConnected = pStatus === 'Verified Working';
                      const isDefault = aiState.defaultProviderId === pid;
                      return (
                        <div
                          key={pid}
                          className={`rounded-2xl border p-4 flex flex-col justify-between gap-3 transition-colors ${
                            isConnected
                              ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20'
                              : isDefault
                              ? 'border-indigo-300 dark:border-indigo-800 bg-indigo-50/30 dark:bg-indigo-950/20'
                              : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900'
                          }`}
                        >
                          <div className="space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div
                                  className={`w-10 h-10 rounded-xl font-bold text-xs flex items-center justify-center shrink-0 ${adapter.badgeColorClass}`}
                                  aria-hidden="true"
                                >
                                  {adapter.monogram}
                                </div>
                                <div className="min-w-0">
                                  <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                                    {adapter.name}
                                  </div>
                                  <div className={`text-[11px] font-medium ${statusColorClass(pStatus)}`}>
                                    {isConnected ? 'Connected' : pStatus}
                                  </div>
                                </div>
                              </div>
                              {adapter.oauth.supported && (
                                <span
                                  title="Official OAuth PKCE supported"
                                  className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-300 inline-flex items-center gap-1 shrink-0"
                                >
                                  <Lock className="w-2.5 h-2.5" /> OAuth
                                </span>
                              )}
                            </div>

                            <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                              {adapter.description}
                            </p>
                          </div>

                          <div className="space-y-2 pt-1">
                            <button
                              type="button"
                              onClick={() => openWizardFor(pid, 'auto')}
                              className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5"
                            >
                              {isConnected ? 'Manage' : 'Connect'} {adapter.shortName}
                              <ArrowRight className="w-3.5 h-3.5" />
                            </button>

                            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
                              <button
                                type="button"
                                onClick={() => void handleDiscoverFor(pid)}
                                disabled={fetchingModels}
                                className="min-h-[32px] px-2 rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                              >
                                Discover models
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleTestFor(pid)}
                                disabled={testing}
                                className="min-h-[32px] px-2 rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                              >
                                Test
                              </button>
                              {hasKey && (
                                <button
                                  type="button"
                                  onClick={() => handleDisconnectFor(pid)}
                                  className="min-h-[32px] px-2 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                                >
                                  Disconnect
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Honest Privacy + Billing Footer */}
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-start gap-2 pt-1 border-t border-zinc-200 dark:border-zinc-800">
                  <Info className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {GENERAL_API_COST_WARNING} Prefer not to connect AI? Close this window anytime to continue writing offline in Manual Mode.
                  </span>
                </div>
              </div>
            )
          ) : tab === 'providers' ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {/* Provider List */}
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 px-2 pb-1">
                  Supported Providers (9)
                </div>
                {PROVIDER_ORDER.map((pid) => {
                  const p = PROVIDER_CATALOG[pid];
                  const cfg = aiState.providers[pid];
                  const hasKey = Boolean(StorageService.getProviderApiKey(pid));
                  const tierStatus = getProviderConnectionStatus(pid, cfg, hasKey);
                  const isDefault = aiState.defaultProviderId === pid;
                  const active = selectedProvider === pid;
                  return (
                    <button
                      key={pid}
                      type="button"
                      onClick={() => switchProviderTab(pid)}
                      className={`w-full min-h-[52px] px-3 py-2 rounded-xl text-left transition-colors border ${
                        active
                          ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-900 dark:text-indigo-100 border-indigo-300 dark:border-indigo-800'
                          : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800/70 border-transparent'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium truncate">{p.name}</span>
                        {isDefault && (
                          <span className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-400 shrink-0">
                            Default
                          </span>
                        )}
                      </div>
                      <div className={`text-[11px] truncate mt-0.5 ${statusColorClass(tierStatus)}`}>
                        {tierStatus} · {cfg?.defaultModel || 'No model'}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Selected Provider Form */}
              <form onSubmit={handleSaveKey} className="md:col-span-2 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                        {meta.name}
                      </h3>
                      <span className={`text-xs font-medium ${statusColorClass(currentTierStatus)}`}>
                        · {currentTierStatus}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{meta.keyGuide}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {meta.consoleUrl && (
                      <a
                        href={meta.consoleUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[36px] px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                      >
                        Console <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {meta.docsUrl && (
                      <a
                        href={meta.docsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[36px] px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                      >
                        Docs <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSetDefaultProvider(selectedProvider)}
                      disabled={aiState.defaultProviderId === selectedProvider}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200 disabled:opacity-50"
                    >
                      {aiState.defaultProviderId === selectedProvider ? 'Default Provider' : 'Set as Default'}
                    </button>
                  </div>
                </div>

                {/* Security Disclosure + Expandable Setup Steps */}
                <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 space-y-2 text-xs text-amber-950 dark:text-amber-200">
                  <div className="flex items-start gap-2.5">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <div className="flex-1">
                      <div>{meta.browserSecurityNote}</div>
                      <button
                        type="button"
                        onClick={() => setShowGuide(!showGuide)}
                        className="mt-1.5 font-medium text-indigo-800 dark:text-indigo-300 hover:underline inline-flex items-center gap-1"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        {showGuide ? 'Hide beginner setup & endpoint specs' : 'Show beginner setup steps & capabilities'}
                      </button>
                    </div>
                  </div>

                  {showGuide && (
                    <div className="pt-2 border-t border-amber-200/70 dark:border-amber-800/50 space-y-2 text-zinc-800 dark:text-zinc-200">
                      <div>
                        <div className="font-semibold mb-1">Step-by-step setup:</div>
                        <ol className="list-decimal pl-5 space-y-1">
                          {meta.beginnerSteps.map((step, i) => (
                            <li key={i}>{step}</li>
                          ))}
                        </ol>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px] text-zinc-600 dark:text-zinc-300">
                        <div><span className="font-semibold">Request Format:</span> {meta.requestFormat}</div>
                        <div><span className="font-semibold">Auth:</span> {meta.authFormat}</div>
                        <div><span className="font-semibold">Browser Policy:</span> {meta.browserAccessPolicy}</div>
                        <div><span className="font-semibold">Gateway Guidance:</span> {meta.gatewayRecommendation}</div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Endpoint URL if customizable */}
                {(selectedProvider === 'openai-compatible' ||
                  selectedProvider === 'ollama' ||
                  selectedProvider === 'deepseek' ||
                  selectedProvider === 'openai') && (
                  <div>
                    <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                      Endpoint Base URL {selectedProvider === 'openai' ? '(Optional personal gateway override)' : ''}
                    </label>
                    <input
                      type="url"
                      value={providerConfig.baseUrl || ''}
                      onChange={(e) => updateProviderConfig({ baseUrl: e.target.value })}
                      placeholder={meta.defaultBaseUrl || 'https://your-gateway.example/v1'}
                      className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100"
                    />
                  </div>
                )}

                {/* API Key Input */}
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    {meta.requiresKey ? 'API Key (Session Memory Only)' : 'API Key (Optional)'}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      autoComplete="off"
                      value={keyInput}
                      onChange={(e) => setKeyInput(e.target.value)}
                      placeholder={hasSavedSessionKey ? 'Key loaded in session memory' : 'Paste your personal API key...'}
                      className="flex-1 min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100"
                    />
                    {(hasSavedSessionKey || keyInput) && (
                      <button
                        type="button"
                        onClick={handleClearKey}
                        className="min-h-[44px] px-3 rounded-xl border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/50 text-xs font-medium flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Disconnect
                      </button>
                    )}
                  </div>
                </div>

                {/* Model Selection + Discovery + Favorites */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      Model ID (Enter manually or refresh catalogue)
                    </label>
                    {meta.supportsModelDiscovery && (
                      <button
                        type="button"
                        onClick={handleDiscoverModels}
                        disabled={fetchingModels}
                        className="text-xs font-medium text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
                      >
                        <RefreshCw className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''}`} />
                        Refresh Models
                      </button>
                    )}
                  </div>

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={providerConfig.defaultModel}
                      onChange={(e) => updateProviderConfig({ defaultModel: e.target.value })}
                      placeholder="e.g. gemini-2.5-flash"
                      className="flex-1 min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm font-mono-tabular text-zinc-900 dark:text-zinc-100"
                    />
                    <button
                      type="button"
                      onClick={() => handleToggleFavoriteModel(providerConfig.defaultModel)}
                      disabled={!providerConfig.defaultModel.trim()}
                      title={
                        favoriteModels.includes(providerConfig.defaultModel.trim())
                          ? 'Remove from Favorite Models'
                          : 'Save to Favorite Models'
                      }
                      className={`min-h-[44px] px-3 rounded-xl border text-xs font-medium flex items-center gap-1 ${
                        favoriteModels.includes(providerConfig.defaultModel.trim())
                          ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                          : 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300'
                      }`}
                    >
                      <Star
                        className={`w-4 h-4 ${
                          favoriteModels.includes(providerConfig.defaultModel.trim()) ? 'fill-current' : ''
                        }`}
                      />
                    </button>
                  </div>

                  {/* Favorite Models */}
                  {favoriteModels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-xs text-amber-700 dark:text-amber-400 font-medium">Favorites:</span>
                      {favoriteModels.map((fm) => (
                        <button
                          key={fm}
                          type="button"
                          onClick={() => updateProviderConfig({ defaultModel: fm })}
                          className={`text-xs px-2.5 py-1 rounded-lg border transition-colors ${
                            providerConfig.defaultModel === fm
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-amber-50/70 dark:bg-amber-950/30 text-zinc-800 dark:text-zinc-200 border-amber-200 dark:border-amber-800'
                          }`}
                        >
                          ★ {fm}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Recently used models */}
                  {providerConfig.recentModels?.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">Recent:</span>
                      {providerConfig.recentModels.map((rm) => (
                        <button
                          key={rm}
                          type="button"
                          onClick={() => updateProviderConfig({ defaultModel: rm })}
                          className={`text-xs px-2.5 py-1 rounded-lg border transition-colors ${
                            providerConfig.defaultModel === rm
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700'
                          }`}
                        >
                          {rm}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Discovered Models List */}
                  {discoveredModels[selectedProvider]?.length > 0 && (
                    <div className="border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 space-y-2 bg-zinc-50 dark:bg-zinc-950">
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-2.5" />
                        <input
                          type="text"
                          value={modelSearch}
                          onChange={(e) => setModelSearch(e.target.value)}
                          placeholder="Search discovered models..."
                          className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-900 dark:text-zinc-100"
                        />
                      </div>
                      <div className="max-h-36 overflow-y-auto space-y-1">
                        {modelsList.map((m) => {
                          const isFav = favoriteModels.includes(m.id);
                          return (
                            <div
                              key={m.id}
                              className={`w-full px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 ${
                                providerConfig.defaultModel === m.id
                                  ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-200 font-medium'
                                  : 'hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => updateProviderConfig({ defaultModel: m.id })}
                                className="flex-1 text-left truncate"
                              >
                                {m.id}
                              </button>
                              <div className="flex items-center gap-2 shrink-0">
                                {m.contextWindow && (
                                  <span className="text-[11px] font-mono-tabular text-zinc-500">
                                    {Math.round(m.contextWindow / 1000)}k ctx
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleToggleFavoriteModel(m.id)}
                                  aria-label={`Favorite ${m.id}`}
                                  className={isFav ? 'text-amber-500' : 'text-zinc-400 hover:text-amber-500'}
                                >
                                  <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-current' : ''}`} />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {statusMsg && (
                  <div
                    role="status"
                    aria-live="polite"
                    className={`p-3 rounded-xl text-xs flex items-start gap-2 border ${
                      statusMsg.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                        : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
                    }`}
                  >
                    {statusMsg.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span>{statusMsg.text}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  <button
                    type="button"
                    onClick={handleTest}
                    disabled={testing}
                    className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
                    Test Connection
                  </button>
                  <button
                    type="submit"
                    className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium"
                  >
                    Save Session Connection
                  </button>
                </div>

                <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-start gap-1.5 pt-1">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Status honesty: &ldquo;Verified Working&rdquo; appears only after Test Connection succeeds in this app. Providers like OpenAI, DeepSeek, or custom URLs may require a user-hosted CORS-enabled gateway depending on your browser.
                  </span>
                </div>
              </form>
            </div>
          ) : tab === 'live-test' ? (
            <div className="space-y-5">
              <div>
                <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  Guided Live Connection Verification
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  Test your own provider credentials directly from your browser. Keys stay in session RAM only and are cleared on page refresh.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    1. Choose Provider
                  </label>
                  <select
                    value={selectedProvider}
                    onChange={(e) => {
                      switchProviderTab(e.target.value as AIProviderId);
                      setDiagnosticSteps([]);
                    }}
                    className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  >
                    {PROVIDER_ORDER.map((pid) => (
                      <option key={pid} value={pid}>
                        {PROVIDER_CATALOG[pid].name} ({PROVIDER_CATALOG[pid].browserCorsMode})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    2. Model ID to Verify
                  </label>
                  <input
                    type="text"
                    value={providerConfig.defaultModel}
                    onChange={(e) => updateProviderConfig({ defaultModel: e.target.value })}
                    placeholder={meta.defaultModel || 'Enter model ID'}
                    className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm font-mono-tabular"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    3. Session API Key {meta.requiresKey ? '(RAM Only)' : '(Optional)'}
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    placeholder={hasSavedSessionKey ? 'Session key active' : 'Paste key to verify...'}
                    className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    Endpoint URL
                  </label>
                  <input
                    type="url"
                    value={providerConfig.baseUrl || meta.defaultBaseUrl}
                    onChange={(e) => updateProviderConfig({ baseUrl: e.target.value })}
                    placeholder="https://..."
                    className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
              </div>

              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-400">
                <strong className="text-zinc-900 dark:text-zinc-100">Browser Compatibility:</strong> {meta.browserAccessPolicy}{' '}
                {meta.gatewayRecommendation}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleRunGuidedDiagnostic}
                  disabled={diagnosticRunning}
                  className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold flex items-center gap-2 disabled:opacity-50"
                >
                  <RefreshCw className={`w-4 h-4 ${diagnosticRunning ? 'animate-spin' : ''}`} />
                  {diagnosticRunning ? 'Running 4-Step Live Check...' : 'Run Guided 4-Step Check'}
                </button>
                {(hasSavedSessionKey || keyInput) && (
                  <button
                    type="button"
                    onClick={() => {
                      handleClearKey();
                      setDiagnosticSteps([]);
                    }}
                    className="min-h-[44px] px-4 py-2 rounded-xl border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium"
                  >
                    Clear Session Key
                  </button>
                )}
              </div>

              {diagnosticSteps.length > 0 && (
                <div className="space-y-2.5 pt-2">
                  {diagnosticSteps.map((st) => (
                    <div
                      key={st.id}
                      className={`p-3.5 rounded-xl border text-xs flex items-start justify-between gap-3 ${
                        st.status === 'passed'
                          ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                          : st.status === 'skipped'
                          ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                          : 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
                      }`}
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold">{st.label}</div>
                        <div>{st.detail}</div>
                      </div>
                      <div className="shrink-0 font-mono-tabular text-[11px] uppercase font-semibold">
                        {st.status}
                        {st.latencyMs ? ` · ${st.latencyMs}ms` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-6">
              <div>
                <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  Global Task Routing
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  Optionally assign different providers or models to specific writing modes. Unassigned tasks use your default provider ({PROVIDER_CATALOG[aiState.defaultProviderId].name}).
                </p>
                <div className="mt-4 space-y-2.5">
                  {TASK_LABELS.map((t) => {
                    const route = aiState.taskRouting[t.id];
                    const routePid = route?.providerId || aiState.defaultProviderId;
                    const routeModel = route?.model || aiState.providers[routePid]?.defaultModel || '';
                    return (
                      <div
                        key={t.id}
                        className="p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{t.label}</span>
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            value={routePid}
                            onChange={(e) => handleTaskRouteChange(t.id, e.target.value as AIProviderId)}
                            className="min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs text-zinc-900 dark:text-zinc-100"
                          >
                            {PROVIDER_ORDER.map((pid) => (
                              <option key={pid} value={pid}>
                                {PROVIDER_CATALOG[pid].name}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={routeModel}
                            onChange={(e) => handleTaskRouteChange(t.id, routePid, e.target.value)}
                            placeholder="Model ID"
                            className="min-h-[40px] w-44 bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs font-mono-tabular text-zinc-900 dark:text-zinc-100"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {activeProject && (
                <div className="pt-4 border-t border-zinc-200 dark:border-zinc-800">
                  <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
                    Project-Specific Override: {activeProject.title}
                  </h3>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                    Choose a dedicated provider and model strictly for this project.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <select
                      value={activeProject.aiPreferences?.defaultProviderId || ''}
                      onChange={(e) => {
                        const val = e.target.value as AIProviderId | '';
                        onUpdateProject({
                          ...activeProject,
                          aiPreferences: {
                            ...activeProject.aiPreferences,
                            defaultProviderId: val || undefined,
                            defaultModel: val ? aiState.providers[val]?.defaultModel : undefined,
                          },
                          updatedAt: Date.now(),
                        });
                      }}
                      className="min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs text-zinc-900 dark:text-zinc-100"
                    >
                      <option value="">Use Global Default</option>
                      {PROVIDER_ORDER.map((pid) => (
                        <option key={pid} value={pid}>
                          {PROVIDER_CATALOG[pid].name}
                        </option>
                      ))}
                    </select>
                    {activeProject.aiPreferences?.defaultProviderId && (
                      <input
                        type="text"
                        value={activeProject.aiPreferences.defaultModel || ''}
                        onChange={(e) =>
                          onUpdateProject({
                            ...activeProject,
                            aiPreferences: {
                              ...activeProject.aiPreferences,
                              defaultModel: e.target.value,
                            },
                            updatedAt: Date.now(),
                          })
                        }
                        placeholder="Project model ID"
                        className="min-h-[44px] w-56 bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs font-mono-tabular text-zinc-900 dark:text-zinc-100"
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

