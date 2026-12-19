import React, { useState, useEffect } from 'react';
import { Novel, AIProviderId } from '../../types';
import { StorageService } from '../../db/storage';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { useOnlineStatus } from '../../hooks/usePWA';
import { LocalBridgeService, ConnectorSession, MCPConfig, PendingWriteApproval } from '../../services/mcp/localBridge';
import { MCPClientService, ExternalMCPConnection } from '../../services/mcp/mcpClient';
import { A2AAdapter } from '../../services/mcp/a2aAdapter';
import {
  initGoogleDriveAuthListener,
  signInWithGoogleDriveBYOS,
  disconnectGoogleDriveBYOS,
  getGoogleDriveAccessToken,
  getGoogleDriveUser,
} from '../../services/storage/googleDriveAuth';
import { GoogleDriveAdapter, DriveFileSummary } from '../../services/storage/storageAdapter';
import {
  APP_BETA_VERSION,
  BetaDiagnosticReport,
  collectBetaDiagnosticReport,
  serializeSanitizedDiagnosticReport,
} from '../../utils/betaDiagnostics';
import {
  Settings,
  Key,
  ShieldAlert,
  Download,
  Upload,
  HardDrive,
  Sun,
  Moon,
  Trash2,
  Check,
  Activity,
  RefreshCw,
} from 'lucide-react';

interface SettingsTabProps {
  activeProject: Novel | null;
  theme: 'light' | 'dark';
  onToggleTheme: (next: 'light' | 'dark') => void;
  onUpdateProject: (updated: Novel) => void;
  onExportModal: () => void;
  onOpenAIConnections: () => void;
  onRefreshNovels: () => void;
}

interface ImportPreview {
  rawJson: string;
  mode: 'full-backup' | 'single-project';
  projectCount: number;
  chapterCount: number;
  projectTitle?: string;
  exportedAt?: string;
}

export const SettingsTab: React.FC<SettingsTabProps> = ({
  activeProject,
  theme,
  onToggleTheme,
  onUpdateProject,
  onExportModal,
  onOpenAIConnections,
  onRefreshNovels,
}) => {
  const [importText, setImportText] = useState('');
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importStatus, setImportStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const [projTitle, setProjTitle] = useState(activeProject?.title || '');
  const [projGoal, setProjGoal] = useState(String(activeProject?.targetWordCount || 60000));
  const [chapterGoal, setChapterGoal] = useState(
    String(activeProject?.writingPreferences?.targetChapterWords || 2000)
  );
  const [projTone, setProjTone] = useState(activeProject?.tone || '');
  const [projSaved, setProjSaved] = useState(false);

  const isOnline = useOnlineStatus();
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [diagReport, setDiagReport] = useState<BetaDiagnosticReport | null>(null);
  const [diagExportStatus, setDiagExportStatus] = useState<string | null>(null);
  const [persistenceStatus, setPersistenceStatus] = useState<'granted' | 'best-effort' | 'unsupported'>('unsupported');
  const [persistenceNotice, setPersistenceNotice] = useState<string | null>(null);

  const connectedProviders = StorageService.getConnectedProviders();
  const storageError = StorageService.getLastStorageError();
  const lastBackupTs = StorageService.getLastBackupDate();

  const [mcpConfig, setMcpConfig] = useState<MCPConfig>(() => LocalBridgeService.getConfig());
  const [mcpSessions, setMcpSessions] = useState<ConnectorSession[]>(() => LocalBridgeService.getSessions());
  const [pendingApprovals, setPendingApprovals] = useState<PendingWriteApproval[]>(() =>
    LocalBridgeService.getPendingApprovals()
  );
  const [approvalStatusMsg, setApprovalStatusMsg] = useState<string | null>(null);
  const [newClientName, setNewClientName] = useState('ChatGPT MCP Client');
  const [newSessionScope, setNewSessionScope] = useState<'read-only' | 'read-write'>('read-only');
  const [selectedAuthorizedProject, setSelectedAuthorizedProject] = useState<string>('*');
  const [newTokenCreated, setNewTokenCreated] = useState<string | null>(null);

  const [externalConnectors, setExternalConnectors] = useState<ExternalMCPConnection[]>(() => MCPClientService.getConnectors());
  const [extServerUrl, setExtServerUrl] = useState('');
  const [extServerName, setExtServerName] = useState('');
  const [extServerApiKey, setExtServerApiKey] = useState('');
  const [extConnecting, setExtConnecting] = useState(false);
  const [extConnectError, setExtConnectError] = useState('');
  const [extRunnerConnId, setExtRunnerConnId] = useState<string | null>(null);
  const [extRunnerTool, setExtRunnerTool] = useState('');
  const [extRunnerArgs, setExtRunnerArgs] = useState('{}');
  const [extRunnerRunning, setExtRunnerRunning] = useState(false);
  const [extRunnerConfirmWrite, setExtRunnerConfirmWrite] = useState(false);
  const [extRunnerOutput, setExtRunnerOutput] = useState<{ ok: boolean; text: string } | null>(null);
  const [extResourceOutput, setExtResourceOutput] = useState<{ uri: string; text: string } | null>(null);
  const [motionStatus, setMotionStatus] = useState<string | null>(null);

  const [driveUserEmail, setDriveUserEmail] = useState<string | null>(() => getGoogleDriveUser()?.email || null);
  const [driveHasToken, setDriveHasToken] = useState<boolean>(() => Boolean(getGoogleDriveAccessToken()));
  const [driveConnecting, setDriveConnecting] = useState(false);
  const [driveBusy, setDriveBusy] = useState(false);
  const [driveFiles, setDriveFiles] = useState<DriveFileSummary[]>([]);
  const [driveStatus, setDriveStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [driveConfirmAction, setDriveConfirmAction] = useState<
    | { type: 'push-active'; projectId: string; title: string; forceOverwrite?: boolean }
    | { type: 'pull-remote'; projectId: string; title: string }
    | { type: 'delete-remote'; projectId: string; title: string }
    | null
  >(null);

  useEffect(() => {
    void StorageService.getStoragePersistenceStatus().then(setPersistenceStatus);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = initGoogleDriveAuthListener((user, token) => {
        setDriveUserEmail(user?.email || user?.displayName || null);
        setDriveHasToken(Boolean(token));
        if (!token) {
          setDriveFiles([]);
        }
      });
    } catch {
      // Optional in offline/test environments without Firebase DOM setup
    }
    return () => unsubscribe?.();
  }, []);

  const refreshDriveFiles = async () => {
    setDriveBusy(true);
    setDriveStatus(null);
    try {
      const adapter = new GoogleDriveAdapter();
      const files = await adapter.listDriveProjectFiles();
      setDriveFiles(files);
      setDriveStatus({
        ok: true,
        text: files.length === 0 ? 'Connected to Google Drive. No Novel Agent BYOS project files found yet.' : `Found ${files.length} BYOS project backup(s) in Google Drive.`,
      });
    } catch (err: any) {
      setDriveHasToken(Boolean(getGoogleDriveAccessToken()));
      setDriveStatus({ ok: false, text: err?.message || 'Could not list Google Drive files.' });
    } finally {
      setDriveBusy(false);
    }
  };

  const handleDriveSignIn = async () => {
    setDriveConnecting(true);
    setDriveStatus(null);
    try {
      const { user } = await signInWithGoogleDriveBYOS();
      setDriveUserEmail(user.email || user.displayName || 'Google User');
      setDriveHasToken(true);
      await refreshDriveFiles();
    } catch (err: any) {
      setDriveStatus({ ok: false, text: err?.message || 'Google Drive sign-in was cancelled or blocked.' });
    } finally {
      setDriveConnecting(false);
    }
  };

  const handleExecuteConfirmedDriveAction = async () => {
    if (!driveConfirmAction) return;
    const action = driveConfirmAction;
    setDriveConfirmAction(null);
    setDriveBusy(true);
    setDriveStatus(null);
    const adapter = new GoogleDriveAdapter();

    try {
      if (action.type === 'push-active') {
        const novel = StorageService.getNovels().find((n) => n.id === action.projectId);
        if (!novel) throw new Error('Active project not found in local IndexedDB.');
        const matchingRemote = driveFiles.find((f) => f.projectId === novel.id);
        await adapter.writeProjectBundle(
          {
            schemaVersion: 3,
            format: 'novel-agent-byos-v1',
            updatedAt: Date.now(),
            novel,
            storyBible: StorageService.getStoryBible(novel.id),
            chapters: StorageService.getChapters(novel.id),
            characters: StorageService.getCharacters(novel.id),
            world: StorageService.getWorld(novel.id),
            timeline: StorageService.getTimeline(novel.id),
            research: StorageService.getResearch(novel.id),
            canonFacts: StorageService.getCanonFacts(novel.id),
            plotThreads: StorageService.getPlotThreads(novel.id),
            styleProfile: StorageService.getStyleProfile(novel.id),
            conversations: StorageService.getConversations(novel.id),
            projectFiles: StorageService.getProjectFiles(novel.id),
          },
          {
            expectedRemoteUpdatedAt: matchingRemote?.updatedAt,
            forceOverwrite: action.forceOverwrite,
          }
        );
        await refreshDriveFiles();
        setDriveStatus({ ok: true, text: `Synced full project bundle for "${novel.title}" to Google Drive (BYOS).` });
      } else if (action.type === 'pull-remote') {
        const bundle = await adapter.readProjectBundle(action.projectId);
        if (!bundle) throw new Error('Project file could not be read from Google Drive.');
        const existingLocal = StorageService.getNovels().some((n) => n.id === bundle.novel.id);
        if (existingLocal) {
          const all = StorageService.getNovels().map((n) => (n.id === bundle.novel.id ? bundle.novel : n));
          await StorageService.saveNovels(all);
          await StorageService.saveStoryBible(bundle.storyBible);
          await StorageService.saveChapters(bundle.novel.id, bundle.chapters || []);
          if (Array.isArray(bundle.characters)) await StorageService.saveCharacters(bundle.novel.id, bundle.characters);
          if (Array.isArray(bundle.world)) await StorageService.saveWorld(bundle.novel.id, bundle.world);
          if (Array.isArray(bundle.timeline)) await StorageService.saveTimeline(bundle.novel.id, bundle.timeline);
          if (Array.isArray(bundle.research)) await StorageService.saveResearch(bundle.novel.id, bundle.research);
          if (Array.isArray(bundle.canonFacts)) await StorageService.saveCanonFacts(bundle.novel.id, bundle.canonFacts);
          if (Array.isArray(bundle.plotThreads)) await StorageService.savePlotThreads(bundle.novel.id, bundle.plotThreads);
          if (bundle.styleProfile) await StorageService.saveStyleProfile(bundle.styleProfile);
          if (Array.isArray(bundle.conversations)) await StorageService.saveConversations(bundle.novel.id, bundle.conversations);
          if (Array.isArray(bundle.projectFiles)) await StorageService.saveProjectFiles(bundle.novel.id, bundle.projectFiles);
        } else {
          await StorageService.createProjectBundle({
            novel: bundle.novel,
            bible: bundle.storyBible,
            characters: bundle.characters || [],
            world: bundle.world || [],
            research: bundle.research || [],
            timeline: bundle.timeline || [],
            chapters: bundle.chapters || [],
            canonFacts: bundle.canonFacts || [],
            plotThreads: bundle.plotThreads || [],
            styleProfile: bundle.styleProfile,
            conversations: bundle.conversations || [],
            projectFiles: bundle.projectFiles || [],
          });
        }
        onRefreshNovels();
        setDriveStatus({ ok: true, text: `Pulled "${bundle.novel.title}" (${bundle.chapters.length} chapters) into local IndexedDB.` });
      } else if (action.type === 'delete-remote') {
        await adapter.deleteProjectFile(action.projectId);
        await refreshDriveFiles();
        setDriveStatus({ ok: true, text: `Deleted Drive BYOS backup for "${action.title}".` });
      }
    } catch (err: any) {
      setDriveHasToken(Boolean(getGoogleDriveAccessToken()));
      setDriveStatus({ ok: false, text: err?.message || 'Google Drive operation failed.' });
    } finally {
      setDriveBusy(false);
    }
  };

  const handleRequestPersistence = async () => {
    const res = await StorageService.requestPersistentStorage();
    if (res === 'granted') {
      setPersistenceStatus('granted');
      setPersistenceNotice('Browser granted Persistent Storage (reduces eviction risk; still keep periodic JSON backups).');
    } else if (res === 'denied') {
      setPersistenceStatus('best-effort');
      setPersistenceNotice('Browser kept Best-Effort storage (common in Safari or non-installed tabs). Export JSON backups regularly.');
    } else {
      setPersistenceStatus('unsupported');
      setPersistenceNotice('This browser does not expose Persistent Storage API. Export JSON backups regularly.');
    }
  };

  const refreshDiagnostics = async () => {
    const report = await collectBetaDiagnosticReport();
    setDiagReport(report);
  };

  useEffect(() => {
    if (showDiagnostics) {
      void refreshDiagnostics();
    }
  }, [showDiagnostics, isOnline]);

  const handleExportSanitizedDiagnostics = async () => {
    try {
      const report = diagReport || (await collectBetaDiagnosticReport());
      setDiagReport(report);
      const activeKeys = (Object.keys(PROVIDER_CATALOG) as AIProviderId[])
        .map((id) => StorageService.getProviderApiKey(id))
        .filter(Boolean);
      const json = serializeSanitizedDiagnosticReport(report, activeKeys);
      if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        setDiagExportStatus('Browser file download is unsupported in this environment.');
        return;
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `novel-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDiagExportStatus('Sanitized diagnostic report downloaded locally. Zero API keys or prose included.');
    } catch {
      setDiagExportStatus('Could not export diagnostic report in this browser.');
    }
  };

  const handleSaveProjectPrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProject || !projTitle.trim()) return;
    const updated: Novel = {
      ...activeProject,
      title: projTitle.trim(),
      tone: projTone,
      targetWordCount: Number(projGoal) || activeProject.targetWordCount,
      writingPreferences: {
        ...activeProject.writingPreferences,
        targetChapterWords: Number(chapterGoal) || undefined,
      },
      updatedAt: Date.now(),
    };
    onUpdateProject(updated);
    setProjSaved(true);
    setTimeout(() => setProjSaved(false), 2000);
  };

  const inspectBackupJson = (raw: string) => {
    setImportStatus(null);
    setImportPreview(null);
    if (!raw.trim()) return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.exportType === 'single-project' && parsed.project?.id) {
        const chList = Array.isArray(parsed.chapters) ? parsed.chapters : [];
        setImportPreview({
          rawJson: raw,
          mode: 'single-project',
          projectCount: 1,
          chapterCount: chList.length,
          projectTitle: String(parsed.project.title || 'Untitled Project'),
          exportedAt: parsed.exportedAt,
        });
        return;
      }
      if (!parsed || !Array.isArray(parsed.novels)) {
        setImportStatus({ ok: false, text: 'Invalid backup format: expected a Full Studio Backup or Single Project Archive JSON.' });
        return;
      }
      const chObj = parsed.chapters && typeof parsed.chapters === 'object' ? parsed.chapters : {};
      const totalChapters = Object.values(chObj).reduce<number>(
        (acc, list) => acc + (Array.isArray(list) ? list.length : 0),
        0
      );
      setImportPreview({
        rawJson: raw,
        mode: 'full-backup',
        projectCount: parsed.novels.length,
        chapterCount: totalChapters,
        exportedAt: parsed.exportedAt,
      });
    } catch {
      setImportStatus({ ok: false, text: 'Invalid JSON syntax. Please check the pasted backup.' });
    }
  };

  const handleUploadBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      inspectBackupJson(text);
    } catch {
      setImportStatus({
        ok: false,
        text: 'Unable to read the selected file. Confirm it is a valid UTF-8 .json backup file.',
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleConfirmRestore = async () => {
    if (!importPreview) return;
    if (importPreview.mode === 'single-project') {
      const res = await StorageService.importSingleProject(importPreview.rawJson);
      if (res.ok) {
        setImportStatus({
          ok: true,
          text: `Imported project "${res.title}" (${importPreview.chapterCount} chapters) without affecting existing projects.`,
        });
        setImportPreview(null);
        setImportText('');
        onRefreshNovels();
      } else {
        const detail = StorageService.getLastStorageError();
        setImportStatus({
          ok: false,
          text: detail || 'Single-project import failed. Existing projects were not modified.',
        });
      }
      return;
    }

    const ok = await StorageService.importAllData(importPreview.rawJson);
    if (ok) {
      setImportStatus({
        ok: true,
        text: `Restored ${importPreview.projectCount} projects and ${importPreview.chapterCount} chapters into IndexedDB.`,
      });
      setImportPreview(null);
      setImportText('');
      onRefreshNovels();
    } else {
      const detail = StorageService.getLastStorageError();
      setImportStatus({
        ok: false,
        text: detail || 'Restore transaction failed. Existing data was not changed.',
      });
    }
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto p-4 sm:p-6">
      <div className="flex items-center gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
          <Settings className="w-5 h-5" />
        </div>
        <div>
          <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
            Workspace Settings & Local Backup
          </h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Appearance, project preferences, session-RAM BYOK security, and IndexedDB backups
          </p>
        </div>
      </div>

      {/* Appearance */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">Appearance Theme</h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Switch between Warm Paper Light mode and Studio Dark mode.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => onToggleTheme('light')}
            className={`min-h-[44px] px-4 rounded-xl border text-xs font-medium flex items-center gap-1.5 ${
              theme === 'light'
                ? 'bg-indigo-700 text-white border-indigo-700'
                : 'border-zinc-300 dark:border-zinc-700'
            }`}
          >
            <Sun className="w-4 h-4" /> Light
          </button>
          <button
            onClick={() => onToggleTheme('dark')}
            className={`min-h-[44px] px-4 rounded-xl border text-xs font-medium flex items-center gap-1.5 ${
              theme === 'dark'
                ? 'bg-indigo-700 text-white border-indigo-700'
                : 'border-zinc-300 dark:border-zinc-700'
            }`}
          >
            <Moon className="w-4 h-4" /> Dark
          </button>
        </div>
      </div>

      {/* All-Season Dynamic Atmosphere Settings */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <span>🌦️</span> All-Season Dynamic Atmosphere System
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Immersive background weather and seasonal particles across all application views (Spring blossom, Summer sun, Monsoon rain, Autumn leaves, Winter snow).
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {/* Season Mode */}
          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">Season Atmosphere</label>
            <select
              value={(() => {
                try {
                  return localStorage.getItem('ai_novel_studio_season_mode') || 'off';
                } catch {
                  return 'off';
                }
              })()}
              onChange={(e) => {
                const val = e.target.value;
                try {
                  localStorage.setItem('ai_novel_studio_season_mode', val);
                  window.dispatchEvent(new CustomEvent('season-settings-changed'));
                } catch {
                  // ignore
                }
              }}
              className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs capitalize"
            >
              <option value="off">Off (Disabled)</option>
              <option value="auto">Automatic Season (Calendar)</option>
              <option value="spring">🌸 Spring (Blossoms)</option>
              <option value="summer">☀️ Summer (Golden Sun)</option>
              <option value="monsoon">🌧️ Monsoon (Rain & Glass)</option>
              <option value="autumn">🍂 Autumn (Falling Leaves)</option>
              <option value="winter">❄️ Winter (Wonderland)</option>
            </select>
          </div>

          {/* Intensity */}
          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">Atmosphere Intensity</label>
            <select
              value={(() => {
                try {
                  return localStorage.getItem('ai_novel_studio_atmosphere_intensity') || 'normal';
                } catch {
                  return 'normal';
                }
              })()}
              onChange={(e) => {
                const val = e.target.value;
                try {
                  localStorage.setItem('ai_novel_studio_atmosphere_intensity', val);
                  window.dispatchEvent(new CustomEvent('season-settings-changed'));
                } catch {
                  // ignore
                }
              }}
              className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs capitalize"
            >
              <option value="light">Light Density</option>
              <option value="normal">Normal Density</option>
              <option value="heavy">Heavy Density</option>
            </select>
          </div>

          {/* Regional Profile for Auto */}
          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">Regional Profile (Auto)</label>
            <select
              value={(() => {
                try {
                  return localStorage.getItem('ai_novel_studio_hemisphere') || 'northern';
                } catch {
                  return 'northern';
                }
              })()}
              onChange={(e) => {
                const val = e.target.value;
                try {
                  localStorage.setItem('ai_novel_studio_hemisphere', val);
                  window.dispatchEvent(new CustomEvent('season-settings-changed'));
                } catch {
                  // ignore
                }
              }}
              className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs capitalize"
            >
              <option value="northern">Northern Hemisphere</option>
              <option value="southern">Southern Hemisphere</option>
              <option value="tropical">Tropical (Wet / Dry)</option>
            </select>
          </div>
        </div>

        {/* Shake Interaction & 7-Second Preview Controls */}
        <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 cursor-pointer text-xs font-medium text-zinc-800 dark:text-zinc-200">
              <input
                type="checkbox"
                checked={(() => {
                  try {
                    const s = localStorage.getItem('ai_novel_studio_shake_enabled');
                    return s === null ? true : s === 'true';
                  } catch {
                    return true;
                  }
                })()}
                onChange={(e) => {
                  const val = e.target.checked;
                  try {
                    localStorage.setItem('ai_novel_studio_shake_enabled', String(val));
                    window.dispatchEvent(new CustomEvent('season-settings-changed'));
                  } catch {}
                }}
                className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500"
              />
              <span>📱 Shake Gestures (Single = 7s Preview, Double = Quick Selector)</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                setMotionStatus(null);
                if (typeof (DeviceMotionEvent as any).requestPermission === 'function') {
                  try {
                    const response = await (DeviceMotionEvent as any).requestPermission();
                    if (response === 'granted') {
                      localStorage.setItem('ai_novel_studio_shake_enabled', 'true');
                      window.dispatchEvent(new CustomEvent('season-settings-changed'));
                      setMotionStatus('Motion permission granted. Shake gestures are active.');
                    } else {
                      setMotionStatus('Motion permission denied by device.');
                    }
                  } catch (err) {
                    setMotionStatus(`Motion permission error: ${String(err)}`);
                  }
                } else {
                  setMotionStatus('Device motion permission API is not required on this device or browser.');
                }
              }}
              className="min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Request iOS Motion Permission
            </button>

            <button
              type="button"
              onClick={() => {
                try {
                  const currentMode = localStorage.getItem('ai_novel_studio_season_mode') || 'winter';
                  const target = currentMode === 'off' ? 'winter' : currentMode === 'auto' ? 'spring' : currentMode;
                  window.dispatchEvent(new CustomEvent('trigger-season-preview', { detail: target }));
                } catch {}
              }}
              className="min-h-[38px] px-3.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold flex items-center gap-1"
            >
              <span>⏱️</span> Preview Season (7s)
            </button>
          </div>
          {motionStatus && (
            <p role="status" className="text-[11px] text-zinc-600 dark:text-zinc-300">
              {motionStatus}
            </p>
          )}
        </div>

        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
          Automatic mode uses your device's local calendar date and regional profile. Manual selection always overrides automatic selection. Settings persist locally with zero backend or network tracking.
        </div>
      </div>

      {/* Active Project Preferences */}
      {activeProject && (
        <form
          onSubmit={handleSaveProjectPrefs}
          className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4"
        >
          <h3 className="text-sm font-semibold">Active Project Preferences ({activeProject.title})</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Project Title</label>
              <input
                type="text"
                value={projTitle}
                onChange={(e) => setProjTitle(e.target.value)}
                className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Default Tone</label>
              <input
                type="text"
                value={projTone}
                onChange={(e) => setProjTone(e.target.value)}
                className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Target Project Words</label>
              <input
                type="number"
                value={projGoal}
                onChange={(e) => setProjGoal(e.target.value)}
                className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Target Words Per Chapter</label>
              <input
                type="number"
                value={chapterGoal}
                onChange={(e) => setChapterGoal(e.target.value)}
                className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm font-mono-tabular"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              className="min-h-[44px] px-5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
            >
              {projSaved && <Check className="w-4 h-4" />}
              {projSaved ? 'Updated' : 'Save Project Settings'}
            </button>
          </div>
        </form>
      )}

      {/* BYOK Session Status */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <Key className="w-4 h-4 text-indigo-600 dark:text-indigo-400" /> Session API Keys (RAM Only)
          </h3>
          <div className="flex gap-2">
            {connectedProviders.length > 0 && (
              <button
                onClick={() => {
                  StorageService.clearAllApiKeys();
                  onRefreshNovels();
                }}
                className="min-h-[38px] px-3 rounded-xl border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Clear Session Keys
              </button>
            )}
            <button
              onClick={onOpenAIConnections}
              className="min-h-[38px] px-3.5 rounded-xl bg-indigo-700 text-white text-xs font-medium"
            >
              Manage AI Connections
            </button>
          </div>
        </div>
        <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-200">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
          <span>
            API keys stay exclusively in session memory and are cleared automatically on refresh or restart. Active session keys:{' '}
            <strong>
              {connectedProviders.length > 0
                ? connectedProviders.map((id) => PROVIDER_CATALOG[id].shortName).join(', ')
                : 'None (Manual Mode active)'}
            </strong>
          </span>
        </div>
      </div>

      {/* IndexedDB Backup & Restore */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-indigo-600 dark:text-indigo-400" /> Local IndexedDB Backup & Restore
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Database: ai_novel_studio_db (v3){storageError ? ` · Warning: ${storageError}` : ' · Healthy'} · Durability:{' '}
              {persistenceStatus === 'granted'
                ? 'Persistent'
                : persistenceStatus === 'best-effort'
                ? 'Best-Effort'
                : 'Standard IndexedDB'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {persistenceStatus !== 'granted' && (
              <button
                type="button"
                onClick={() => void handleRequestPersistence()}
                className="min-h-[42px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Request Persistent Storage
              </button>
            )}
            <button
              onClick={onExportModal}
              className="min-h-[42px] px-4 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Download className="w-4 h-4" /> Export Backup / Manuscript
            </button>
          </div>
        </div>
        {persistenceNotice && (
          <p className="text-xs text-zinc-600 dark:text-zinc-300">{persistenceNotice}</p>
        )}

        <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold">Restore from JSON Backup (Preview Before Applying)</span>
            <label className="min-h-[36px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium cursor-pointer flex items-center gap-1.5">
              <Upload className="w-3.5 h-3.5" /> Choose .json File
              <input type="file" accept=".json,application/json" onChange={handleUploadBackupFile} className="hidden" />
            </label>
          </div>

          <textarea
            rows={3}
            value={importText}
            onChange={(e) => {
              setImportText(e.target.value);
              inspectBackupJson(e.target.value);
            }}
            placeholder="Or paste exported JSON backup here..."
            className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-xs font-mono-tabular"
          />

          {importPreview && (
            <div className="p-3.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  {importPreview.mode === 'single-project' ? (
                    <>
                      Ready to import single project <strong>{importPreview.projectTitle}</strong> ({importPreview.chapterCount} chapters) alongside your current projects
                    </>
                  ) : (
                    <>
                      Ready to restore full backup: <strong>{importPreview.projectCount} projects</strong> and{' '}
                      <strong>{importPreview.chapterCount} chapters</strong>
                    </>
                  )}
                  {importPreview.exportedAt ? ` (exported ${new Date(importPreview.exportedAt).toLocaleString()})` : ''}.
                </div>
                <button
                  onClick={handleConfirmRestore}
                  className="min-h-[38px] px-4 rounded-xl bg-indigo-700 text-white font-medium"
                >
                  {importPreview.mode === 'single-project' ? 'Import Project Safely' : 'Confirm & Replace Workspace'}
                </button>
              </div>
              {importPreview.mode === 'full-backup' && (
                <div className="text-[11px] text-amber-800 dark:text-amber-300">
                  Recovery warning: Restoring a full workspace backup replaces your current IndexedDB projects. Export your current backup first if you have unsaved local changes.
                </div>
              )}
            </div>
          )}

          {importStatus && (
            <p
              role="status"
              aria-live="polite"
              className={`text-xs font-medium ${importStatus.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
            >
              {importStatus.text}
            </p>
          )}
        </div>
      </div>

      {/* Optional Google Drive (BYOS) Cloud Sync */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <span>☁️</span> Optional Google Drive (BYOS) Sync
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Optional Bring Your Own Storage sync using your own Google Drive (<code className="font-mono-tabular">drive.file</code> scope only). Local IndexedDB remains primary and requires no sign-in.
            </p>
          </div>
          {!driveHasToken ? (
            <button
              type="button"
              disabled={driveConnecting}
              onClick={() => void handleDriveSignIn()}
              className="min-h-[42px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 hover:bg-zinc-50 dark:hover:bg-zinc-900 text-xs font-medium flex items-center gap-2.5 shadow-sm disabled:opacity-50"
            >
              <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
              </svg>
              <span>{driveConnecting ? 'Connecting...' : 'Sign in with Google'}</span>
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={driveBusy}
                onClick={() => void refreshDriveFiles()}
                className="min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                Refresh Drive Files
              </button>
              <button
                type="button"
                disabled={driveBusy}
                onClick={async () => {
                  await disconnectGoogleDriveBYOS();
                  setDriveUserEmail(null);
                  setDriveHasToken(false);
                  setDriveFiles([]);
                  setDriveConfirmAction(null);
                  setDriveStatus({ ok: true, text: 'Disconnected Google Drive and revoked session token.' });
                }}
                className="min-h-[38px] px-3 rounded-xl border border-red-300 dark:border-red-900 text-red-600 dark:text-red-300 text-xs font-medium"
              >
                Disconnect &amp; Revoke
              </button>
            </div>
          )}
        </div>

        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
          {driveHasToken
            ? `Connected as ${driveUserEmail || 'Google User'} · OAuth token held in session RAM only (cleared on reload or disconnect).`
            : 'Not signed in. Novel Agent operates 100% locally in IndexedDB without Google Drive.'}
        </div>

        {driveHasToken && (
          <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3 text-xs">
            {activeProject && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <div>
                  <div className="font-semibold">Active Project: {activeProject.title}</div>
                  <div className="text-[11px] text-zinc-500">Saves as <code className="font-mono-tabular">novel-agent-project-{activeProject.id}.json</code> in your Drive folder.</div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={driveBusy}
                    onClick={() =>
                      setDriveConfirmAction({
                        type: 'push-active',
                        projectId: activeProject.id,
                        title: activeProject.title,
                        forceOverwrite: false,
                      })
                    }
                    className="min-h-[36px] px-3.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-medium disabled:opacity-50"
                  >
                    Sync Active Project to Drive
                  </button>
                  <button
                    type="button"
                    disabled={driveBusy}
                    onClick={() =>
                      setDriveConfirmAction({
                        type: 'push-active',
                        projectId: activeProject.id,
                        title: activeProject.title,
                        forceOverwrite: true,
                      })
                    }
                    className="min-h-[36px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium disabled:opacity-50"
                  >
                    Force Overwrite Drive
                  </button>
                </div>
              </div>
            )}

            {driveConfirmAction && (
              <div
                role="alertdialog"
                aria-modal="false"
                className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 space-y-2"
              >
                <div className="font-semibold text-amber-950 dark:text-amber-200">
                  {driveConfirmAction.type === 'push-active' &&
                    `Confirm upload${driveConfirmAction.forceOverwrite ? '/overwrite' : ''} of "${driveConfirmAction.title}" to Google Drive?`}
                  {driveConfirmAction.type === 'pull-remote' &&
                    `Confirm downloading "${driveConfirmAction.title}" from Google Drive into local IndexedDB?`}
                  {driveConfirmAction.type === 'delete-remote' &&
                    `Confirm permanent deletion of "${driveConfirmAction.title}" backup from Google Drive?`}
                </div>
                <div className="text-[11px] text-amber-900 dark:text-amber-300">
                  {driveConfirmAction.type === 'push-active' &&
                    `This will upload all 12 project data slices to novel-agent-project-${driveConfirmAction.projectId}.json in your "Novel Agent (BYOS)" folder.`}
                  {driveConfirmAction.type === 'pull-remote' &&
                    `If "${driveConfirmAction.title}" exists locally, its local chapters, Story Guide, cast, timeline, world, and notes will be updated from the Drive copy.`}
                  {driveConfirmAction.type === 'delete-remote' &&
                    `This deletes the remote Drive backup for ${driveConfirmAction.projectId}. Your local IndexedDB copy is not deleted.`}
                </div>
                <div className="flex gap-2 justify-end">
                  <button
                    type="button"
                    onClick={() => setDriveConfirmAction(null)}
                    className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExecuteConfirmedDriveAction()}
                    className={`px-3 py-1.5 rounded-lg text-white text-xs font-medium ${
                      driveConfirmAction.type === 'delete-remote' ? 'bg-red-600 hover:bg-red-700' : 'bg-indigo-700 hover:bg-indigo-800'
                    }`}
                  >
                    Confirm
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="font-semibold text-zinc-700 dark:text-zinc-300">Drive BYOS Project Backups ({driveFiles.length})</div>
              {driveFiles.length === 0 ? (
                <div className="text-zinc-500 italic">No Drive BYOS backups listed yet. Click Refresh Drive Files or sync a project.</div>
              ) : (
                <div className="space-y-1.5">
                  {driveFiles.map((df) => (
                    <div key={df.fileId} className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-medium text-zinc-900 dark:text-zinc-100">{df.title}</div>
                        <div className="text-[10px] font-mono-tabular text-zinc-500">
                          {df.name}{df.modifiedTime ? ` · Updated ${new Date(df.modifiedTime).toLocaleString()}` : ''}
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          disabled={driveBusy}
                          onClick={() =>
                            setDriveConfirmAction({
                              type: 'pull-remote',
                              projectId: df.projectId,
                              title: df.title,
                            })
                          }
                          className="px-2.5 py-1 rounded-lg border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 text-[11px]"
                        >
                          Pull to Local
                        </button>
                        <button
                          type="button"
                          disabled={driveBusy}
                          onClick={() =>
                            setDriveConfirmAction({
                              type: 'delete-remote',
                              projectId: df.projectId,
                              title: df.title,
                            })
                          }
                          className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-600 dark:text-red-300 text-[11px]"
                        >
                          Delete Remote
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {driveStatus && (
          <p
            role="status"
            aria-live="polite"
            className={`text-xs font-medium ${driveStatus.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
          >
            {driveStatus.text}
          </p>
        )}
      </div>

      {/* Universal Connector (MCP) — Local Browser Bridge */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <span>🔌</span> Novel Agent Universal Connector (Local Bridge)
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Session-scoped local bridge over IndexedDB (requires this browser tab to remain open). For browser-closed remote access, deploy the Cloudflare Worker (<code className="font-mono-tabular">worker/mcpWorker.ts</code>) with optional BYOS storage.
            </p>
          </div>
          <label className="flex items-center gap-2 cursor-pointer text-xs font-medium">
            <input
              type="checkbox"
              checked={mcpConfig.enabled}
              onChange={(e) => {
                const next = { ...mcpConfig, enabled: e.target.checked };
                setMcpConfig(next);
                LocalBridgeService.saveConfig(next);
              }}
              className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500"
            />
            <span>Enable Connector</span>
          </label>
        </div>

        {mcpConfig.enabled && (
          <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-4 text-xs">
            <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-amber-950 dark:text-amber-200 text-[11px]">
              Security guarantee: Local session tokens are generated via <code className="font-mono-tabular">crypto.getRandomValues</code> and stored in session RAM only (never persisted in plaintext to <code className="font-mono-tabular">localStorage</code>). Reloading clears active tokens.
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">Client Name / Identifier</label>
                <input
                  type="text"
                  value={newClientName}
                  onChange={(e) => setNewClientName(e.target.value)}
                  placeholder="e.g. ChatGPT Desktop"
                  className="w-full min-h-[38px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Permission Scope</label>
                <select
                  value={newSessionScope}
                  onChange={(e) => setNewSessionScope(e.target.value as 'read-only' | 'read-write')}
                  className="w-full min-h-[38px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                >
                  <option value="read-only">Read-Only (Safest)</option>
                  <option value="read-write">Read &amp; Write (Requires explicit approval)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Authorized Project Scope</label>
                <select
                  value={selectedAuthorizedProject}
                  onChange={(e) => setSelectedAuthorizedProject(e.target.value)}
                  className="w-full min-h-[38px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                >
                  <option value="*">All Local Projects (*)</option>
                  {StorageService.getNovels().map((n) => (
                    <option key={n.id} value={n.id}>
                      Only: {n.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  const scopeProjects = selectedAuthorizedProject === '*' ? ['*'] : [selectedAuthorizedProject];
                  const sess = LocalBridgeService.createSession(newClientName, newSessionScope, scopeProjects);
                  setMcpSessions(LocalBridgeService.getSessions());
                  setNewTokenCreated(sess.token);
                }}
                className="min-h-[38px] px-4 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-medium"
              >
                Generate Session Token
              </button>
            </div>

            {newTokenCreated && (
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 space-y-1.5">
                <div className="font-semibold text-emerald-900 dark:text-emerald-200">New Session Token Generated (Copy Now — Not Persisted to Disk):</div>
                <input
                  type="text"
                  readOnly
                  value={newTokenCreated}
                  className="w-full bg-white dark:bg-zinc-900 border border-emerald-300 dark:border-emerald-700 rounded-lg p-2 font-mono-tabular text-xs select-all"
                />
              </div>
            )}

            {/* Pending Write Approvals Queue */}
            <div className="space-y-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
              <div className="flex items-center justify-between">
                <div className="font-semibold text-zinc-700 dark:text-zinc-300">
                  Pending Write Approvals ({pendingApprovals.length})
                </div>
                <button
                  type="button"
                  onClick={() => setPendingApprovals(LocalBridgeService.getPendingApprovals())}
                  className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Refresh Queue
                </button>
              </div>

              {approvalStatusMsg && (
                <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200 text-[11px]">
                  {approvalStatusMsg}
                </div>
              )}

              {pendingApprovals.length === 0 ? (
                <div className="text-zinc-500 italic">No pending write mutations awaiting approval.</div>
              ) : (
                <div className="space-y-2">
                  {pendingApprovals.map((appr) => (
                    <div key={appr.approvalId} className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-300 dark:border-amber-800 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold text-zinc-900 dark:text-zinc-100">{appr.request.toolName}</span>
                          <span className="text-[10px] text-zinc-500 ml-2">from {appr.clientName}</span>
                        </div>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await LocalBridgeService.approveWriteRequest(appr.approvalId);
                              setPendingApprovals(LocalBridgeService.getPendingApprovals());
                              setApprovalStatusMsg(
                                res.success
                                  ? `Approved and applied "${appr.request.toolName}" to local project storage.`
                                  : `Approval failed: ${res.error || 'Unknown error'}`
                              );
                              onRefreshNovels();
                            }}
                            className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-medium"
                          >
                            Approve &amp; Execute
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              LocalBridgeService.rejectWriteRequest(appr.approvalId);
                              setPendingApprovals(LocalBridgeService.getPendingApprovals());
                              setApprovalStatusMsg(`Rejected write request "${appr.request.toolName}". No changes were saved.`);
                            }}
                            className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-600 dark:text-red-300 text-[11px]"
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                      <div className="text-[11px] text-zinc-700 dark:text-zinc-300">{appr.previewDiff.description}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px] font-mono-tabular">
                        <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 truncate">
                          <strong>Before:</strong> {appr.previewDiff.before || '(empty)'}
                        </div>
                        <div className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 truncate">
                          <strong>After:</strong> {appr.previewDiff.after || '(empty)'}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2 pt-2">
              <div className="font-semibold text-zinc-700 dark:text-zinc-300">Active Authorized Sessions ({mcpSessions.length}):</div>
              {mcpSessions.length === 0 ? (
                <div className="text-zinc-500 italic">No active connector sessions.</div>
              ) : (
                <div className="space-y-1.5">
                  {mcpSessions.map((s) => (
                    <div key={s.sessionId} className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-medium text-zinc-900 dark:text-zinc-100">{s.clientName}</div>
                        <div className="text-[10px] text-zinc-500">
                          Scope: {s.scope} · Projects: {(s.authorizedProjects || ['*']).join(', ')} · Token in RAM: {s.token ? 'Active' : 'Reloaded/Cleared'} · Expires: {new Date(s.expiresAt).toLocaleTimeString()}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          LocalBridgeService.revokeSession(s.sessionId);
                          setMcpSessions(LocalBridgeService.getSessions());
                          setPendingApprovals(LocalBridgeService.getPendingApprovals());
                        }}
                        className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-600 dark:text-red-300 text-[11px]"
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="pt-2 text-[11px] text-zinc-500 dark:text-zinc-400 space-y-1">
              <div><strong>Local Bridge API:</strong> <code className="font-mono-tabular bg-zinc-100 dark:bg-zinc-800 px-1 py-0.5 rounded">window.novelAgentConnector</code> (browser open only)</div>
              <div><strong>Remote MCP Worker:</strong> Deploy <code className="font-mono-tabular bg-zinc-100 dark:bg-zinc-800 px-1 py-0.5 rounded">worker/mcpWorker.ts</code> via <code className="font-mono-tabular">wrangler.jsonc</code> with Cloudflare KV (<code className="font-mono-tabular">MCP_KV</code>) for Streamable HTTP (<code className="font-mono-tabular">/mcp</code>) + OAuth 2.1 PKCE.</div>
              <div><strong>A2A Discovery Card:</strong> <code className="font-mono-tabular">{A2AAdapter.getLocalAgentCard().agentId}</code> ({A2AAdapter.getLocalAgentCard().status})</div>
            </div>
          </div>
        )}
      </div>

      {/* External MCP Client & Connector Registry (Direction B) */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <span>🌐</span> External MCP Connectors (Streamable HTTP Client)
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Connect Novel Agent to external MCP servers (<code className="font-mono-tabular">initialize</code> + <code className="font-mono-tabular">Mcp-Session-Id</code> + JSON/SSE) to inspect and run external tools and read resources. Bearer tokens stay in session RAM only.
          </p>
        </div>

        <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              value={extServerName}
              onChange={(e) => setExtServerName(e.target.value)}
              placeholder="Server Name (e.g. Research MCP)"
              className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs"
            />
            <input
              type="text"
              value={extServerUrl}
              onChange={(e) => setExtServerUrl(e.target.value)}
              placeholder="MCP Endpoint URL (https://...)"
              className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs sm:col-span-2"
            />
          </div>
          <div className="flex gap-2">
            <input
              type="password"
              value={extServerApiKey}
              onChange={(e) => setExtServerApiKey(e.target.value)}
              placeholder="Bearer Token / API Key (Session RAM only, never saved to disk)"
              className="flex-1 bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs"
            />
            <button
              type="button"
              disabled={extConnecting || !extServerUrl.trim()}
              onClick={async () => {
                setExtConnecting(true);
                setExtConnectError('');
                try {
                  await MCPClientService.testAndConnect(extServerUrl, extServerName, extServerApiKey);
                  setExternalConnectors(MCPClientService.getConnectors());
                  setExtServerUrl('');
                  setExtServerName('');
                  setExtServerApiKey('');
                } catch (err: any) {
                  setExtConnectError(err.message || 'Connection failed');
                } finally {
                  setExtConnecting(false);
                }
              }}
              className="px-4 py-2 bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white font-medium rounded-xl"
            >
              {extConnecting ? 'Connecting...' : 'Connect Server'}
            </button>
          </div>

          {extConnectError && (
            <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300">
              {extConnectError}
            </div>
          )}

          <div className="space-y-2 pt-2">
            <div className="font-semibold text-zinc-700 dark:text-zinc-300">Connected External Servers ({externalConnectors.length}):</div>
            {externalConnectors.length === 0 ? (
              <div className="text-zinc-500 italic">No external MCP servers connected.</div>
            ) : (
              <div className="space-y-3">
                {externalConnectors.map((c) => (
                  <div key={c.id} className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-zinc-900 dark:text-zinc-100 flex flex-wrap items-center gap-2">
                          <span>{c.name}</span>
                          <span className={`text-[10px] px-2 py-0.5 rounded-full ${c.status === 'connected' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300'}`}>
                            {c.status}
                          </span>
                          {c.protocolVersion && (
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 font-mono-tabular">
                              {c.protocolVersion}
                            </span>
                          )}
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                            {c.hasSessionCredential ? 'RAM Credential Active' : 'No RAM Token'}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono-tabular text-zinc-500">
                          {c.endpoint}{c.sessionId ? ` · Session: ${c.sessionId}` : ''}
                        </div>
                      </div>
                      <div className="flex gap-1.5">
                        {c.hasSessionCredential && (
                          <button
                            type="button"
                            onClick={() => {
                              MCPClientService.revokeCredential(c.id);
                              setExternalConnectors(MCPClientService.getConnectors());
                            }}
                            className="px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 text-[11px]"
                          >
                            Revoke Token
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            MCPClientService.disconnect(c.id);
                            setExternalConnectors(MCPClientService.getConnectors());
                            if (extRunnerConnId === c.id) {
                              setExtRunnerConnId(null);
                              setExtRunnerOutput(null);
                            }
                          }}
                          className="px-2.5 py-1 rounded-lg border border-red-300 dark:border-red-900 text-red-600 dark:text-red-300 text-[11px]"
                        >
                          Disconnect
                        </button>
                      </div>
                    </div>

                    {c.error && (
                      <div className="text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 p-1.5 rounded">
                        {c.error}
                      </div>
                    )}

                    {c.tools.length > 0 && (
                      <div className="space-y-1.5 pt-1">
                        <div className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">Discovered Tools ({c.tools.length}):</div>
                        <div className="space-y-1">
                          {c.tools.map((t) => {
                            const isReadOnly = t.annotations?.readOnlyHint !== false;
                            return (
                              <div key={t.name} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-[11px]">
                                <label className="flex items-center gap-2 cursor-pointer min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={c.enabledTools[t.name] !== false}
                                    onChange={(e) => {
                                      MCPClientService.toggleTool(c.id, t.name, e.target.checked);
                                      setExternalConnectors(MCPClientService.getConnectors());
                                    }}
                                    className="w-3.5 h-3.5 text-indigo-600 rounded"
                                  />
                                  <span className="font-mono-tabular font-semibold">{t.name}</span>
                                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${isReadOnly ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' : 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'}`}>
                                    {isReadOnly ? 'read' : 'write'}
                                  </span>
                                  {t.description && <span className="text-zinc-500 truncate max-w-xs">{t.description}</span>}
                                </label>
                                {c.status === 'connected' && c.enabledTools[t.name] !== false && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setExtRunnerConnId(c.id);
                                      setExtRunnerTool(t.name);
                                      setExtRunnerArgs('{}');
                                      setExtRunnerConfirmWrite(false);
                                      setExtRunnerOutput(null);
                                    }}
                                    className="px-2 py-0.5 rounded border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 text-[10px] font-medium"
                                  >
                                    Inspect / Run
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {extRunnerConnId === c.id && extRunnerTool && (() => {
                      const activeToolDef = c.tools.find((t) => t.name === extRunnerTool);
                      const isToolWrite = activeToolDef?.annotations?.readOnlyHint === false;
                      return (
                        <div className="p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-indigo-200 dark:border-indigo-800 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-[11px]">Execute Tool: <code className="font-mono-tabular">{extRunnerTool}</code></span>
                            <button
                              type="button"
                              onClick={() => {
                                setExtRunnerConnId(null);
                                setExtRunnerConfirmWrite(false);
                                setExtRunnerOutput(null);
                              }}
                              className="text-[10px] text-zinc-500 hover:underline"
                            >
                              Close
                            </button>
                          </div>
                          <textarea
                            rows={2}
                            value={extRunnerArgs}
                            onChange={(e) => setExtRunnerArgs(e.target.value)}
                            placeholder='{"query": "example"}'
                            className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-lg p-2 font-mono-tabular text-[11px]"
                          />
                          {isToolWrite && (
                            <label className="flex items-center gap-2 text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg p-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={extRunnerConfirmWrite}
                                onChange={(e) => setExtRunnerConfirmWrite(e.target.checked)}
                                className="w-3.5 h-3.5 rounded text-amber-600"
                              />
                              <span>Confirm external write/mutating action before sending to remote server.</span>
                            </label>
                          )}
                          <div className="flex justify-end">
                            <button
                              type="button"
                              disabled={extRunnerRunning || (isToolWrite && !extRunnerConfirmWrite)}
                              onClick={async () => {
                                setExtRunnerRunning(true);
                                setExtRunnerOutput(null);
                                try {
                                  const parsedArgs = extRunnerArgs.trim() ? JSON.parse(extRunnerArgs) : {};
                                  const res = await MCPClientService.executeExternalTool(c.id, extRunnerTool, parsedArgs);
                                  setExtRunnerOutput({ ok: true, text: JSON.stringify(res, null, 2) });
                                } catch (err: any) {
                                  setExtRunnerOutput({ ok: false, text: err?.message || 'Tool execution failed.' });
                                } finally {
                                  setExtRunnerRunning(false);
                                }
                              }}
                              className="px-3 py-1 rounded-lg bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white text-[11px] font-medium"
                            >
                              {extRunnerRunning ? 'Running...' : 'Execute Tool'}
                            </button>
                          </div>
                          {extRunnerOutput && (
                            <pre className={`p-2 rounded-lg text-[10px] font-mono-tabular overflow-x-auto max-h-40 ${extRunnerOutput.ok ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200' : 'bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300'}`}>
                              {extRunnerOutput.text}
                            </pre>
                          )}
                        </div>
                      );
                    })()}

                    {c.resources.length > 0 && (
                      <div className="space-y-1.5 pt-1">
                        <div className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">Discovered Resources ({c.resources.length}):</div>
                        <div className="space-y-1">
                          {c.resources.map((r) => (
                            <div key={r.uri} className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg text-[11px]">
                              <div className="min-w-0">
                                <div className="font-medium truncate">{r.name || r.uri}</div>
                                <div className="text-[10px] font-mono-tabular text-zinc-500 truncate">{r.uri}</div>
                              </div>
                              {c.status === 'connected' && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    try {
                                      const data = await MCPClientService.readExternalResource(c.id, r.uri);
                                      setExtResourceOutput({ uri: r.uri, text: JSON.stringify(data, null, 2) });
                                    } catch (err: any) {
                                      setExtResourceOutput({ uri: r.uri, text: `Error: ${err?.message || 'Failed to read resource'}` });
                                    }
                                  }}
                                  className="px-2 py-0.5 rounded border border-zinc-300 dark:border-zinc-700 text-[10px] font-medium shrink-0"
                                >
                                  Read
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                        {extResourceOutput && (
                          <pre className="p-2 rounded-lg bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-[10px] font-mono-tabular overflow-x-auto max-h-40">
                            {`// ${extResourceOutput.uri}\n${extResourceOutput.text}`}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Optional Local Beta Diagnostics */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-600 dark:text-indigo-400" /> Beta Diagnostics (Local Only)
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Inspect local storage, offline readiness, and provider statuses. Never displays API keys or uploads data.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowDiagnostics(!showDiagnostics)}
            className="min-h-[40px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            {showDiagnostics ? 'Hide Diagnostics' : 'Open Beta Diagnostics'}
          </button>
        </div>

        {showDiagnostics && (
          <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Application Version</span>
                <strong className="font-mono-tabular">{diagReport?.appVersion || APP_BETA_VERSION}</strong>
              </div>
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Storage &amp; IndexedDB (v3)</span>
                <strong>
                  {diagReport?.storage.initialized ? 'Initialized' : 'Checking...'} ·{' '}
                  {diagReport?.storage.status === 'healthy' ? 'Healthy' : 'Warning'}
                </strong>
                {diagReport?.storage.quotaEstimate && (
                  <div className="text-[11px] text-zinc-500 mt-0.5 font-mono-tabular">
                    {(diagReport.storage.quotaEstimate.usageBytes / (1024 * 1024)).toFixed(2)} MB used
                  </div>
                )}
              </div>
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Service Worker</span>
                <strong className="capitalize">{diagReport?.serviceWorker.status || 'Checking...'}</strong>
              </div>
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Network Status</span>
                <strong>{isOnline ? 'Online' : 'Offline'}</strong>
              </div>
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Last Backup Exported</span>
                <strong>
                  {lastBackupTs ? new Date(lastBackupTs).toLocaleString() : 'None recorded yet'}
                </strong>
              </div>
              <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <span className="text-[11px] text-zinc-500 block">Local Usage Records</span>
                <strong className="font-mono-tabular">{diagReport?.usage.localRecordCount ?? 0}</strong>
              </div>
            </div>

            {diagReport && (
              <>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-zinc-500">
                    Connected Provider Configuration Status (Keys Hidden)
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {diagReport.providers.map((p) => (
                      <div
                        key={p.providerId}
                        className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">{p.name}</div>
                          <div className="text-[10px] text-zinc-500 truncate">{p.configuredModel}</div>
                        </div>
                        <span className="text-[10px] px-2 py-0.5 rounded-md bg-zinc-200/70 dark:bg-zinc-800 shrink-0">
                          {p.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {diagReport.compatibilityWarnings.length > 0 && (
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-1 text-amber-950 dark:text-amber-200">
                    <div className="font-semibold">Browser Compatibility Warnings</div>
                    <ul className="list-disc pl-4 space-y-0.5">
                      {diagReport.compatibilityWarnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void refreshDiagnostics()}
                className="min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 font-medium flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Refresh Checks
              </button>
              <button
                type="button"
                onClick={() => void handleExportSanitizedDiagnostics()}
                className="min-h-[38px] px-3.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white font-medium flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" /> Export Sanitized Diagnostic Report (.json)
              </button>
            </div>

            {diagExportStatus && (
              <p className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                {diagExportStatus}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
