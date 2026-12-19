import React, { useState, useMemo } from 'react';
import { Novel, ProjectType } from '../types';
import { StorageService } from '../db/storage';
import { WorkspaceView } from './LeftSidebar';
import {
  Plus,
  Search,
  Pin,
  Archive,
  Copy,
  Trash2,
  ArrowRight,
  FileText,
  MessageSquare,
  BookOpen,
} from 'lucide-react';

interface DashboardTabProps {
  projects: Novel[];
  activeProjectId: string;
  onOpenProject: (id: string, targetView?: WorkspaceView) => void;
  onNewProject: () => void;
  onTogglePin: (project: Novel) => void;
  onDuplicateProject: (id: string) => void;
  onToggleArchive: (project: Novel) => void;
  onDeleteProject: (id: string) => void;
  onUpdateProject: (project: Novel) => void;
}

const COVER_SWATCHES = [
  '#4338CA', // Indigo
  '#0F766E', // Teal
  '#B45309', // Amber
  '#9F1239', // Rose
  '#4D7C0F', // Olive
  '#3F3F46', // Slate
];

const PROJECT_TYPE_LABELS: { id: 'all' | ProjectType; label: string }[] = [
  { id: 'all', label: 'All Types' },
  { id: 'novel', label: 'Novel' },
  { id: 'short-story', label: 'Short Story' },
  { id: 'screenplay', label: 'Screenplay' },
  { id: 'manga', label: 'Manga / Comic' },
  { id: 'non-fiction', label: 'Non-Fiction' },
  { id: 'worldbuilding', label: 'Worldbuilding' },
  { id: 'custom', label: 'Custom' },
];

export const DashboardTab: React.FC<DashboardTabProps> = ({
  projects,
  activeProjectId,
  onOpenProject,
  onNewProject,
  onTogglePin,
  onDuplicateProject,
  onToggleArchive,
  onDeleteProject,
  onUpdateProject,
}) => {
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | ProjectType>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const enriched = useMemo(() => {
    return projects.map((p) => {
      const chs = StorageService.getChapters(p.id);
      const wordCount = chs.reduce((sum, c) => sum + (c.wordCount || 0), 0);
      const progress = p.targetWordCount > 0 ? Math.min(100, Math.round((wordCount / p.targetWordCount) * 100)) : 0;
      const lastActivity = p.lastOpenedAt || p.updatedAt;
      return { project: p, chapterCount: chs.length, wordCount, progress, lastActivity };
    });
  }, [projects]);

  const continueProject = useMemo(() => {
    const activeNonArchived = enriched.filter((e) => !e.project.archived);
    if (activeNonArchived.length === 0) return null;
    return [...activeNonArchived].sort((a, b) => b.lastActivity - a.lastActivity)[0];
  }, [enriched]);

  const filtered = useMemo(() => {
    return enriched.filter(({ project }) => {
      if (!showArchived && project.archived) return false;
      if (typeFilter !== 'all' && (project.projectType || 'novel') !== typeFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          project.title.toLowerCase().includes(q) ||
          project.genre.toLowerCase().includes(q) ||
          project.synopsis.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [enriched, showArchived, typeFilter, search]);

  const pinnedList = filtered.filter((e) => e.project.pinned && !e.project.archived);
  const recentList = filtered
    .filter((e) => !e.project.pinned && !e.project.archived)
    .sort((a, b) => b.lastActivity - a.lastActivity);
  const archivedList = filtered.filter((e) => e.project.archived);

  const renderCard = ({
    project,
    chapterCount,
    wordCount,
    progress,
    lastActivity,
  }: (typeof enriched)[number]) => {
    const accent = project.coverColor || '#4338CA';
    const isCurrent = project.id === activeProjectId;
    return (
      <div
        key={project.id}
        className={`rounded-2xl border bg-white dark:bg-zinc-900 p-4 flex flex-col justify-between gap-3 transition-colors ${
          isCurrent
            ? 'border-indigo-500 dark:border-indigo-500'
            : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
        }`}
      >
        <div className="space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className="w-3.5 h-3.5 rounded-full shrink-0 border border-black/10"
                style={{ backgroundColor: accent }}
                aria-hidden="true"
              />
              <button
                onClick={() => onOpenProject(project.id, 'manuscript')}
                className="font-display font-semibold text-base text-left text-zinc-900 dark:text-zinc-100 hover:text-indigo-700 dark:hover:text-indigo-400 truncate"
              >
                {project.title}
              </button>
            </div>
            <button
              onClick={() => onTogglePin(project)}
              title={project.pinned ? 'Unpin project' : 'Pin project'}
              className={`min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg shrink-0 ${
                project.pinned
                  ? 'text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60'
                  : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
              }`}
            >
              <Pin className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="text-xs text-zinc-500 dark:text-zinc-400">
            {project.genre} · {project.language} · {project.status}
          </div>

          {project.synopsis && (
            <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-2 leading-relaxed">
              {project.synopsis}
            </p>
          )}

          {/* Metrics & Progress */}
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between text-[11px] font-mono-tabular text-zinc-500 dark:text-zinc-400">
              <span>
                {chapterCount} ch · {wordCount.toLocaleString()} words
              </span>
              <span>{progress}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
              <div
                className="h-full rounded-full transition-all"
                style={{ width: `${progress}%`, backgroundColor: accent }}
              />
            </div>
            <div className="text-[11px] text-zinc-400">
              Last activity {new Date(lastActivity).toLocaleDateString()}
            </div>
          </div>
        </div>

        {/* Cover Color Swatches + Actions */}
        <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1" title="Cover color">
            {COVER_SWATCHES.map((hex) => (
              <button
                key={hex}
                type="button"
                aria-label={`Set cover color ${hex}`}
                onClick={() => onUpdateProject({ ...project, coverColor: hex, updatedAt: Date.now() })}
                className={`w-4 h-4 rounded-full border ${
                  accent === hex ? 'border-zinc-900 dark:border-white scale-110' : 'border-transparent opacity-70 hover:opacity-100'
                }`}
                style={{ backgroundColor: hex }}
              />
            ))}
          </div>

          <div className="flex items-center gap-1">
            <button
              onClick={() => onOpenProject(project.id, 'manuscript')}
              className="min-h-[36px] px-2.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
            >
              Open
            </button>
            <button
              onClick={() => onDuplicateProject(project.id)}
              title="Duplicate project"
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onToggleArchive(project)}
              title={project.archived ? 'Restore from archive' : 'Archive project'}
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <Archive className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() =>
                setPendingDeleteId(pendingDeleteId === project.id ? null : project.id)
              }
              title="Delete project"
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-zinc-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        {pendingDeleteId === project.id && (
          <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 space-y-2 text-xs">
            <p className="text-red-900 dark:text-red-200">
              <strong>Permanent deletion warning:</strong> Deleting &ldquo;{project.title}&rdquo; removes all chapters, characters, Story Guide, and chats from local IndexedDB and cannot be undone. Export a backup first if needed.
            </p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onDeleteProject(project.id);
                  setPendingDeleteId(null);
                }}
                className="min-h-[34px] px-3 rounded-lg bg-red-600 text-white font-medium"
              >
                Confirm Delete
              </button>
              <button
                type="button"
                onClick={() => {
                  onToggleArchive(project);
                  setPendingDeleteId(null);
                }}
                className="min-h-[34px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
              >
                Archive Instead
              </button>
              <button
                type="button"
                onClick={() => setPendingDeleteId(null)}
                className="min-h-[34px] px-2.5 rounded-lg text-zinc-600 dark:text-zinc-300"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold text-zinc-900 dark:text-zinc-100">
            Writing Dashboard
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            {projects.length} local projects · Everything stored offline in IndexedDB
          </p>
        </div>
        <button
          onClick={onNewProject}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold flex items-center gap-2"
        >
          <Plus className="w-4 h-4" /> New Project
        </button>
      </div>

      {/* Continue Where I Stopped Hero Card */}
      {continueProject && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="text-xs font-semibold text-indigo-700 dark:text-indigo-400">
              Continue Where You Stopped
            </div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100 truncate">
              {continueProject.project.title}
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {continueProject.chapterCount} chapters · {continueProject.wordCount.toLocaleString()} words ({continueProject.progress}% of goal) ·{' '}
              {continueProject.project.genre}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              onClick={() => onOpenProject(continueProject.project.id, 'manuscript')}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
            >
              <FileText className="w-4 h-4" /> Resume Writing <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => onOpenProject(continueProject.project.id, 'chat')}
              className="min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5"
            >
              <MessageSquare className="w-4 h-4" /> AI Chat
            </button>
            <button
              onClick={() => onOpenProject(continueProject.project.id, 'guide')}
              className="min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5"
            >
              <BookOpen className="w-4 h-4" /> Story Guide
            </button>
          </div>
        </div>
      )}

      {/* Search & Category Filter */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-3" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter projects by title, genre, or synopsis..."
            className="w-full min-h-[44px] pl-9 pr-3 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-sm"
          />
        </div>
        <select
          aria-label="Filter by project category"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as 'all' | ProjectType)}
          className="min-h-[44px] px-3 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs font-medium"
        >
          {PROJECT_TYPE_LABELS.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <button
          onClick={() => setShowArchived(!showArchived)}
          className={`min-h-[44px] px-3.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 ${
            showArchived
              ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100'
              : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300'
          }`}
        >
          <Archive className="w-3.5 h-3.5" />
          {showArchived ? 'Showing Archived' : `Show Archived (${projects.filter((p) => p.archived).length})`}
        </button>
      </div>

      {/* Pinned Projects */}
      {pinnedList.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            Pinned Projects ({pinnedList.length})
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {pinnedList.map(renderCard)}
          </div>
        </section>
      )}

      {/* Recent / Active Projects */}
      <section className="space-y-3">
        <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
          Recent Projects ({recentList.length})
        </h3>
        {recentList.length === 0 && pinnedList.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-700 p-8 text-center text-sm text-zinc-500">
            No matching projects found. Create a new writing project or clear your filters.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {recentList.map(renderCard)}
          </div>
        )}
      </section>

      {/* Archived Projects */}
      {showArchived && archivedList.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            Archived Projects ({archivedList.length})
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 opacity-80">
            {archivedList.map(renderCard)}
          </div>
        </section>
      )}
    </div>
  );
};
