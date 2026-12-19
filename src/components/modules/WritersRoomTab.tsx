import React, { useState, useRef } from 'react';
import { Novel, WriterRole, Chapter, AIProviderId } from '../../types';
import { StorageService } from '../../db/storage';
import { AIService } from '../../services/aiService';
import { BuiltContext } from '../../services/contextEngine';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { Users, Play, Square, Plus, Trash2, Sparkles, Check, FilePlus, ArrowLeftRight } from 'lucide-react';

interface WritersRoomTabProps {
  project: Novel;
  chapters: Chapter[];
  builtContext: BuiltContext;
  onChaptersUpdated: (chapters: Chapter[]) => void;
  onOpenAIConnections: () => void;
}

interface RoleResult {
  roleId: string;
  roleName: string;
  providerLabel: string;
  model: string;
  output: string;
  error?: string;
}

export const WritersRoomTab: React.FC<WritersRoomTabProps> = ({
  project,
  chapters,
  builtContext,
  onChaptersUpdated,
  onOpenAIConnections,
}) => {
  const [roles, setRoles] = useState<WriterRole[]>(() => StorageService.getWriterRoles());
  const [selectedRoleIds, setSelectedRoleIds] = useState<string[]>(() =>
    roles.slice(0, 3).map((r) => r.id)
  );
  const [topic, setTopic] = useState('Review the active project context and provide actionable creative feedback.');
  const [running, setRunning] = useState(false);
  const [currentRoleName, setCurrentRoleName] = useState('');
  const [results, setResults] = useState<RoleResult[]>([]);
  const [synthesis, setSynthesis] = useState('');
  const [synthesizing, setSynthesizing] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [roleRoutes, setRoleRoutes] = useState<Record<string, { providerId: AIProviderId; model: string }>>({});
  const [compareLeftId, setCompareLeftId] = useState<string>('');
  const [compareRightId, setCompareRightId] = useState<string>('');
  const [showCompareView, setShowCompareView] = useState(false);

  // Custom role creator
  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleFocus, setNewRoleFocus] = useState('');
  const [newRolePrompt, setNewRolePrompt] = useState('');

  const abortRef = useRef<AbortController | null>(null);

  const globalAI = StorageService.getGlobalAIState();
  const route =
    project.aiPreferences?.taskRouting?.['writers-room'] ||
    globalAI.taskRouting?.['writers-room'];
  const providerId: AIProviderId =
    route?.providerId || project.aiPreferences?.defaultProviderId || globalAI.defaultProviderId;
  const model =
    route?.model ||
    globalAI.providers[providerId]?.defaultModel ||
    PROVIDER_CATALOG[providerId].defaultModel;
  const apiKey = StorageService.getProviderApiKey(providerId);
  const providerMeta = PROVIDER_CATALOG[providerId];

  const resolveRoleTarget = (roleId: string) => {
    const override = roleRoutes[roleId];
    const pid = override?.providerId || providerId;
    const mod =
      override?.model?.trim() ||
      globalAI.providers[pid]?.defaultModel ||
      PROVIDER_CATALOG[pid].defaultModel;
    return {
      pid,
      mod,
      meta: PROVIDER_CATALOG[pid],
      key: StorageService.getProviderApiKey(pid),
      baseUrl: globalAI.providers[pid]?.baseUrl,
    };
  };

  const allProviderIds = Object.keys(PROVIDER_CATALOG) as AIProviderId[];

  const toggleRole = (id: string) => {
    setSelectedRoleIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleAddCustomRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRoleName.trim() || !newRolePrompt.trim()) return;
    const role: WriterRole = {
      id: `role-${Date.now()}`,
      name: newRoleName.trim(),
      focus: newRoleFocus.trim() || 'Custom perspective',
      systemPrompt: newRolePrompt.trim(),
      isCustom: true,
    };
    const next = [...roles, role];
    await StorageService.saveWriterRoles(next);
    setRoles(next);
    setSelectedRoleIds((prev) => [...prev, role.id]);
    setNewRoleName('');
    setNewRoleFocus('');
    setNewRolePrompt('');
  };

  const handleDeleteRole = async (id: string) => {
    const next = roles.filter((r) => r.id !== id);
    await StorageService.saveWriterRoles(next);
    setRoles(next);
    setSelectedRoleIds((prev) => prev.filter((x) => x !== id));
  };

  const handleRunRoom = async () => {
    if (selectedRoleIds.length === 0 || running) return;
    const chosenRoles = roles.filter((r) => selectedRoleIds.includes(r.id));
    const missingKeyRole = chosenRoles.find((r) => {
      const target = resolveRoleTarget(r.id);
      return target.meta.requiresKey && !target.key;
    });
    if (missingKeyRole) {
      onOpenAIConnections();
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setResults([]);
    setSynthesis('');
    setShowCompareView(false);

    const collected: RoleResult[] = [];

    for (const role of chosenRoles) {
      if (controller.signal.aborted) break;
      setCurrentRoleName(role.name);
      const target = resolveRoleTarget(role.id);
      try {
        const res = await AIService.runTask({
          providerId: target.pid,
          apiKey: target.key,
          baseUrl: target.baseUrl,
          modelName: target.mod,
          mode: 'editor',
          contextText: builtContext.text,
          prompt: topic,
          customSystemDirective: `You are acting as ${role.name} (Focus: ${role.focus}). ${role.systemPrompt} Do not invent canon facts or overwrite the manuscript.`,
          signal: controller.signal,
          usageContext: {
            projectId: project.id,
            projectTitle: project.title,
            task: 'writers-room',
          },
        });
        collected.push({
          roleId: role.id,
          roleName: role.name,
          providerLabel: target.meta.shortName,
          model: target.mod,
          output: res.text,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        collected.push({
          roleId: role.id,
          roleName: role.name,
          providerLabel: target.meta.shortName,
          model: target.mod,
          output: '',
          error: msg,
        });
        if (controller.signal.aborted) break;
      }
      setResults([...collected]);
    }

    if (collected.length >= 2) {
      setCompareLeftId(collected[0].roleId);
      setCompareRightId(collected[1].roleId);
    }

    setCurrentRoleName('');
    setRunning(false);
    abortRef.current = null;
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const handleSynthesize = async () => {
    const valid = results.filter((r) => r.output.trim());
    if (valid.length === 0) return;

    if (providerMeta.requiresKey && !apiKey) {
      // Offline/no-key local synthesis fallback
      setSynthesis(
        valid.map((r) => `## ${r.roleName}\n${r.output.slice(0, 600)}`).join('\n\n')
      );
      return;
    }

    setSynthesizing(true);
    try {
      const combined = valid.map((r) => `### ${r.roleName}\n${r.output}`).join('\n\n');
      const res = await AIService.runTask({
        providerId,
        apiKey,
        baseUrl: globalAI.providers[providerId]?.baseUrl,
        modelName: model,
        mode: 'editor',
        contextText: combined,
        prompt:
          'Synthesize these editorial notes into a single, clear, prioritized revision checklist for the author.',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'writers-room',
        },
      });
      setSynthesis(res.text);
    } catch (err) {
      setSynthesis(err instanceof Error ? err.message : 'Synthesis failed.');
    } finally {
      setSynthesizing(false);
    }
  };

  const handleSaveAsDraftNoteChapter = async (content: string) => {
    if (!content.trim()) return;
    const nextNum = chapters.length + 1;
    const ch: Chapter = {
      id: `chap-${Date.now()}`,
      novelId: project.id,
      chapterNumber: nextNum,
      title: `Writers' Room Notes (Ch. ${nextNum})`,
      objectives: topic,
      scenePlanning: '',
      content: content.trim(),
      wordCount: content.trim().split(/\s+/).length,
      status: 'Outline',
      revisions: [],
      branches: [],
      updatedAt: Date.now(),
    };
    const next = [...chapters, ch];
    await StorageService.saveChapters(project.id, next);
    onChaptersUpdated(next);
    setSavedNotice('Saved notes as a new Outline chapter without altering existing prose.');
    setTimeout(() => setSavedNotice(''), 3000);
  };

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Writers&apos; Room
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              User-selected editorial perspectives run sequentially on your active context with explicit stop & review controls
            </p>
          </div>
        </div>
      </div>

      {/* Role Selector */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">1. Select Perspectives ({selectedRoleIds.length} selected)</h3>
          <span className="text-xs text-zinc-500 font-mono-tabular">
            {selectedRoleIds.length} sequential calls · {providerMeta.shortName} ({model || 'no model'})
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {roles.map((r) => {
            const active = selectedRoleIds.includes(r.id);
            const target = resolveRoleTarget(r.id);
            return (
              <div
                key={r.id}
                onClick={() => toggleRole(r.id)}
                className={`p-3 rounded-xl border cursor-pointer transition-colors flex flex-col justify-between gap-2 ${
                  active
                    ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500'
                    : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">{r.name}</div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 line-clamp-2">{r.focus}</div>
                  </div>
                  {r.isCustom && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteRole(r.id);
                      }}
                      className="p-1 text-zinc-400 hover:text-red-500 shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {active && (
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="pt-2 border-t border-indigo-200/70 dark:border-indigo-800/60 flex items-center gap-1.5"
                  >
                    <select
                      aria-label={`Provider for ${r.name}`}
                      value={roleRoutes[r.id]?.providerId || ''}
                      onChange={(e) => {
                        const val = e.target.value as AIProviderId | '';
                        if (!val) {
                          setRoleRoutes((prev) => {
                            const next = { ...prev };
                            delete next[r.id];
                            return next;
                          });
                        } else {
                          const defaultMod =
                            globalAI.providers[val]?.defaultModel || PROVIDER_CATALOG[val].defaultModel;
                          setRoleRoutes((prev) => ({ ...prev, [r.id]: { providerId: val, model: defaultMod } }));
                        }
                      }}
                      className="flex-1 min-w-0 bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2 py-1 text-[11px]"
                    >
                      <option value="">Default ({providerMeta.shortName})</option>
                      {allProviderIds.map((pid) => (
                        <option key={pid} value={pid}>
                          {PROVIDER_CATALOG[pid].shortName}
                        </option>
                      ))}
                    </select>
                    <span className="text-[10px] text-zinc-500 truncate max-w-[95px]" title={target.mod}>
                      {target.mod}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Custom Role Form */}
        <form onSubmit={handleAddCustomRole} className="pt-3 border-t border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-4 gap-2">
          <input
            type="text"
            value={newRoleName}
            onChange={(e) => setNewRoleName(e.target.value)}
            placeholder="Custom role name..."
            className="min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
          />
          <input
            type="text"
            value={newRoleFocus}
            onChange={(e) => setNewRoleFocus(e.target.value)}
            placeholder="Focus area..."
            className="min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
          />
          <input
            type="text"
            value={newRolePrompt}
            onChange={(e) => setNewRolePrompt(e.target.value)}
            placeholder="Instruction for this role..."
            className="min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
          />
          <button
            type="submit"
            className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center justify-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Add Role
          </button>
        </form>
      </div>

      {/* Prompt & Execution Control */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-3">
        <label className="block text-sm font-semibold">2. Session Prompt & Pre-Execution Review</label>
        <textarea
          rows={2}
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-xs sm:text-sm"
        />
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
          <div className="space-y-0.5">
            <div>
              Planned calls: {selectedRoleIds.length} · ~{builtContext.approxTokens.toLocaleString()} context tokens per call
            </div>
            {selectedRoleIds.length > 0 && (
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Queue:{' '}
                {roles
                  .filter((r) => selectedRoleIds.includes(r.id))
                  .map((r) => {
                    const t = resolveRoleTarget(r.id);
                    return `${r.name} (${t.meta.shortName}/${t.mod})`;
                  })
                  .join(' → ')}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            {running ? (
              <button
                onClick={handleStop}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-medium flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-current" /> Stop ({currentRoleName})
              </button>
            ) : (
              <button
                onClick={handleRunRoom}
                disabled={selectedRoleIds.length === 0}
                className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5" />
                {roles
                  .filter((r) => selectedRoleIds.includes(r.id))
                  .some((r) => {
                    const t = resolveRoleTarget(r.id);
                    return t.meta.requiresKey && !t.key;
                  })
                  ? 'Connect API Key to Run'
                  : "Run Writers' Room"}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Results */}
      {results.length > 0 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-base font-semibold">Perspective Reviews</h3>
            <div className="flex flex-wrap items-center gap-2">
              {results.length >= 2 && (
                <button
                  onClick={() => setShowCompareView((v) => !v)}
                  className={`min-h-[40px] px-3.5 py-2 rounded-xl border text-xs font-medium flex items-center gap-1.5 ${
                    showCompareView
                      ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500 text-indigo-700 dark:text-indigo-300'
                      : 'border-zinc-300 dark:border-zinc-700'
                  }`}
                >
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                  {showCompareView ? 'Grid View' : 'Compare Two Perspectives'}
                </button>
              )}
              <button
                onClick={handleSynthesize}
                disabled={synthesizing || running}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium flex items-center gap-1.5"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {synthesizing ? 'Synthesizing...' : 'Synthesize Final Review'}
              </button>
            </div>
          </div>

          {synthesis && (
            <div className="p-5 rounded-2xl border border-indigo-300 dark:border-indigo-800 bg-indigo-50/50 dark:bg-indigo-950/30 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-indigo-950 dark:text-indigo-200">
                  Synthesized Action Checklist
                </span>
                <button
                  onClick={() => handleSaveAsDraftNoteChapter(synthesis)}
                  className="min-h-[36px] px-3 py-1 rounded-lg bg-indigo-700 text-white text-xs font-medium flex items-center gap-1"
                >
                  <FilePlus className="w-3.5 h-3.5" /> Save as Outline Note
                </button>
              </div>
              <div className="text-xs sm:text-sm whitespace-pre-wrap leading-relaxed">{synthesis}</div>
            </div>
          )}

          {savedNotice && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
              <Check className="w-4 h-4" /> {savedNotice}
            </div>
          )}

          {showCompareView && results.length >= 2 ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <select
                  value={compareLeftId}
                  onChange={(e) => setCompareLeftId(e.target.value)}
                  className="min-h-[40px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs font-medium"
                >
                  {results.map((r) => (
                    <option key={r.roleId} value={r.roleId}>
                      Left: {r.roleName} ({r.providerLabel})
                    </option>
                  ))}
                </select>
                <select
                  value={compareRightId}
                  onChange={(e) => setCompareRightId(e.target.value)}
                  className="min-h-[40px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs font-medium"
                >
                  {results.map((r) => (
                    <option key={r.roleId} value={r.roleId}>
                      Right: {r.roleName} ({r.providerLabel})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {[compareLeftId, compareRightId].map((rid, idx) => {
                  const r = results.find((x) => x.roleId === rid);
                  if (!r) return null;
                  return (
                    <div
                      key={`${rid}-${idx}`}
                      className="bg-white dark:bg-zinc-900 border border-indigo-200 dark:border-indigo-900 rounded-2xl p-4 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-200 dark:border-zinc-800">
                        <div>
                          <div className="text-sm font-semibold">{r.roleName}</div>
                          <div className="text-[11px] text-zinc-500">
                            {r.providerLabel} · {r.model}
                          </div>
                        </div>
                        {r.output && (
                          <button
                            onClick={() => handleSaveAsDraftNoteChapter(r.output)}
                            className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline"
                          >
                            Save Note
                          </button>
                        )}
                      </div>
                      {r.error ? (
                        <p className="text-xs text-red-600 dark:text-red-400">{r.error}</p>
                      ) : (
                        <p className="text-xs whitespace-pre-wrap leading-relaxed text-zinc-700 dark:text-zinc-300">
                          {r.output}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {results.map((r) => (
                <div
                  key={r.roleId}
                  className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <span className="text-sm font-semibold block">{r.roleName}</span>
                      <span className="text-[11px] text-zinc-500">
                        {r.providerLabel} · {r.model}
                      </span>
                    </div>
                    {r.output && (
                      <button
                        onClick={() => handleSaveAsDraftNoteChapter(r.output)}
                        className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline shrink-0"
                      >
                        Save Note
                      </button>
                    )}
                  </div>
                  {r.error ? (
                    <p className="text-xs text-red-600 dark:text-red-400">{r.error}</p>
                  ) : (
                    <p className="text-xs whitespace-pre-wrap leading-relaxed text-zinc-700 dark:text-zinc-300">
                      {r.output}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
