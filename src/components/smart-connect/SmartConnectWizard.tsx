import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Info,
  Key,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { AIProviderId, ProviderConfig } from '../../types';
import { StorageService } from '../../db/storage';
import { DiscoveredModel } from '../../services/ai/providerRegistry';
import {
  ConnectionErrorDiagnosis,
  GENERAL_API_COST_WARNING,
  getProviderAdapter,
  pickRecommendedDefaultModel,
  recommendModelsFromList,
} from '../../services/ai/providerAdapters';
import { startOpenRouterPKCERedirect } from '../../services/ai/openRouterOAuth';

export type WizardEntryMode = 'auto' | 'have-key' | 'need-key' | 'oauth-callback';

interface SmartConnectWizardProps {
  providerId: AIProviderId;
  entryMode: WizardEntryMode;
  config: ProviderConfig;
  oauthNotice?: { ok: boolean; text: string } | null;
  onUpdateConfig: (patch: Partial<ProviderConfig>) => void;
  onSetDefaultProvider: (providerId: AIProviderId) => void;
  onDisconnect: () => void;
  onBack: () => void;
  onDone: () => void;
}

const STEP_LABELS = [
  'Provider',
  'Auth options',
  'Credential',
  'Models',
  'Pick model',
  'Test',
  'Result',
];

export const SmartConnectWizard: React.FC<SmartConnectWizardProps> = ({
  providerId,
  entryMode,
  config,
  oauthNotice,
  onUpdateConfig,
  onSetDefaultProvider,
  onDisconnect,
  onBack,
  onDone,
}) => {
  const adapter = getProviderAdapter(providerId);
  const existingKey = StorageService.getProviderApiKey(providerId);

  const initialStep =
    entryMode === 'oauth-callback' && existingKey
      ? 4
      : entryMode === 'have-key'
      ? 3
      : 2;

  const [step, setStep] = useState<number>(initialStep);
  const [keyInput, setKeyInput] = useState<string>(() => existingKey);
  const [baseUrlInput, setBaseUrlInput] = useState<string>(
    () => config.baseUrl || adapter.defaultEndpoint || ''
  );
  const [selectedModel, setSelectedModel] = useState<string>(
    () => config.defaultModel || adapter.defaultModel || ''
  );
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
  const [modelSearch, setModelSearch] = useState('');
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [discoveryNotice, setDiscoveryNotice] = useState<string | null>(null);
  const [oauthRedirectError, setOauthRedirectError] = useState<string | null>(null);
  const [testOutcome, setTestOutcome] = useState<{
    ok: boolean;
    message: string;
    diagnosis?: ConnectionErrorDiagnosis;
  } | null>(null);
  const [startingOAuth, setStartingOAuth] = useState(false);
  const autoFlowRanRef = useRef(false);

  const runConnectionTest = useCallback(
    async (modelToTest: string, keyToUse: string, urlToUse: string) => {
      const cleanModel = modelToTest.trim();
      const cleanKey = keyToUse.trim();
      const cleanUrl = urlToUse.trim();
      if (!cleanModel) {
        setTestOutcome({
          ok: false,
          message: 'Please select or enter a model ID before testing.',
        });
        setStep(5);
        return;
      }

      if (cleanKey) {
        StorageService.setProviderApiKey(providerId, cleanKey);
      }
      onUpdateConfig({
        defaultModel: cleanModel,
        ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
      });

      setStep(6);
      setBusyMessage(`Running minimal connection test with ${adapter.name} (${cleanModel})...`);
      setTestOutcome(null);

      const res = await adapter.testConnection(cleanKey, cleanModel, cleanUrl || undefined);
      setBusyMessage(null);

      if (res.success) {
        const recent = Array.from(new Set([cleanModel, ...(config.recentModels || [])])).slice(0, 8);
        onUpdateConfig({
          defaultModel: cleanModel,
          recentModels: recent,
          ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
          connectionStatus: 'connected',
          lastTestedAt: Date.now(),
          lastErrorCategory: undefined,
          lastErrorSummary: undefined,
        });
        onSetDefaultProvider(providerId);
        setTestOutcome({ ok: true, message: res.message });
      } else {
        const diagnosis = adapter.classifyError(res.message, cleanKey);
        onUpdateConfig({
          defaultModel: cleanModel,
          ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
          connectionStatus: 'error',
          lastTestedAt: Date.now(),
          lastErrorCategory: diagnosis.category,
          lastErrorSummary: diagnosis.sanitizedDetail,
        });
        setTestOutcome({ ok: false, message: res.message, diagnosis });
      }
      setStep(7);
    },
    [adapter, config.recentModels, onSetDefaultProvider, onUpdateConfig, providerId]
  );

  const runDiscoveryAndAdvance = useCallback(
    async (keyToUse: string, urlToUse: string, autoTestIfFound = false) => {
      const cleanKey = keyToUse.trim();
      const cleanUrl = urlToUse.trim();

      if (adapter.requiresKey && !cleanKey) {
        setStep(3);
        setDiscoveryNotice(`Please enter your ${adapter.name} API key to continue.`);
        return;
      }
      if (adapter.id === 'openai-compatible' && !cleanUrl) {
        setStep(3);
        setDiscoveryNotice('Please enter your custom OpenAI-compatible Base URL (e.g. https://your-host/v1).');
        return;
      }

      if (cleanKey) {
        StorageService.setProviderApiKey(providerId, cleanKey);
      }
      if (cleanUrl) {
        onUpdateConfig({ baseUrl: cleanUrl });
      }

      setStep(4);
      setDiscoveryNotice(null);
      setBusyMessage(`Checking available models on ${adapter.name}...`);

      try {
        const models = await adapter.discoverModels(cleanKey, cleanUrl || undefined);
        setDiscoveredModels(models);
        const recommended = pickRecommendedDefaultModel(providerId, models);
        const nextModel = recommended || selectedModel || adapter.defaultModel;
        setSelectedModel(nextModel);
        setBusyMessage(null);

        if (models.length > 0) {
          setDiscoveryNotice(`Discovered ${models.length} available model(s) from ${adapter.name}.`);
        } else {
          setDiscoveryNotice(
            `${adapter.name} responded without listing models. You can enter a model ID manually below.`
          );
        }

        if (autoTestIfFound && nextModel) {
          await runConnectionTest(nextModel, cleanKey, cleanUrl);
        } else {
          setStep(5);
        }
      } catch (err) {
        const diagnosis = adapter.classifyError(err, cleanKey);
        setBusyMessage(null);
        // Invalid credentials should stop early with clear explanation rather than pretending success
        if (diagnosis.category === 'invalid-key') {
          onUpdateConfig({
            connectionStatus: 'error',
            lastTestedAt: Date.now(),
            lastErrorCategory: diagnosis.category,
            lastErrorSummary: diagnosis.sanitizedDetail,
          });
          setTestOutcome({ ok: false, message: diagnosis.sanitizedDetail, diagnosis });
          setStep(7);
          return;
        }
        setDiscoveryNotice(
          `Automatic model discovery unavailable (${diagnosis.headline}). Enter a model ID manually to test your connection.`
        );
        setStep(5);
      }
    },
    [adapter, onUpdateConfig, providerId, runConnectionTest, selectedModel]
  );

  // Automatically continue pipeline right after returning from OpenRouter PKCE redirect
  useEffect(() => {
    if (entryMode === 'oauth-callback' && existingKey && !autoFlowRanRef.current) {
      autoFlowRanRef.current = true;
      void runDiscoveryAndAdvance(existingKey, baseUrlInput, true);
    }
  }, [entryMode, existingKey, baseUrlInput, runDiscoveryAndAdvance]);

  const handleOpenRouterOAuthStart = async () => {
    setStartingOAuth(true);
    setOauthRedirectError(null);
    try {
      await startOpenRouterPKCERedirect();
    } catch (err) {
      setOauthRedirectError(
        err instanceof Error ? err.message : 'Unable to start OpenRouter authorization.'
      );
      setStartingOAuth(false);
    }
  };

  const groups = recommendModelsFromList(providerId, discoveredModels, selectedModel);
  const filteredModels = discoveredModels.filter(
    (m) =>
      !modelSearch.trim() ||
      m.id.toLowerCase().includes(modelSearch.toLowerCase()) ||
      m.label.toLowerCase().includes(modelSearch.toLowerCase())
  );

  return (
    <div className="space-y-5">
      {/* Top Back + Stepper */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
        >
          <ArrowLeft className="w-4 h-4" /> All providers
        </button>

        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <span
            className={`w-7 h-7 rounded-lg font-bold text-[11px] flex items-center justify-center ${adapter.badgeColorClass}`}
            aria-hidden="true"
          >
            {adapter.monogram}
          </span>
          <span className="font-semibold text-zinc-900 dark:text-zinc-100">{adapter.name}</span>
          <span>· Step {step} of 7</span>
        </div>
      </div>

      {/* Compact 7-Step Progress Bar */}
      <ol aria-label="Connection steps" className="grid grid-cols-7 gap-1.5">
        {STEP_LABELS.map((label, idx) => {
          const stepNum = idx + 1;
          const active = stepNum === step;
          const done = stepNum < step || (step === 7 && testOutcome?.ok);
          return (
            <li key={label} className="space-y-1">
              <div
                className={`h-1.5 rounded-full transition-colors ${
                  done
                    ? 'bg-emerald-500'
                    : active
                    ? 'bg-indigo-600'
                    : 'bg-zinc-200 dark:bg-zinc-800'
                }`}
              />
              <div
                className={`text-[10px] truncate hidden sm:block ${
                  active
                    ? 'font-semibold text-indigo-700 dark:text-indigo-400'
                    : 'text-zinc-400 dark:text-zinc-500'
                }`}
              >
                {label}
              </div>
            </li>
          );
        })}
      </ol>

      {oauthNotice && (
        <div
          role="status"
          className={`p-3 rounded-xl text-xs flex items-start gap-2 border ${
            oauthNotice.ok
              ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
              : 'bg-red-50 dark:bg-red-950/35 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
          }`}
        >
          {oauthNotice.ok ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span>{oauthNotice.text}</span>
        </div>
      )}

      {/* STEP 2: Authentication Options */}
      {step === 2 && (
        <div className="space-y-4">
          <div>
            <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              How would you like to connect {adapter.name}?
            </h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">{adapter.description}</p>
          </div>

          {adapter.oauth.supported ? (
            <div className="rounded-2xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/35 p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-400">
                    <Sparkles className="w-3.5 h-3.5" /> Official OAuth 2.0 PKCE (S256)
                  </div>
                  <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5">
                    Sign in & authorize with OpenRouter
                  </h4>
                </div>
              </div>
              <p className="text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed">
                {adapter.oauth.permissionsSummary}
              </p>
              <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                Only a temporary 5-minute verification token is held briefly in browser sessionStorage during the redirect. The returned API key goes strictly into session RAM and clears on refresh.
              </p>
              {oauthRedirectError && (
                <div className="text-xs text-red-700 dark:text-red-300 flex items-start gap-1.5">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{oauthRedirectError}</span>
                </div>
              )}
              <button
                type="button"
                onClick={handleOpenRouterOAuthStart}
                disabled={startingOAuth}
                className="w-full sm:w-auto min-h-[48px] px-5 py-2.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
              >
                <Lock className="w-4 h-4" />
                {startingOAuth ? 'Redirecting to OpenRouter...' : 'Authorize with OpenRouter'}
              </button>
            </div>
          ) : (
            <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-950/60 p-4 space-y-2 text-xs text-zinc-700 dark:text-zinc-300">
              <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                Connection Method: {adapter.oauth.flowLabel}
              </div>
              <p>{adapter.oauth.unavailableReason}</p>
            </div>
          )}

          {/* Guided Key Creation / Manual Key Actions */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {adapter.consoleUrl && (
              <a
                href={adapter.consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[48px] px-4 py-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-800 dark:text-zinc-200 inline-flex items-center justify-between gap-2"
              >
                <span>I don’t have a key — {adapter.officialKeyPageLabel}</span>
                <ExternalLink className="w-4 h-4 shrink-0" />
              </a>
            )}
            <button
              type="button"
              onClick={() => setStep(3)}
              className="min-h-[48px] px-4 py-3 rounded-xl bg-zinc-900 dark:bg-zinc-100 hover:bg-zinc-800 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-semibold inline-flex items-center justify-center gap-2"
            >
              <Key className="w-4 h-4" />
              {adapter.requiresKey ? 'I already have an API key' : 'Configure endpoint & continue'}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Honest Cost Notice */}
          <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 p-3 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-200">
            <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>Cost notice:</strong> {adapter.costDisclosure} {GENERAL_API_COST_WARNING}
            </span>
          </div>
        </div>
      )}

      {/* STEP 3: Credential & Endpoint Entry */}
      {step === 3 && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runDiscoveryAndAdvance(keyInput, baseUrlInput, false);
          }}
          className="space-y-4"
        >
          <div>
            <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              {adapter.requiresKey
                ? `Enter your ${adapter.name} API key`
                : `Configure ${adapter.name}`}
            </h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
              You are entering your own provider credential directly from your browser. It is held in session RAM only and clears when you refresh or close this tab.
            </p>
          </div>

          <ol className="list-decimal pl-5 space-y-1 text-xs text-zinc-600 dark:text-zinc-300 bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-800 rounded-xl p-3.5">
            {adapter.beginnerSteps.map((s, idx) => (
              <li key={idx}>{s}</li>
            ))}
          </ol>

          {(providerId === 'openai-compatible' ||
            providerId === 'ollama' ||
            providerId === 'deepseek' ||
            providerId === 'openai') && (
            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Endpoint Base URL {providerId === 'openai' ? '(optional personal gateway)' : ''}
              </label>
              <input
                type="url"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder={adapter.defaultEndpoint || 'https://your-gateway.example/v1'}
                className="w-full min-h-[48px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3.5 text-sm text-zinc-900 dark:text-zinc-100"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              {adapter.requiresKey ? 'Your API key (RAM only)' : 'API key (optional)'}
            </label>
            <input
              type="password"
              autoComplete="off"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              placeholder={existingKey ? 'Active key loaded in session RAM' : 'Paste your personal API key...'}
              className="w-full min-h-[48px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3.5 text-sm text-zinc-900 dark:text-zinc-100"
            />
          </div>

          {discoveryNotice && (
            <div className="p-3 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200">
              {discoveryNotice}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="min-h-[48px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300"
              >
                Back
              </button>
              {adapter.consoleUrl && (
                <a
                  href={adapter.consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[48px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-indigo-700 dark:text-indigo-400 inline-flex items-center gap-1"
                >
                  Get a key <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
            <button
              type="submit"
              className="min-h-[48px] px-5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-semibold inline-flex items-center gap-2"
            >
              Validate & Discover Models <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </form>
      )}

      {/* STEP 4 & STEP 6: Automatic Loading Steps */}
      {(step === 4 || step === 6) && (
        <div className="py-10 px-4 text-center space-y-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/50">
          <RefreshCw className="w-7 h-7 text-indigo-600 dark:text-indigo-400 animate-spin mx-auto" />
          <h3 className="font-display text-base font-semibold text-zinc-900 dark:text-zinc-100">
            {step === 4 ? 'Discovering available models...' : 'Testing live connection...'}
          </h3>
          <p className="text-xs text-zinc-600 dark:text-zinc-400 max-w-md mx-auto">
            {busyMessage || 'Working directly with your chosen provider.'}
          </p>
        </div>
      )}

      {/* STEP 5: Recommended Model Selection + Manual Override */}
      {step === 5 && (
        <div className="space-y-4">
          <div>
            <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              Choose a model for {adapter.name}
            </h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
              {discoveryNotice || 'Pick a recommended model below or enter any valid model ID manually.'}
            </p>
          </div>

          {/* Recommended Highlights */}
          {groups.allTagged.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                Suggested starting models (check provider pricing)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {Array.from(
                  new Map(
                    [...groups.writing.slice(0, 2), ...groups.reasoning.slice(0, 1), ...groups.fast.slice(0, 1)]
                      .map((m) => [m.id, m])
                  ).values()
                ).map((m) => {
                  const chosen = selectedModel === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setSelectedModel(m.id)}
                      className={`p-3 rounded-xl border text-left transition-colors ${
                        chosen
                          ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/50'
                          : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold font-mono-tabular text-zinc-900 dark:text-zinc-100 truncate">
                          {m.id}
                        </span>
                        <span className="text-[11px] font-medium text-indigo-700 dark:text-indigo-400 shrink-0">
                          {m.bestForLabel}
                        </span>
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1">
                        {m.note}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Manual Model ID */}
          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              Selected model ID (manual entry always supported)
            </label>
            <input
              type="text"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              placeholder={adapter.defaultModel || 'Enter model ID'}
              className="w-full min-h-[48px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3.5 text-sm font-mono-tabular text-zinc-900 dark:text-zinc-100"
            />
          </div>

          {/* Searchable Discovered Catalogue */}
          {discoveredModels.length > 0 && (
            <div className="border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 space-y-2 bg-zinc-50 dark:bg-zinc-950">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-3" />
                <input
                  type="text"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder={`Search ${discoveredModels.length} discovered models...`}
                  className="w-full min-h-[38px] pl-9 pr-3 text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-900 dark:text-zinc-100"
                />
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1">
                {filteredModels.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setSelectedModel(m.id)}
                    className={`w-full min-h-[36px] px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 text-left ${
                      selectedModel === m.id
                        ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-200 font-semibold'
                        : 'hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    <span className="truncate font-mono-tabular">{m.id}</span>
                    {m.contextWindow && (
                      <span className="text-[11px] font-mono-tabular text-zinc-500 shrink-0">
                        {Math.round(m.contextWindow / 1000)}k ctx
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <button
              type="button"
              onClick={() => setStep(3)}
              className="min-h-[48px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300"
            >
              Back
            </button>
            <button
              type="button"
              onClick={() => void runConnectionTest(selectedModel, keyInput, baseUrlInput)}
              disabled={!selectedModel.trim()}
              className="min-h-[48px] px-5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-50"
            >
              Test Connection <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 7: Verified Result or Actionable Error */}
      {step === 7 && testOutcome && (
        <div className="space-y-4">
          {testOutcome.ok ? (
            <div className="rounded-2xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 p-5 space-y-3">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-6 h-6 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <h3 className="font-display text-lg font-semibold text-emerald-950 dark:text-emerald-100">
                    Connected to {adapter.name}
                  </h3>
                  <p className="text-sm text-emerald-900 dark:text-emerald-200 mt-1">
                    {testOutcome.message}
                  </p>
                  <p className="text-xs text-emerald-800/90 dark:text-emerald-300/90 mt-2">
                    Your key stays strictly in session memory for this tab and clears automatically on refresh. {adapter.name} is now set as your default AI provider.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={onDone}
                  className="min-h-[48px] px-5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold"
                >
                  Start Writing
                </button>
                <button
                  type="button"
                  onClick={() => setStep(5)}
                  className="min-h-[48px] px-4 rounded-xl border border-emerald-300 dark:border-emerald-700 text-xs font-medium text-emerald-900 dark:text-emerald-200"
                >
                  Change model
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onDisconnect();
                    setKeyInput('');
                    setTestOutcome(null);
                    setStep(2);
                  }}
                  className="min-h-[48px] px-4 rounded-xl border border-red-200 dark:border-red-900 text-xs font-medium text-red-700 dark:text-red-300 inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Disconnect
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl border border-red-200 dark:border-red-800 bg-red-50/60 dark:bg-red-950/30 p-5 space-y-3">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-6 h-6 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="font-display text-lg font-semibold text-red-950 dark:text-red-100">
                    {testOutcome.diagnosis?.headline || 'Could not verify connection'}
                  </h3>
                  <p className="text-xs text-red-900 dark:text-red-200">
                    {testOutcome.diagnosis?.explanation || testOutcome.message}
                  </p>
                  {testOutcome.diagnosis?.actionHint && (
                    <p className="text-xs text-zinc-800 dark:text-zinc-200 pt-1">
                      <strong>Recommended next step:</strong> {testOutcome.diagnosis.actionHint}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => void runConnectionTest(selectedModel, keyInput, baseUrlInput)}
                  className="min-h-[48px] px-4 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Retry test
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="min-h-[48px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-800 dark:text-zinc-200"
                >
                  Update credential
                </button>
                <button
                  type="button"
                  onClick={() => setStep(5)}
                  className="min-h-[48px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-800 dark:text-zinc-200"
                >
                  Try another model
                </button>
              </div>
            </div>
          )}

          <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
            <span>
              Novel Agent never shows &ldquo;Connected&rdquo; until a real test completes successfully. You can also close this window and continue in Manual Mode anytime.
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
