import React, { useState } from 'react';
import {
  Novel,
  StoryBible,
  Character,
  Chapter,
  CanonFact,
  ProjectFile,
  WorldBuildingItem,
  TimelineEvent,
  ResearchItem,
  StyleProfile,
} from '../types';
import { ContextSelection, BuiltContext } from '../services/contextEngine';
import { StorageService } from '../db/storage';
import {
  Layers,
  BookOpen,
  Users,
  Paperclip,
  Upload,
  Trash2,
  Lock,
  Plus,
  X,
  ArrowRight,
  Eye,
  ChevronsLeftRight,
} from 'lucide-react';

interface RightInspectorPanelProps {
  project: Novel;
  guide: StoryBible;
  characters: Character[];
  chapters: Chapter[];
  world: WorldBuildingItem[];
  timeline: TimelineEvent[];
  research: ResearchItem[];
  canonFacts: CanonFact[];
  styleProfile: StyleProfile;
  files: ProjectFile[];
  selection: ContextSelection;
  onChangeSelection: (next: ContextSelection) => void;
  builtContext: BuiltContext;
  onFilesUpdated: (files: ProjectFile[]) => void;
  onCanonUpdated: (facts: CanonFact[]) => void;
  onJumpToView: (view: 'guide' | 'characters' | 'intelligence' | 'manuscript') => void;
  onCloseMobile?: () => void;
  isWide?: boolean;
  onToggleWidth?: () => void;
}

export const RightInspectorPanel: React.FC<RightInspectorPanelProps> = ({
  project,
  guide,
  characters,
  chapters,
  world,
  timeline,
  research,
  canonFacts,
  styleProfile,
  files,
  selection,
  onChangeSelection,
  builtContext,
  onFilesUpdated,
  onCanonUpdated,
  onJumpToView,
  onCloseMobile,
  isWide = false,
  onToggleWidth,
}) => {
  const [tab, setTab] = useState<'context' | 'guide' | 'cast' | 'files'>('context');
  const [showRawPreview, setShowRawPreview] = useState(false);
  const [quickFact, setQuickFact] = useState('');
  const [fileError, setFileError] = useState('');
  const [fileAttribution, setFileAttribution] = useState('');

  const toggleFlag = (
    key: keyof Pick<
      ContextSelection,
      | 'includeProjectMeta'
      | 'includeStoryGuide'
      | 'includeChapterContent'
      | 'includePreviousSummary'
      | 'includeTimeline'
      | 'includeWorld'
      | 'includeResearch'
      | 'includeCanonFacts'
      | 'includeStyleProfile'
    >
  ) => {
    onChangeSelection({
      ...selection,
      [key]: !selection[key],
    });
  };

  const toggleChar = (id: string) => {
    const exists = selection.selectedCharacterIds.includes(id);
    const nextIds = exists
      ? selection.selectedCharacterIds.filter((c) => c !== id)
      : [...selection.selectedCharacterIds, id];
    onChangeSelection({ ...selection, selectedCharacterIds: nextIds });
  };

  const toggleFile = (id: string) => {
    const exists = selection.selectedFileIds.includes(id);
    const nextIds = exists
      ? selection.selectedFileIds.filter((f) => f !== id)
      : [...selection.selectedFileIds, id];
    onChangeSelection({ ...selection, selectedFileIds: nextIds });
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setFileError('');
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1_500_000) {
      setFileError('File exceeds 1.5 MB local text limit. Split large documents before importing.');
      e.target.value = '';
      return;
    }
    try {
      const content = await file.text();
      const newFile: ProjectFile = {
        id: `file-${Date.now()}`,
        projectId: project.id,
        name: file.name,
        mimeType: file.type || 'text/plain',
        content,
        size: file.size,
        attribution: fileAttribution.trim() || undefined,
        createdAt: Date.now(),
      };
      const updated = [newFile, ...files];
      await StorageService.saveProjectFiles(project.id, updated);
      onFilesUpdated(updated);
      onChangeSelection({
        ...selection,
        selectedFileIds: [...selection.selectedFileIds, newFile.id],
      });
      setFileAttribution('');
    } catch {
      setFileError('Could not read text from this file. Use .txt, .md, .csv, or .json files.');
    }
    e.target.value = '';
  };

  const handleDeleteFile = async (fileId: string) => {
    const updated = files.filter((f) => f.id !== fileId);
    await StorageService.saveProjectFiles(project.id, updated);
    onFilesUpdated(updated);
    onChangeSelection({
      ...selection,
      selectedFileIds: selection.selectedFileIds.filter((id) => id !== fileId),
    });
  };

  const handleAddQuickCanonFact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickFact.trim()) return;
    const fact: CanonFact = {
      id: `canon-${Date.now()}`,
      projectId: project.id,
      category: 'Fact',
      statement: quickFact.trim(),
      locked: true,
      createdAt: Date.now(),
    };
    const updated = [fact, ...canonFacts];
    await StorageService.saveCanonFacts(project.id, updated);
    onCanonUpdated(updated);
    setQuickFact('');
  };

  const hasStyleData = Boolean(
    styleProfile.narrativeVoice ||
      styleProfile.sentenceLength ||
      styleProfile.vocabulary ||
      styleProfile.customNotes
  );

  return (
    <aside
      aria-label="Project Inspector"
      className="h-full flex flex-col bg-white dark:bg-zinc-900 border-l border-zinc-200 dark:border-zinc-800 text-zinc-900 dark:text-zinc-100"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between shrink-0">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Project Inspector</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 font-mono-tabular">
            ~{builtContext.approxTokens.toLocaleString()} tokens · {builtContext.charCount.toLocaleString()} chars
          </p>
        </div>
        <div className="flex items-center gap-1">
          {onToggleWidth && (
            <button
              type="button"
              onClick={onToggleWidth}
              aria-label={isWide ? 'Use standard inspector width' : 'Widen inspector panel'}
              title={isWide ? 'Standard width' : 'Widen inspector'}
              className="hidden lg:flex min-h-[36px] min-w-[36px] items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <ChevronsLeftRight className="w-4 h-4" />
            </button>
          )}
          {onCloseMobile && (
            <button
              onClick={onCloseMobile}
              aria-label="Close inspector"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 lg:hidden"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div role="tablist" aria-label="Inspector Tabs" className="grid grid-cols-4 border-b border-zinc-200 dark:border-zinc-800 shrink-0 text-xs">
        {(
          [
            { id: 'context', label: 'Context', icon: Layers },
            { id: 'guide', label: 'Guide', icon: BookOpen },
            { id: 'cast', label: 'Cast', icon: Users },
            { id: 'files', label: 'Files', icon: Paperclip },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              role="tab"
              aria-selected={active}
              onClick={() => setTab(item.id)}
              className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 border-b-2 transition-colors ${
                active
                  ? 'border-indigo-600 text-indigo-700 dark:text-indigo-400 font-medium'
                  : 'border-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {tab === 'context' && (
          <>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
              Only checked items from <strong className="text-zinc-800 dark:text-zinc-200">{project.title}</strong> are sent with AI prompts.
            </p>

            {/* Target Chapter */}
            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Active Chapter Context
              </label>
              <select
                value={selection.chapterId || ''}
                onChange={(e) => onChangeSelection({ ...selection, chapterId: e.target.value || undefined })}
                className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs text-zinc-900 dark:text-zinc-100"
              >
                <option value="">No specific chapter</option>
                {chapters
                  .slice()
                  .sort((a, b) => a.chapterNumber - b.chapterNumber)
                  .map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      Ch. {ch.chapterNumber}: {ch.title}
                    </option>
                  ))}
              </select>
            </div>

            {/* Checkboxes */}
            <div className="space-y-1.5">
              {(
                [
                  { key: 'includeProjectMeta', label: 'Project Info & Tone', available: true },
                  { key: 'includeStoryGuide', label: 'Story Guide', available: Boolean(guide.premise || guide.setting || guide.storyRules.length) },
                  { key: 'includeChapterContent', label: 'Selected Chapter Draft (bounded)', available: Boolean(selection.chapterId) },
                  { key: 'includePreviousSummary', label: 'Previous Chapter Summary', available: Boolean(selection.chapterId) },
                  { key: 'includeCanonFacts', label: `Canon Facts (${canonFacts.length})`, available: canonFacts.length > 0 },
                  { key: 'includeWorld', label: `World Lore (${world.length})`, available: world.length > 0 },
                  { key: 'includeTimeline', label: `Timeline Events (${timeline.length})`, available: timeline.length > 0 },
                  { key: 'includeResearch', label: `Research Notes (${research.length})`, available: research.length > 0 },
                  { key: 'includeStyleProfile', label: 'Writing Style Profile', available: hasStyleData },
                ] as const
              ).map((row) => (
                <label
                  key={row.key}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 cursor-pointer min-h-[42px]"
                >
                  <span className={`text-xs ${row.available ? 'text-zinc-800 dark:text-zinc-200' : 'text-zinc-400 dark:text-zinc-600'}`}>
                    {row.label}
                  </span>
                  <input
                    type="checkbox"
                    checked={Boolean(selection[row.key])}
                    onChange={() => toggleFlag(row.key)}
                    className="w-4 h-4 accent-indigo-600 rounded"
                  />
                </label>
              ))}
            </div>

            {/* Characters Filter */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Characters ({selection.selectedCharacterIds.length}/{characters.length})
                </span>
                {characters.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      onChangeSelection({
                        ...selection,
                        selectedCharacterIds:
                          selection.selectedCharacterIds.length === characters.length
                            ? []
                            : characters.map((c) => c.id),
                      })
                    }
                    className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline"
                  >
                    {selection.selectedCharacterIds.length === characters.length ? 'Clear all' : 'Select all'}
                  </button>
                )}
              </div>
              {characters.length === 0 ? (
                <p className="text-xs text-zinc-500 dark:text-zinc-400">No characters created yet.</p>
              ) : (
                <div className="space-y-1 max-h-36 overflow-y-auto">
                  {characters.map((ch) => (
                    <label
                      key={ch.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer text-xs"
                    >
                      <span className="truncate text-zinc-800 dark:text-zinc-200">
                        {ch.name} · <span className="text-zinc-500">{ch.role}</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={selection.selectedCharacterIds.includes(ch.id)}
                        onChange={() => toggleChar(ch.id)}
                        className="w-4 h-4 accent-indigo-600 rounded shrink-0"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* Preview Compiled Context */}
            <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setShowRawPreview(!showRawPreview)}
                className="w-full min-h-[40px] flex items-center justify-between px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800"
              >
                <span className="flex items-center gap-1.5">
                  <Eye className="w-3.5 h-3.5" />
                  {showRawPreview ? 'Hide Context Preview' : 'Preview Exact Context'}
                </span>
                <span className="font-mono-tabular text-zinc-500">
                  {builtContext.includedLabels.length} sections
                </span>
              </button>
              {showRawPreview && (
                <pre className="mt-2 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono-tabular text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap max-h-60 overflow-y-auto">
                  {builtContext.text || 'No context items selected.'}
                </pre>
              )}
            </div>
          </>
        )}

        {tab === 'guide' && (
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">Story Guide Summary</span>
                <button
                  onClick={() => onJumpToView('guide')}
                  className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
                >
                  Open Editor <ArrowRight className="w-3 h-3" />
                </button>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                {guide.premise || 'No premise saved yet. Open Story Guide to outline your concept and world rules.'}
              </p>
              {guide.setting && (
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  <strong className="text-zinc-700 dark:text-zinc-300">Setting:</strong> {guide.setting}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 flex items-center gap-1">
                  <Lock className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  Locked Canon Facts ({canonFacts.filter((f) => f.locked).length})
                </span>
                <button
                  onClick={() => onJumpToView('intelligence')}
                  className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline"
                >
                  Manage
                </button>
              </div>

              <form onSubmit={handleAddQuickCanonFact} className="flex gap-1.5">
                <input
                  type="text"
                  value={quickFact}
                  onChange={(e) => setQuickFact(e.target.value)}
                  placeholder="Quick add canon rule..."
                  className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                />
                <button
                  type="submit"
                  aria-label="Add canon fact"
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-indigo-700 text-white"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </form>

              <div className="space-y-1.5">
                {canonFacts.slice(0, 8).map((fact) => (
                  <div
                    key={fact.id}
                    className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-700 dark:text-zinc-300"
                  >
                    <span className="text-zinc-500">{fact.category} · </span>
                    {fact.statement}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {tab === 'cast' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Project Cast ({characters.length})
              </span>
              <button
                onClick={() => onJumpToView('characters')}
                className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1"
              >
                Open Characters <ArrowRight className="w-3 h-3" />
              </button>
            </div>
            {characters.length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400 py-6 text-center">
                No characters yet for this project.
              </p>
            ) : (
              <div className="space-y-2">
                {characters.map((c) => (
                  <div
                    key={c.id}
                    className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{c.name}</span>
                      {c.canonLocked && <Lock className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />}
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                      {c.role}
                      {c.archetype ? ` · ${c.archetype}` : ''}
                      {c.age ? ` · Age ${c.age}` : ''}
                    </div>
                    {c.motivation && (
                      <p className="text-xs text-zinc-600 dark:text-zinc-300 mt-1.5 line-clamp-2">{c.motivation}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'files' && (
          <div className="space-y-3">
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Attach local reference text files (.txt, .md, .csv). Stored strictly in your browser IndexedDB for this project.
            </p>
            <input
              type="text"
              value={fileAttribution}
              onChange={(e) => setFileAttribution(e.target.value)}
              placeholder="Optional source attribution / author..."
              className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
            />
            <label className="min-h-[44px] w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 hover:border-indigo-500 text-xs font-medium text-zinc-700 dark:text-zinc-300 cursor-pointer">
              <Upload className="w-4 h-4" />
              Import Local Text / Markdown File
              <input
                type="file"
                accept=".txt,.md,.markdown,.csv,.json,text/*"
                onChange={handleUploadFile}
                className="hidden"
              />
            </label>
            {fileError && <p className="text-xs text-red-600 dark:text-red-400">{fileError}</p>}

            <div className="space-y-2 pt-1">
              {files.length === 0 ? (
                <p className="text-xs text-zinc-500 dark:text-zinc-400 text-center py-4">No attached reference files.</p>
              ) : (
                files.map((f) => {
                  const checked = selection.selectedFileIds.includes(f.id);
                  return (
                    <div
                      key={f.id}
                      className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleFile(f.id)}
                            className="w-4 h-4 accent-indigo-600 rounded shrink-0"
                          />
                          <span className="text-xs font-medium truncate text-zinc-900 dark:text-zinc-100">
                            {f.name}
                          </span>
                        </label>
                        <button
                          onClick={() => handleDeleteFile(f.id)}
                          aria-label={`Delete ${f.name}`}
                          className="p-1.5 text-zinc-400 hover:text-red-500"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono-tabular">
                        {Math.max(1, Math.round(f.size / 1024))} KB
                        {f.attribution ? ` · ${f.attribution}` : ''}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
