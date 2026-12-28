import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Novel } from './types';
import { StandaloneAssistantShell } from './components/assistant/StandaloneAssistantShell';
import './services/mcp/localBridge';

const NovelStudioShell = lazy(() =>
  import('./components/studio/NovelStudioShell').then((m) => ({ default: m.NovelStudioShell }))
);
const AIConnectionsModal = lazy(() =>
  import('./components/AIConnectionsModal').then((m) => ({ default: m.AIConnectionsModal }))
);

export type WorkspaceMode = 'assistant' | 'studio';

const WORKSPACE_MODE_KEY = 'novel_agent_workspace_mode';

function getInitialTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
    return 'dark';
  }
  return 'light';
}

function getInitialWorkspaceMode(): WorkspaceMode {
  if (typeof window === 'undefined') return 'assistant';
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('workspace') === 'studio') return 'studio';
    const stored = localStorage.getItem(WORKSPACE_MODE_KEY);
    if (stored === 'studio') return 'studio';
  } catch {
    // Ignore storage read failures cleanly
  }
  return 'assistant';
}

export default function App() {
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(getInitialWorkspaceMode);
  const [theme, setTheme] = useState<'light' | 'dark'>(getInitialTheme);
  const [showAIConnectionsModal, setShowAIConnectionsModal] = useState(false);
  const [modalProjectBinding, setModalProjectBinding] = useState<{
    activeProject: Novel | null;
    onUpdateProject: (updated: Novel) => Promise<void> | void;
  }>({
    activeProject: null,
    onUpdateProject: () => {},
  });
  const [smartConnectInit, setSmartConnectInit] = useState<{
    providerId?: 'openrouter';
    wizardMode?: 'oauth-callback' | 'auto' | null;
    oauthNotice?: { ok: boolean; text: string } | null;
  }>({});

  const applyTheme = useCallback((next: 'light' | 'dark') => {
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
      // Ignore storage write errors cleanly
    }
  }, []);

  const switchWorkspaceMode = useCallback((next: WorkspaceMode) => {
    setWorkspaceMode(next);
    try {
      localStorage.setItem(WORKSPACE_MODE_KEY, next);
    } catch {
      // Ignore storage write errors cleanly
    }
  }, []);

  useEffect(() => {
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
  }, []);

  useEffect(() => {
    if (!showAIConnectionsModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowAIConnectionsModal(false);
        setSmartConnectInit({});
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showAIConnectionsModal]);

  const openAssistantAIConnections = useCallback(() => {
    setModalProjectBinding({
      activeProject: null,
      onUpdateProject: () => {},
    });
    setShowAIConnectionsModal(true);
  }, []);

  const openStudioAIConnections = useCallback(
    (project: Novel | null, onUpdate: (updated: Novel) => Promise<void>) => {
      setModalProjectBinding({
        activeProject: project,
        onUpdateProject: onUpdate,
      });
      setShowAIConnectionsModal(true);
    },
    []
  );

  return (
    <>
      {workspaceMode === 'studio' ? (
        <Suspense
          fallback={
            <div className="min-h-screen supports-[height:100dvh]:min-h-[100dvh] bg-[#FAF9F6] dark:bg-[#111113] text-zinc-900 dark:text-zinc-100 flex items-center justify-center">
              <div className="flex items-center gap-3 text-sm font-medium">
                <div className="w-5 h-5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
                Loading Novel Studio...
              </div>
            </div>
          }
        >
          <NovelStudioShell
            theme={theme}
            onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
            onOpenAIConnections={openStudioAIConnections}
            onReturnToAssistant={() => switchWorkspaceMode('assistant')}
          />
        </Suspense>
      ) : (
        <StandaloneAssistantShell
          theme={theme}
          onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
          onOpenAIConnections={openAssistantAIConnections}
          onOpenLegacyStudio={() => switchWorkspaceMode('studio')}
        />
      )}

      {showAIConnectionsModal && (
        <Suspense fallback={null}>
          <AIConnectionsModal
            activeProject={modalProjectBinding.activeProject}
            onUpdateProject={modalProjectBinding.onUpdateProject}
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
        </Suspense>
      )}
    </>
  );
}
