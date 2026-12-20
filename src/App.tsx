import React, { useState, useEffect, useMemo, useRef, Suspense, lazy } from 'react';
import {
  Novel,
  StoryBible,
  Character,
  Chapter,
  WorldBuildingItem,
  TimelineEvent,
  ResearchItem,
  CanonFact,
  PlotThread,
  StyleProfile,
  ProjectFile,
  ProjectType,
} from './types';
import { StorageService, createEmptyStoryGuide } from './db/storage';
import { STARTER_PACKS, createRecordsFromStarterPack } from './data/starterPacks';
import { buildProjectContext, ContextSelection } from './services/contextEngine';
import { LeftSidebar, WorkspaceView } from './components/LeftSidebar';
import { OfflineBanner } from './components/PWAInstallButton';
import { AllSeasonAtmosphereOverlay } from './components/AllSeasonAtmosphereOverlay';
import { useDialogAccessibility } from './hooks/useDialogAccessibility';
import './services/mcp/localBridge';

const AIChatWorkspace = lazy(() =>
  import('./components/AIChatWorkspace').then((m) => ({ default: m.AIChatWorkspace }))
);
const RightInspectorPanel = lazy(() =>
  import('./components/RightInspectorPanel').then((m) => ({ default: m.RightInspectorPanel }))
);

const ChaptersTab = lazy(() =>
  import('./components/modules/ChaptersTab').then((m) => ({ default: m.ChaptersTab }))
);
const CharactersTab = lazy(() =>
  import('./components/modules/CharactersTab').then((m) => ({ default: m.CharactersTab }))
);
const NewProjectModal = lazy(() =>
  import('./components/NewProjectModal').then((m) => ({ default: m.NewProjectModal }))
);
const AIConnectionsModal = lazy(() =>
  import('./components/AIConnectionsModal').then((m) => ({ default: m.AIConnectionsModal }))
);
const ExportModal = lazy(() =>
  import('./components/ExportModal').then((m) => ({ default: m.ExportModal }))
);
const DashboardTab = lazy(() =>
  import('./components/DashboardTab').then((m) => ({ default: m.DashboardTab }))
);
const StoryBibleTab = lazy(() =>
  import('./components/modules/StoryBibleTab').then((m) => ({ default: m.StoryBibleTab }))
);
const WorldTab = lazy(() =>
  import('./components/modules/WorldTab').then((m) => ({ default: m.WorldTab }))
);
const TimelineTab = lazy(() =>
  import('./components/modules/TimelineTab').then((m) => ({ default: m.TimelineTab }))
);
const ResearchTab = lazy(() =>
  import('./components/modules/ResearchTab').then((m) => ({ default: m.ResearchTab }))
);
const StoryIntelligenceTab = lazy(() =>
  import('./components/modules/StoryIntelligenceTab').then((m) => ({
    default: m.StoryIntelligenceTab,
  }))
);
const WritersRoomTab = lazy(() =>
  import('./components/modules/WritersRoomTab').then((m) => ({ default: m.WritersRoomTab }))
);
const ModelComparisonTab = lazy(() =>
  import('./components/modules/ModelComparisonTab').then((m) => ({
    default: m.ModelComparisonTab,
  }))
);
const UsageDashboardTab = lazy(() =>
  import('./components/modules/UsageDashboardTab').then((m) => ({
    default: m.UsageDashboardTab,
  }))
);
const ProjectSearchTab = lazy(() =>
  import('./components/modules/ProjectSearchTab').then((m) => ({ default: m.ProjectSearchTab }))
);
const SettingsTab = lazy(() =>
  import('./components/modules/SettingsTab').then((m) => ({ default: m.SettingsTab }))
);
import {
  Menu,
  PanelRightOpen,
  PanelRightClose,
  Plus,
  BookOpen,
  Key,
  Sun,
  Moon,
} from 'lucide-react';

function getInitialTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
    return 'dark';
  }
  return 'light';
}

export default function App() {
  const [isReady, setIsReady] = useState(false);
  const [novels, setNovels] = useState<Novel[]>([]);
  const [activeNovelId, setActiveNovelId] = useState<string>('');
  const [activeView, setActiveView] = useState<WorkspaceView>('chat');
  const [theme, setTheme] = useState<'light' | 'dark'>(getInitialTheme);

  // Layout panels
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [desktopInspectorOpen, setDesktopInspectorOpen] = useState(true);
  const [desktopInspectorWide, setDesktopInspectorWide] = useState(false);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const mobileNavDrawerRef = useRef<HTMLDivElement | null>(null);
  const mobileInspectorDrawerRef = useRef<HTMLDivElement | null>(null);

  useDialogAccessibility(mobileNavOpen, mobileNavDrawerRef);
  useDialogAccessibility(mobileInspectorOpen, mobileInspectorDrawerRef);

  // Modals & First-Launch Quick Start
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  const [showAIConnectionsModal, setShowAIConnectionsModal] = useState(false);
  const [smartConnectInit, setSmartConnectInit] = useState<{
    providerId?: 'openrouter';
    wizardMode?: 'oauth-callback' | 'auto' | null;
    oauthNotice?: { ok: boolean; text: string } | null;
  }>({});
  const [showExportModal, setShowExportModal] = useState(false);
  const [quickStartTitle, setQuickStartTitle] = useState('');
  const [quickStartType, setQuickStartType] = useState<ProjectType>('novel');

  // Active project isolated data slices
  const [guide, setGuide] = useState<StoryBible>(() => createEmptyStoryGuide(''));
  const [characters, setCharacters] = useState<Character[]>([]);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [world, setWorld] = useState<WorldBuildingItem[]>([]);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [research, setResearch] = useState<ResearchItem[]>([]);
  const [canonFacts, setCanonFacts] = useState<CanonFact[]>([]);
  const [plotThreads, setPlotThreads] = useState<PlotThread[]>([]);
  const [styleProfile, setStyleProfile] = useState<StyleProfile>({
    projectId: '',
    sampleExcerpt: '',
    sentenceLength: '',
    vocabulary: '',
    narrativeVoice: '',
    dialogueStyle: '',
    tone: '',
    descriptionDensity: '',
    pacing: '',
    customNotes: '',
  });
  const [files, setFiles] = useState<ProjectFile[]>([]);

  const [contextSelection, setContextSelection] = useState<ContextSelection>({
    includeProjectMeta: true,
    includeStoryGuide: true,
    selectedCharacterIds: [],
    chapterId: undefined,
    includeChapterContent: true,
    includePreviousSummary: true,
    includeTimeline: false,
    includeWorld: false,
    includeResearch: false,
    includeCanonFacts: true,
    includeStyleProfile: true,
    selectedFileIds: [],
  });

  const applyTheme = (next: 'light' | 'dark') => {
    setTheme(next);
    if (typeof document !== 'undefined') {
      if (next === 'dark') {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }
    }
    try {
      localStorage.setItem('novel_studio_theme', next);
    } catch {
      // ignore
    }
  };

  const loadProjectSlices = (projectId: string) => {
    if (!projectId) return;
    const chs = StorageService.getChapters(projectId);
    const chars = StorageService.getCharacters(projectId);
    const pFiles = StorageService.getProjectFiles(projectId);
    setGuide(StorageService.getStoryBible(projectId));
    setCharacters(chars);
    setChapters(chs);
    setWorld(StorageService.getWorld(projectId));
    setTimeline(StorageService.getTimeline(projectId));
    setResearch(StorageService.getResearch(projectId));
    setCanonFacts(StorageService.getCanonFacts(projectId));
    setPlotThreads(StorageService.getPlotThreads(projectId));
    setStyleProfile(StorageService.getStyleProfile(projectId));
    setFiles(pFiles);
    setContextSelection({
      includeProjectMeta: true,
      includeStoryGuide: true,
      selectedCharacterIds: chars.map((c) => c.id),
      chapterId: chs[0]?.id,
      includeChapterContent: true,
      includePreviousSummary: true,
      includeTimeline: false,
      includeWorld: false,
      includeResearch: false,
      includeCanonFacts: true,
      includeStyleProfile: true,
      selectedFileIds: pFiles.map((f) => f.id),
    });
  };

  useEffect(() => {
    StorageService.ensureInitialized().then(() => {
      const list = [...StorageService.getNovels()];
      const activeId = StorageService.getActiveNovelId() || list[0]?.id || '';
      setNovels(list);
      setActiveNovelId(activeId);
      if (activeId) {
        loadProjectSlices(activeId);
      }
      setIsReady(true);

      // Handle official OpenRouter PKCE callback strictly in RAM (dynamically imported to keep initial bundle lean)
      if (
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('smart_ai_oauth') === 'openrouter'
      ) {
        import('./services/ai/openRouterOAuth')
          .then(({ completeOpenRouterPKCECallback }) => completeOpenRouterPKCECallback())
          .then((res) => {
            if (!res.handled) return;
            setSmartConnectInit({
              providerId: 'openrouter',
              wizardMode: res.ok ? 'oauth-callback' : 'auto',
              oauthNotice: { ok: res.ok, text: res.message },
            });
            setShowAIConnectionsModal(true);
          })
          .catch(() => {});
      }
    });
  }, []);

  const activeProject = novels.find((n) => n.id === activeNovelId) || novels[0] || null;

  useEffect(() => {
    if (isReady && activeProject?.id) {
      loadProjectSlices(activeProject.id);
    }
  }, [activeProject?.id, isReady]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showExportModal) {
        setShowExportModal(false);
      } else if (showAIConnectionsModal) {
        setShowAIConnectionsModal(false);
      } else if (showNewProjectModal) {
        setShowNewProjectModal(false);
      } else if (mobileInspectorOpen) {
        setMobileInspectorOpen(false);
      } else if (mobileNavOpen) {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showExportModal,
    showAIConnectionsModal,
    showNewProjectModal,
    mobileInspectorOpen,
    mobileNavOpen,
  ]);

  const builtContext = useMemo(() => {
    if (!activeProject) {
      return { text: '', charCount: 0, approxTokens: 0, includedLabels: [] };
    }
    return buildProjectContext({
      project: activeProject,
      guide,
      characters,
      chapters,
      timeline,
      world,
      research,
      canonFacts,
      files,
      styleProfile,
      selection: contextSelection,
    });
  }, [
    activeProject,
    guide,
    characters,
    chapters,
    timeline,
    world,
    research,
    canonFacts,
    files,
    styleProfile,
    contextSelection,
  ]);

  const handleSelectProject = async (id: string) => {
    setActiveNovelId(id);
    await StorageService.setActiveNovelId(id);
    const target = novels.find((n) => n.id === id);
    if (target) {
      const next = novels.map((n) => (n.id === id ? { ...n, lastOpenedAt: Date.now() } : n));
      setNovels(next);
      await StorageService.saveNovels(next);
    }
  };

  const handleRefreshNovels = () => {
    const list = [...StorageService.getNovels()];
    setNovels(list);
    const nextId = StorageService.getActiveNovelId() || list[0]?.id || '';
    setActiveNovelId(nextId);
    if (nextId) loadProjectSlices(nextId);
  };

  const handleUpdateProject = async (updated: Novel) => {
    const next = novels.map((n) => (n.id === updated.id ? updated : n));
    setNovels(next);
    await StorageService.saveNovels(next);
  };

  const handleRenameProject = async (proj: Novel, newTitle: string) => {
    if (!newTitle.trim()) return;
    await handleUpdateProject({ ...proj, title: newTitle.trim(), updatedAt: Date.now() });
  };

  const handleTogglePin = async (proj: Novel) => {
    await handleUpdateProject({ ...proj, pinned: !proj.pinned, updatedAt: Date.now() });
  };

  const handleToggleArchive = async (proj: Novel) => {
    await handleUpdateProject({ ...proj, archived: !proj.archived, updatedAt: Date.now() });
  };

  const handleDuplicateProject = async (id: string) => {
    const copy = await StorageService.duplicateProject(id);
    if (copy) {
      handleRefreshNovels();
      await handleSelectProject(copy.id);
    }
  };

  const handleDeleteProject = async (id: string) => {
    await StorageService.deleteProject(id);
    handleRefreshNovels();
  };

  const handleQuickBlankProject = async () => {
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank') || STARTER_PACKS[0];
    const id = `novel-${Date.now()}`;
    const bundle = createRecordsFromStarterPack(
      { ...blankPack, projectType: quickStartType },
      id,
      quickStartTitle.trim() || `Untitled Project ${novels.length + 1}`,
      quickStartType === 'non-fiction'
        ? 'Non-Fiction'
        : quickStartType === 'screenplay'
        ? 'Screenplay'
        : quickStartType === 'manga'
        ? 'Manga / Comic'
        : quickStartType === 'worldbuilding'
        ? 'Worldbuilding'
        : 'General Fiction',
      'English'
    );
    await StorageService.createProjectBundle(bundle);
    setQuickStartTitle('');
    handleRefreshNovels();
    await handleSelectProject(id);
    setActiveView('manuscript');
  };

  if (!isReady) {
    return (
      <div className="min-h-screen supports-[height:100dvh]:min-h-[100dvh] bg-[#FAF9F6] dark:bg-[#111113] text-zinc-900 dark:text-zinc-100 flex items-center justify-center">
        <div className="flex items-center gap-3 text-sm font-medium">
          <div className="w-5 h-5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          Loading Novel Agent...
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen supports-[height:100dvh]:h-[100dvh] flex flex-col bg-[#FAF9F6] dark:bg-[#111113] text-zinc-900 dark:text-zinc-100 overflow-hidden relative">
      <OfflineBanner />
      <AllSeasonAtmosphereOverlay />

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Desktop Left Sidebar */}
        <div className="hidden md:block w-72 shrink-0 h-full">
          <LeftSidebar
            projects={novels}
            activeProjectId={activeProject?.id || ''}
            activeView={activeView}
            theme={theme}
            onSelectProject={handleSelectProject}
            onSelectView={setActiveView}
            onNewProject={() => setShowNewProjectModal(true)}
            onRenameProject={handleRenameProject}
            onTogglePin={handleTogglePin}
            onDuplicateProject={handleDuplicateProject}
            onToggleArchive={handleToggleArchive}
            onDeleteProject={handleDeleteProject}
            onOpenAIConnections={() => setShowAIConnectionsModal(true)}
            onOpenExport={() => setShowExportModal(true)}
            onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
          />
        </div>

        {/* Mobile Left Sidebar Drawer */}
        {mobileNavOpen && (
          <div
            ref={mobileNavDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Workspace Navigation"
            className="fixed inset-0 z-50 md:hidden flex"
          >
            <div className="w-72 max-w-[85vw] h-full shadow-2xl">
              <LeftSidebar
                projects={novels}
                activeProjectId={activeProject?.id || ''}
                activeView={activeView}
                theme={theme}
                onSelectProject={handleSelectProject}
                onSelectView={setActiveView}
                onNewProject={() => {
                  setMobileNavOpen(false);
                  setShowNewProjectModal(true);
                }}
                onRenameProject={handleRenameProject}
                onTogglePin={handleTogglePin}
                onDuplicateProject={handleDuplicateProject}
                onToggleArchive={handleToggleArchive}
                onDeleteProject={handleDeleteProject}
                onOpenAIConnections={() => {
                  setMobileNavOpen(false);
                  setShowAIConnectionsModal(true);
                }}
                onOpenExport={() => {
                  setMobileNavOpen(false);
                  setShowExportModal(true);
                }}
                onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
                onCloseMobile={() => setMobileNavOpen(false)}
              />
            </div>
            <div className="flex-1 bg-black/50" onClick={() => setMobileNavOpen(false)} />
          </div>
        )}

        {/* Center Workspace Column */}
        <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
          {/* Single Compact Top Header */}
          <header className="h-14 px-3 sm:px-5 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <button
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation menu"
                aria-expanded={mobileNavOpen}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 md:hidden"
              >
                <Menu className="w-5 h-5" />
              </button>
              <div className="min-w-0">
                <div className="font-display font-semibold text-sm sm:text-base truncate">
                  {activeProject ? activeProject.title : 'Novel Agent'}
                </div>
                {activeProject && (
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                    {activeProject.genre} · {activeProject.language}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
                aria-label="Toggle Light/Dark Theme"
                className="min-h-[44px] min-w-[44px] sm:min-h-[40px] sm:min-w-[40px] flex items-center justify-center rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>

              <button
                onClick={() => setShowAIConnectionsModal(true)}
                className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 hidden sm:flex items-center gap-1.5"
              >
                <Key className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                AI Keys
              </button>

              {activeProject && (
                <>
                  <button
                    onClick={() => setMobileInspectorOpen(true)}
                    aria-label="Open Project Inspector"
                    aria-expanded={mobileInspectorOpen}
                    className="min-h-[44px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1 lg:hidden"
                  >
                    <PanelRightOpen className="w-4 h-4" />
                    <span>Context</span>
                  </button>
                  <button
                    onClick={() => setDesktopInspectorOpen(!desktopInspectorOpen)}
                    aria-label="Toggle Inspector Panel"
                    aria-expanded={desktopInspectorOpen}
                    className="hidden lg:flex min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    {desktopInspectorOpen ? (
                      <PanelRightClose className="w-4 h-4" />
                    ) : (
                      <PanelRightOpen className="w-4 h-4" />
                    )}
                    <span>Inspector</span>
                  </button>
                </>
              )}
            </div>
          </header>

          {/* Main Active View */}
          <main className="flex-1 overflow-y-auto">
            <Suspense
              fallback={
                <div className="p-10 text-center text-xs text-zinc-500">
                  Loading studio view...
                </div>
              }
            >
              {activeView === 'dashboard' ? (
                <DashboardTab
                  projects={novels}
                  activeProjectId={activeProject?.id || ''}
                  onOpenProject={async (id, targetView) => {
                    await handleSelectProject(id);
                    if (targetView) setActiveView(targetView);
                  }}
                  onNewProject={() => setShowNewProjectModal(true)}
                  onTogglePin={handleTogglePin}
                  onDuplicateProject={handleDuplicateProject}
                  onToggleArchive={handleToggleArchive}
                  onDeleteProject={handleDeleteProject}
                  onUpdateProject={handleUpdateProject}
                />
              ) : activeView === 'usage' ? (
                <UsageDashboardTab
                  project={activeProject}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                />
              ) : !activeProject ? (
                <div className="max-w-xl mx-auto px-5 py-12 sm:py-16 space-y-6">
                  <div className="text-center space-y-3">
                    <div className="w-12 h-12 rounded-2xl bg-indigo-700 text-white flex items-center justify-center mx-auto">
                      <BookOpen className="w-6 h-6" />
                    </div>
                    <h1 className="font-display text-2xl sm:text-3xl font-semibold">
                      Start Writing in Seconds
                    </h1>
                    <p className="text-sm sm:text-base text-zinc-600 dark:text-zinc-400 leading-relaxed">
                      No account, login, or AI key required. Create a blank project below and add chapters, characters, or an optional Story Guide whenever you want.
                    </p>
                  </div>

                  <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4 shadow-sm">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                          Project Title (Optional)
                        </label>
                        <input
                          type="text"
                          value={quickStartTitle}
                          onChange={(e) => setQuickStartTitle(e.target.value)}
                          placeholder="Untitled Project..."
                          className="w-full min-h-[46px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3.5 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                          Project Type
                        </label>
                        <select
                          aria-label="Choose project type"
                          value={quickStartType}
                          onChange={(e) => setQuickStartType(e.target.value as ProjectType)}
                          className="w-full min-h-[46px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                        >
                          <option value="novel">Novel</option>
                          <option value="short-story">Short Story</option>
                          <option value="screenplay">Screenplay / Script</option>
                          <option value="manga">Manga / Graphic Fiction</option>
                          <option value="non-fiction">Non-Fiction / Memoir</option>
                          <option value="worldbuilding">Worldbuilding Compendium</option>
                          <option value="custom">Custom Project</option>
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2.5 pt-1">
                      <button
                        onClick={handleQuickBlankProject}
                        className="flex-1 min-w-[200px] min-h-[48px] px-5 py-3 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-semibold flex items-center justify-center gap-2"
                      >
                        <Plus className="w-4 h-4" /> Start Blank Project
                      </button>
                      <button
                        onClick={() => setShowNewProjectModal(true)}
                        className="min-h-[48px] px-4 py-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-sm font-medium"
                      >
                        Example Templates
                      </button>
                      <button
                        onClick={() => setShowAIConnectionsModal(true)}
                        className="min-h-[48px] px-4 py-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-sm font-medium"
                      >
                        Connect AI Later / Now
                      </button>
                    </div>
                  </div>
                </div>
              ) : activeView === 'chat' ? (
                <AIChatWorkspace
                  key={activeProject.id}
                  project={activeProject}
                  chapters={chapters}
                  activeChapterId={contextSelection.chapterId}
                  builtContext={builtContext}
                  onChaptersUpdated={setChapters}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                  onOpenInspector={() => setMobileInspectorOpen(true)}
                />
              ) : activeView === 'manuscript' ? (
                <ChaptersTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  project={activeProject}
                  builtContext={builtContext}
                  selectedChapterId={contextSelection.chapterId}
                  onSelectChapterId={(id) => setContextSelection((prev) => ({ ...prev, chapterId: id }))}
                  onChaptersUpdated={setChapters}
                  onUpdateProject={handleUpdateProject}
                  onOpenAIWriterWithChapter={(ch) => {
                    setContextSelection((prev) => ({ ...prev, chapterId: ch.id, includeChapterContent: true }));
                    setActiveView('chat');
                  }}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                />
              ) : activeView === 'guide' ? (
                <StoryBibleTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  onGuideUpdated={setGuide}
                />
              ) : activeView === 'characters' ? (
                <CharactersTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  guide={guide}
                  onCharactersUpdated={(nextChars) => {
                    setCharacters(nextChars);
                    setContextSelection((prev) => ({
                      ...prev,
                      selectedCharacterIds: nextChars.map((c) => c.id),
                    }));
                  }}
                  onGuideUpdated={setGuide}
                />
              ) : activeView === 'world' ? (
                <WorldTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  onWorldUpdated={setWorld}
                />
              ) : activeView === 'timeline' ? (
                <TimelineTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  onTimelineUpdated={setTimeline}
                />
              ) : activeView === 'research' ? (
                <ResearchTab
                  key={activeProject.id}
                  novelId={activeProject.id}
                  onResearchUpdated={setResearch}
                />
              ) : activeView === 'intelligence' ? (
                <StoryIntelligenceTab
                  key={activeProject.id}
                  project={activeProject}
                  chapters={chapters}
                  characters={characters}
                  guide={guide}
                  timeline={timeline}
                  world={world}
                  canonFacts={canonFacts}
                  plotThreads={plotThreads}
                  styleProfile={styleProfile}
                  onChaptersUpdated={setChapters}
                  onCharactersUpdated={(nextChars) => {
                    setCharacters(nextChars);
                    setContextSelection((prev) => ({
                      ...prev,
                      selectedCharacterIds: nextChars.map((c) => c.id),
                    }));
                  }}
                  onGuideUpdated={setGuide}
                  onCanonUpdated={setCanonFacts}
                  onPlotThreadsUpdated={setPlotThreads}
                  onStyleProfileUpdated={setStyleProfile}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                />
              ) : activeView === 'writers-room' ? (
                <WritersRoomTab
                  key={activeProject.id}
                  project={activeProject}
                  chapters={chapters}
                  builtContext={builtContext}
                  onChaptersUpdated={setChapters}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                />
              ) : activeView === 'compare' ? (
                <ModelComparisonTab
                  key={activeProject.id}
                  project={activeProject}
                  chapters={chapters}
                  builtContext={builtContext}
                  onChaptersUpdated={setChapters}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                />
              ) : activeView === 'search' ? (
                <ProjectSearchTab
                  key={activeProject.id}
                  project={activeProject}
                  guide={guide}
                  characters={characters}
                  chapters={chapters}
                  world={world}
                  timeline={timeline}
                  research={research}
                  canonFacts={canonFacts}
                  plotThreads={plotThreads}
                  onJumpToView={(view, chapterId) => {
                    if (chapterId) {
                      setContextSelection((prev) => ({ ...prev, chapterId }));
                    }
                    setActiveView(view);
                  }}
                />
              ) : (
                <SettingsTab
                  key={activeProject?.id || 'none'}
                  activeProject={activeProject}
                  theme={theme}
                  onToggleTheme={applyTheme}
                  onUpdateProject={handleUpdateProject}
                  onExportModal={() => setShowExportModal(true)}
                  onOpenAIConnections={() => setShowAIConnectionsModal(true)}
                  onRefreshNovels={handleRefreshNovels}
                />
              )}
            </Suspense>
          </main>
        </div>

        {/* Desktop Right Inspector */}
        {activeProject && desktopInspectorOpen && (
          <div
            className={`hidden lg:block shrink-0 h-full transition-all ${
              desktopInspectorWide ? 'w-[28rem] xl:w-[32rem]' : 'w-80 xl:w-96'
            }`}
          >
            <Suspense fallback={null}>
              <RightInspectorPanel
                project={activeProject}
                guide={guide}
                characters={characters}
                chapters={chapters}
                world={world}
                timeline={timeline}
                research={research}
                canonFacts={canonFacts}
                styleProfile={styleProfile}
                files={files}
                selection={contextSelection}
                onChangeSelection={setContextSelection}
                builtContext={builtContext}
                onFilesUpdated={setFiles}
                onCanonUpdated={setCanonFacts}
                onJumpToView={(v) => setActiveView(v)}
                isWide={desktopInspectorWide}
                onToggleWidth={() => setDesktopInspectorWide((v) => !v)}
              />
            </Suspense>
          </div>
        )}

        {/* Mobile Right Inspector Drawer */}
        {activeProject && mobileInspectorOpen && (
          <div
            ref={mobileInspectorDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Project Inspector"
            className="fixed inset-0 z-50 lg:hidden flex justify-end"
          >
            <div className="flex-1 bg-black/50" onClick={() => setMobileInspectorOpen(false)} />
            <div className="w-80 max-w-[90vw] h-full shadow-2xl">
              <Suspense fallback={null}>
                <RightInspectorPanel
                  project={activeProject}
                  guide={guide}
                  characters={characters}
                  chapters={chapters}
                  world={world}
                  timeline={timeline}
                  research={research}
                  canonFacts={canonFacts}
                  styleProfile={styleProfile}
                  files={files}
                  selection={contextSelection}
                  onChangeSelection={setContextSelection}
                  builtContext={builtContext}
                  onFilesUpdated={setFiles}
                  onCanonUpdated={setCanonFacts}
                  onJumpToView={(v) => {
                    setActiveView(v);
                    setMobileInspectorOpen(false);
                  }}
                  onCloseMobile={() => setMobileInspectorOpen(false)}
                />
              </Suspense>
            </div>
          </div>
        )}
      </div>

      {/* Modals (lazy-loaded on open) */}
      <Suspense fallback={null}>
        {showNewProjectModal && (
          <NewProjectModal
            isFirstLaunch={novels.length === 0}
            onCreated={async (newId) => {
              setShowNewProjectModal(false);
              handleRefreshNovels();
              await handleSelectProject(newId);
              setActiveView('manuscript');
            }}
            onClose={() => setShowNewProjectModal(false)}
          />
        )}

        {showAIConnectionsModal && (
          <AIConnectionsModal
            activeProject={activeProject}
            onUpdateProject={handleUpdateProject}
            initialProviderId={smartConnectInit.providerId}
            initialWizardMode={smartConnectInit.wizardMode}
            oauthNotice={smartConnectInit.oauthNotice}
            onClearOAuthNotice={() =>
              setSmartConnectInit((prev) => ({ ...prev, oauthNotice: null }))
            }
            onClose={() => {
              setShowAIConnectionsModal(false);
              setSmartConnectInit({});
            }}
          />
        )}

        {showExportModal && activeProject && (
          <ExportModal
            novel={activeProject}
            onClose={() => setShowExportModal(false)}
          />
        )}
      </Suspense>
    </div>
  );
}
