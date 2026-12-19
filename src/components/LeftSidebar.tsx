import React, { useState } from 'react';
import { Novel } from '../types';
import { StorageService } from '../db/storage';
import { PWAInstallButton } from './PWAInstallButton';
import {
  Plus,
  Search,
  MessageSquare,
  FileText,
  BookOpen,
  Users,
  Globe,
  Calendar,
  BookMarked,
  Brain,
  MessageCircle,
  Settings,
  Key,
  Download,
  Sun,
  Moon,
  Pin,
  Copy,
  Archive,
  Trash2,
  Edit2,
  X,
  Check,
  LayoutDashboard,
  GitCompare,
  Activity,
} from 'lucide-react';

export type WorkspaceView =
  | 'dashboard'
  | 'chat'
  | 'manuscript'
  | 'guide'
  | 'characters'
  | 'world'
  | 'timeline'
  | 'research'
  | 'intelligence'
  | 'writers-room'
  | 'compare'
  | 'usage'
  | 'search'
  | 'settings';

interface LeftSidebarProps {
  projects: Novel[];
  activeProjectId: string;
  activeView: WorkspaceView;
  theme: 'light' | 'dark';
  onSelectProject: (id: string) => void;
  onSelectView: (view: WorkspaceView) => void;
  onNewProject: () => void;
  onRenameProject: (project: Novel, newTitle: string) => void;
  onTogglePin: (project: Novel) => void;
  onDuplicateProject: (id: string) => void;
  onToggleArchive: (project: Novel) => void;
  onDeleteProject: (id: string) => void;
  onOpenAIConnections: () => void;
  onOpenExport: () => void;
  onToggleTheme: () => void;
  onCloseMobile?: () => void;
}

const VIEW_NAV: { id: WorkspaceView; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'chat', label: 'AI Chat', icon: MessageSquare },
  { id: 'manuscript', label: 'Manuscript', icon: FileText },
  { id: 'guide', label: 'Story Guide', icon: BookOpen },
  { id: 'characters', label: 'Characters', icon: Users },
  { id: 'world', label: 'Worldbuilding', icon: Globe },
  { id: 'timeline', label: 'Timeline', icon: Calendar },
  { id: 'research', label: 'Research', icon: BookMarked },
  { id: 'intelligence', label: 'Story Intelligence', icon: Brain },
  { id: 'writers-room', label: "Writers' Room", icon: MessageCircle },
  { id: 'compare', label: 'Model Comparison', icon: GitCompare },
  { id: 'usage', label: 'AI Usage', icon: Activity },
  { id: 'search', label: 'Project Search', icon: Search },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  projects,
  activeProjectId,
  activeView,
  theme,
  onSelectProject,
  onSelectView,
  onNewProject,
  onRenameProject,
  onTogglePin,
  onDuplicateProject,
  onToggleArchive,
  onDeleteProject,
  onOpenAIConnections,
  onOpenExport,
  onToggleTheme,
  onCloseMobile,
}) => {
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const connectedCount = StorageService.getConnectedProviders().length;

  const filteredProjects = projects
    .filter((p) => (showArchived ? true : !p.archived))
    .filter(
      (p) =>
        !search.trim() ||
        p.title.toLowerCase().includes(search.toLowerCase()) ||
        p.genre.toLowerCase().includes(search.toLowerCase())
    )
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

  const archivedCount = projects.filter((p) => p.archived).length;

  return (
    <aside
      aria-label="Workspace sidebar"
      className="h-full flex flex-col bg-white dark:bg-zinc-900 border-r border-zinc-200 dark:border-zinc-800 text-zinc-900 dark:text-zinc-100 select-none"
    >
      {/* Brand Header */}
      <div className="px-4 py-3.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between shrink-0">
        <div className="min-w-0">
          <div className="font-display font-bold text-base tracking-tight truncate">
            AI Novel Studio
          </div>
          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
            Local-First BYOK Workspace
          </div>
        </div>
        {onCloseMobile && (
          <button
            onClick={onCloseMobile}
            aria-label="Close navigation"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 md:hidden"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Primary Action + Search */}
      <div className="p-3 space-y-2 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
        <button
          onClick={onNewProject}
          className="min-h-[44px] w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold transition-colors"
        >
          <Plus className="w-4 h-4" /> New Writing Project
        </button>
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-3" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects..."
            className="w-full min-h-[38px] pl-8 pr-3 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>
      </div>

      {/* Scrollable Projects + Views */}
      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* Projects Section */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
              Projects ({filteredProjects.length})
            </span>
            {archivedCount > 0 && (
              <button
                onClick={() => setShowArchived(!showArchived)}
                className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
              >
                {showArchived ? 'Hide archived' : `Archived (${archivedCount})`}
              </button>
            )}
          </div>

          {filteredProjects.length === 0 ? (
            <p className="text-xs text-zinc-500 px-2 py-2">No matching projects.</p>
          ) : (
            filteredProjects.map((p) => {
              const active = p.id === activeProjectId;
              const isRenaming = renamingId === p.id;
              return (
                <div
                  key={p.id}
                  role="button"
                  tabIndex={0}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => {
                    if (!isRenaming) {
                      onSelectProject(p.id);
                      onCloseMobile?.();
                    }
                  }}
                  onKeyDown={(e) => {
                    if (isRenaming || e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectProject(p.id);
                      onCloseMobile?.();
                    }
                  }}
                  className={`group rounded-xl px-3 py-2 border cursor-pointer transition-colors ${
                    active
                      ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-400 dark:border-indigo-700'
                      : 'bg-transparent border-transparent hover:bg-zinc-100 dark:hover:bg-zinc-800/70'
                  }`}
                >
                  {isRenaming ? (
                    <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="text"
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            onRenameProject(p, renameValue);
                            setRenamingId(null);
                          } else if (e.key === 'Escape') {
                            setRenamingId(null);
                          }
                        }}
                        className="flex-1 min-w-0 bg-white dark:bg-zinc-950 border border-indigo-400 rounded-lg px-2 py-1 text-xs"
                      />
                      <button
                        onClick={() => {
                          onRenameProject(p, renameValue);
                          setRenamingId(null);
                        }}
                        className="p-1 text-emerald-600"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5 text-xs font-semibold truncate text-zinc-900 dark:text-zinc-100">
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: p.coverColor || '#4338CA' }}
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {p.pinned ? '★ ' : ''}
                            {p.title}
                          </span>
                        </span>
                        {p.archived && (
                          <span className="text-[10px] text-zinc-400 shrink-0">Archived</span>
                        )}
                      </div>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                        {p.genre} · {p.language}
                      </div>

                      {active && (
                        <div
                          className="flex items-center gap-1 mt-1.5 pt-1.5 border-t border-indigo-200/70 dark:border-indigo-800/50"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            onClick={() => {
                              setRenamingId(p.id);
                              setRenameValue(p.title);
                            }}
                            title="Rename"
                            className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                          >
                            <Edit2 className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => onTogglePin(p)}
                            title={p.pinned ? 'Unpin' : 'Pin'}
                            className={`p-1.5 rounded-lg ${p.pinned ? 'text-indigo-600' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'}`}
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => onDuplicateProject(p.id)}
                            title="Duplicate Project"
                            className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                          >
                            <Copy className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => onToggleArchive(p)}
                            title={p.archived ? 'Unarchive' : 'Archive'}
                            className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                          >
                            <Archive className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() =>
                              setPendingDeleteId(pendingDeleteId === p.id ? null : p.id)
                            }
                            title="Delete Project"
                            className="p-1.5 rounded-lg text-zinc-400 hover:text-red-500 ml-auto"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                      {active && pendingDeleteId === p.id && (
                        <div
                          className="mt-2 p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 space-y-1.5 text-[11px]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <p className="text-red-900 dark:text-red-200">
                            Permanently delete &ldquo;{p.title}&rdquo; and all its chapters? This cannot be undone.
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                onDeleteProject(p.id);
                                setPendingDeleteId(null);
                              }}
                              className="px-2 py-1 rounded bg-red-600 text-white font-medium"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                onToggleArchive(p);
                                setPendingDeleteId(null);
                              }}
                              className="px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                            >
                              Archive
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingDeleteId(null)}
                              className="px-2 py-1 text-zinc-600 dark:text-zinc-300"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Active Workspace Views */}
        <nav aria-label="Workspace tools" className="space-y-1">
          <div className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400 px-1 pb-1">
            Workspace Tools
          </div>
          {VIEW_NAV.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  onSelectView(item.id);
                  onCloseMobile?.();
                }}
                className={`w-full min-h-[42px] px-3 py-2 rounded-xl flex items-center gap-2.5 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
                    : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Bottom Utilities */}
      <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 space-y-1.5 shrink-0">
        <button
          onClick={onOpenAIConnections}
          className="min-h-[42px] w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          <span className="flex items-center gap-2">
            <Key className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            AI Connections
          </span>
          <span className="font-mono-tabular text-[11px] text-zinc-500">
            {connectedCount > 0 ? `${connectedCount} key` : 'Manual'}
          </span>
        </button>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={onOpenExport}
            className="min-h-[42px] flex items-center justify-center gap-1.5 px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <Download className="w-3.5 h-3.5" /> Export
          </button>
          <button
            onClick={onToggleTheme}
            className="min-h-[42px] flex items-center justify-center gap-1.5 px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>

        <PWAInstallButton />
      </div>
    </aside>
  );
};
