import React, { useState, useRef } from 'react';
import { Novel, Chapter, AIProviderId, AIMode } from '../../types';
import { StorageService } from '../../db/storage';
import { AIService } from '../../services/aiService';
import { BuiltContext } from '../../services/contextEngine';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { copyTextSafely } from '../../utils/browserCapabilities';
import {
  GitCompare,
  Play,
  Square,
  Plus,
  Trash2,
  Copy,
  Check,
  FilePlus,
  AlertCircle,
} from 'lucide-react';

interface ModelComparisonTabProps {
  project: Novel;
  chapters: Chapter[];
  builtContext: BuiltContext;
  onChaptersUpdated: (chapters: Chapter[]) => void;
  onOpenAIConnections: () => void;
}

interface CompareSlot {
  id: string;
  providerId: AIProviderId;
  model: string;
}

interface SlotResult {
  slotId: string;
  providerName: string;
  model: string;
  output: string;
  error?: string;
  latencyMs?: number;
  wordCount?: number;
  running: boolean;
}

export const ModelComparisonTab: React.FC<ModelComparisonTabProps> = ({
  project,
  chapters,
  builtContext,
  onChaptersUpdated,
  onOpenAIConnections,
}) => {
  const globalAI = StorageService.getGlobalAIState();
  const connectedIds = StorageService.getConnectedProviders();
  const allProviders = Object.keys(PROVIDER_CATALOG) as AIProviderId[];

  const initialFirstProvider: AIProviderId =
    connectedIds[0] || project.aiPreferences?.defaultProviderId || globalAI.defaultProviderId;
  const initialSecondProvider: AIProviderId =
    connectedIds[1] ||
    (initialFirstProvider === 'gemini' ? 'openai' : 'gemini');

  const [slots, setSlots] = useState<CompareSlot[]>([
    {
      id: 'slot-1',
      providerId: initialFirstProvider,
      model:
        globalAI.providers[initialFirstProvider]?.defaultModel ||
        PROVIDER_CATALOG[initialFirstProvider].defaultModel,
    },
    {
      id: 'slot-2',
      providerId: initialSecondProvider,
      model:
        globalAI.providers[initialSecondProvider]?.defaultModel ||
        PROVIDER_CATALOG[initialSecondProvider].defaultModel,
    },
  ]);

  const [mode, setMode] = useState<AIMode>('writer');
  const [includeContext, setIncludeContext] = useState(true);
  const [prompt, setPrompt] = useState(
    'Write an evocative 200-word opening beat or revision suggestion based on the active project context.'
  );
  const [results, setResults] = useState<Record<string, SlotResult>>({});
  const [runningAny, setRunningAny] = useState(false);
  const [copiedSlotId, setCopiedSlotId] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const addSlot = () => {
    if (slots.length >= 3) return;
    const nextPid = connectedIds[slots.length] || 'openrouter';
    setSlots((prev) => [
      ...prev,
      {
        id: `slot-${Date.now()}`,
        providerId: nextPid,
        model:
          globalAI.providers[nextPid]?.defaultModel ||
          PROVIDER_CATALOG[nextPid].defaultModel,
      },
    ]);
  };

  const removeSlot = (id: string) => {
    if (slots.length <= 2) return;
    setSlots((prev) => prev.filter((s) => s.id !== id));
  };

  const updateSlotProvider = (id: string, providerId: AIProviderId) => {
    const model =
      globalAI.providers[providerId]?.defaultModel ||
      PROVIDER_CATALOG[providerId].defaultModel;
    setSlots((prev) => prev.map((s) => (s.id === id ? { ...s, providerId, model } : s)));
  };

  const updateSlotModel = (id: string, model: string) => {
    setSlots((prev) => prev.map((s) => (s.id === id ? { ...s, model } : s)));
  };

  const handleRunComparison = async () => {
    if (!prompt.trim() || runningAny) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunningAny(true);

    const initialMap: Record<string, SlotResult> = {};
    slots.forEach((s) => {
      initialMap[s.id] = {
        slotId: s.id,
        providerName: PROVIDER_CATALOG[s.providerId].shortName,
        model: s.model,
        output: '',
        running: true,
      };
    });
    setResults(initialMap);

    await Promise.all(
      slots.map(async (slot) => {
        const meta = PROVIDER_CATALOG[slot.providerId];
        const key = StorageService.getProviderApiKey(slot.providerId);
        if (meta.requiresKey && !key) {
          setResults((prev) => ({
            ...prev,
            [slot.id]: {
              ...prev[slot.id],
              running: false,
              error: `No session API key configured for ${meta.name}. Add one in AI Connections.`,
            },
          }));
          return;
        }
        const started = performance.now();
        try {
          const res = await AIService.runTask({
            providerId: slot.providerId,
            apiKey: key,
            baseUrl: globalAI.providers[slot.providerId]?.baseUrl,
            modelName: slot.model.trim() || meta.defaultModel,
            mode,
            contextText: includeContext ? builtContext.text : '',
            prompt: prompt.trim(),
            signal: controller.signal,
            onToken: (partial) => {
              setResults((prev) => ({
                ...prev,
                [slot.id]: {
                  ...prev[slot.id],
                  output: partial,
                },
              }));
            },
            usageContext: {
              projectId: project.id,
              projectTitle: project.title,
              task: 'compare',
            },
          });
          const elapsed = Math.round(performance.now() - started);
          const words = res.text.trim() ? res.text.trim().split(/\s+/).length : 0;
          setResults((prev) => ({
            ...prev,
            [slot.id]: {
              ...prev[slot.id],
              output: res.text,
              latencyMs: elapsed,
              wordCount: words,
              running: false,
            },
          }));
        } catch (err) {
          setResults((prev) => ({
            ...prev,
            [slot.id]: {
              ...prev[slot.id],
              running: false,
              error: err instanceof Error ? err.message : 'Request failed.',
            },
          }));
        }
      })
    );

    setRunningAny(false);
    abortRef.current = null;
  };

  const handleStopAll = () => {
    abortRef.current?.abort();
  };

  const handleCopy = async (slotId: string, text: string) => {
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopiedSlotId(slotId);
      setTimeout(() => setCopiedSlotId(null), 1800);
    }
  };

  const handleSaveAsDraftChapter = async (slotLabel: string, text: string) => {
    if (!text.trim()) return;
    const nextNum = chapters.length + 1;
    const ch: Chapter = {
      id: `chap-${Date.now()}`,
      novelId: project.id,
      chapterNumber: nextNum,
      title: `Comparison Draft (${slotLabel})`,
      objectives: prompt.slice(0, 140),
      scenePlanning: '',
      content: text.trim(),
      wordCount: text.trim().split(/\s+/).length,
      status: 'Drafting',
      revisions: [],
      branches: [],
      updatedAt: Date.now(),
    };
    const next = [...chapters, ch];
    await StorageService.saveChapters(project.id, next);
    onChaptersUpdated(next);
    setSavedMessage(`Saved "${ch.title}" to Manuscript without modifying existing chapters.`);
    setTimeout(() => setSavedMessage(''), 3000);
  };

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <GitCompare className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Model Comparison Lab
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Compare 2 or 3 providers/models side-by-side on the same prompt and save your favorite draft non-destructively
            </p>
          </div>
        </div>
        <button
          onClick={onOpenAIConnections}
          className="min-h-[40px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
        >
          Manage AI Keys ({connectedIds.length} connected)
        </button>
      </div>

      {/* Model Slots */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">1. Choose Models to Compare ({slots.length}/3)</h3>
          {slots.length < 3 && (
            <button
              onClick={addSlot}
              className="min-h-[36px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Add 3rd Model
            </button>
          )}
        </div>

        <div className={`grid grid-cols-1 gap-3 ${slots.length === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
          {slots.map((slot, idx) => {
            const cfg = globalAI.providers[slot.providerId];
            const modelSuggestions = Array.from(
              new Set([
                ...(cfg?.favoriteModels || []),
                ...(cfg?.recentModels || []),
                PROVIDER_CATALOG[slot.providerId].defaultModel,
              ].filter(Boolean))
            );
            const hasKey =
              !PROVIDER_CATALOG[slot.providerId].requiresKey ||
              Boolean(StorageService.getProviderApiKey(slot.providerId));

            return (
              <div
                key={slot.id}
                className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">Slot {idx + 1}</span>
                  <div className="flex items-center gap-2">
                    <span className={`text-[11px] ${hasKey ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                      {hasKey ? 'Key ready' : 'Key missing'}
                    </span>
                    {slots.length > 2 && (
                      <button
                        onClick={() => removeSlot(slot.id)}
                        className="p-1 text-zinc-400 hover:text-red-500"
                        title="Remove slot"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <select
                  value={slot.providerId}
                  onChange={(e) => updateSlotProvider(slot.id, e.target.value as AIProviderId)}
                  className="w-full min-h-[38px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs"
                >
                  {allProviders.map((pid) => (
                    <option key={pid} value={pid}>
                      {PROVIDER_CATALOG[pid].name}
                    </option>
                  ))}
                </select>

                <input
                  type="text"
                  list={`models-${slot.id}`}
                  value={slot.model}
                  onChange={(e) => updateSlotModel(slot.id, e.target.value)}
                  placeholder="Model ID..."
                  className="w-full min-h-[38px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs"
                />
                <datalist id={`models-${slot.id}`}>
                  {modelSuggestions.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>
            );
          })}
        </div>

        {/* Prompt Input */}
        <div className="space-y-2.5 pt-2 border-t border-zinc-200 dark:border-zinc-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-sm font-semibold">2. Comparison Prompt</label>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as AIMode)}
                className="min-h-[36px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs"
              >
                <option value="planner">Planner Mode</option>
                <option value="writer">Writer Mode</option>
                <option value="editor">Editor Mode</option>
              </select>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeContext}
                  onChange={(e) => setIncludeContext(e.target.checked)}
                />
                <span>Include Active Context (~{builtContext.approxTokens.toLocaleString()} tokens)</span>
              </label>
            </div>
          </div>

          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Enter the writing, brainstorming, or revision prompt to test across models..."
            className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-zinc-500">
              Runs {slots.length} requests using your connected session keys.
            </span>
            {runningAny ? (
              <button
                onClick={handleStopAll}
                className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white text-xs font-medium flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-current" /> Stop All
              </button>
            ) : (
              <button
                onClick={handleRunComparison}
                disabled={!prompt.trim()}
                className="min-h-[44px] px-5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5" /> Run Side-by-Side Comparison
              </button>
            )}
          </div>
        </div>
      </div>

      {savedMessage && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
          <Check className="w-4 h-4" /> {savedMessage}
        </div>
      )}

      {/* Results Grid */}
      {Object.keys(results).length > 0 && (
        <div className={`grid grid-cols-1 gap-4 ${slots.length === 3 ? 'lg:grid-cols-3' : 'lg:grid-cols-2'}`}>
          {slots.map((slot) => {
            const res = results[slot.id];
            if (!res) return null;
            return (
              <div
                key={slot.id}
                className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 flex flex-col gap-3"
              >
                <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-zinc-200 dark:border-zinc-800">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                      {res.providerName}
                    </div>
                    <div className="text-[11px] text-zinc-500 font-mono-tabular truncate">
                      {res.model}
                      {res.latencyMs !== undefined ? ` · ${(res.latencyMs / 1000).toFixed(1)}s` : ''}
                      {res.wordCount !== undefined ? ` · ${res.wordCount} words` : ''}
                    </div>
                  </div>
                  {res.running && (
                    <span className="text-[11px] text-indigo-600 dark:text-indigo-400 font-medium shrink-0">
                      Streaming...
                    </span>
                  )}
                </div>

                {res.error ? (
                  <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{res.error}</span>
                  </div>
                ) : (
                  <div className="flex-1 text-xs sm:text-sm font-prose whitespace-pre-wrap leading-relaxed text-zinc-800 dark:text-zinc-200 max-h-[420px] overflow-y-auto">
                    {res.output || (res.running ? 'Waiting for response...' : '')}
                  </div>
                )}

                {res.output && !res.running && (
                  <div className="flex items-center gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                    <button
                      onClick={() => handleCopy(slot.id, res.output)}
                      className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs flex items-center gap-1"
                    >
                      {copiedSlotId === slot.id ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedSlotId === slot.id ? 'Copied' : 'Copy'}
                    </button>
                    <button
                      onClick={() => handleSaveAsDraftChapter(`${res.providerName} ${res.model}`, res.output)}
                      className="min-h-[36px] px-3 rounded-lg bg-indigo-700 text-white text-xs font-medium flex items-center gap-1 ml-auto"
                    >
                      <FilePlus className="w-3.5 h-3.5" /> Save as Draft Chapter
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
