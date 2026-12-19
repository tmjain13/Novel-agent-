import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Chapter, Novel, WhatIfBranch, AIProviderId } from '../../types';
import { StorageService, formatStorageError } from '../../db/storage';
import { AIService } from '../../services/aiService';
import { BuiltContext } from '../../services/contextEngine';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import { copyTextSafely, countWordsFast } from '../../utils/browserCapabilities';
import {
  FileText,
  Plus,
  Trash2,
  History,
  Sparkles,
  Search,
  Maximize2,
  Minimize2,
  Eye,
  Edit3,
  GitBranch,
  ArrowLeftRight,
  X,
  Check,
  Square,
  Undo2,
  Redo2,
  Type,
  Copy,
  FilePlus,
  Target,
  ChevronLeft,
  ChevronRight,
  List,
} from 'lucide-react';

interface ChaptersTabProps {
  novelId: string;
  project?: Novel;
  builtContext?: BuiltContext;
  selectedChapterId?: string;
  onSelectChapterId?: (id: string) => void;
  onChaptersUpdated?: (chapters: Chapter[]) => void;
  onUpdateProject?: (updated: Novel) => void;
  onOpenAIWriterWithChapter?: (chapter: Chapter) => void;
  onOpenAIConnections?: () => void;
}

const AI_QUICK_ACTIONS = [
  { id: 'continue', label: 'Continue', instruction: 'Continue this scene seamlessly in the same voice, POV, and pacing.' },
  { id: 'rewrite', label: 'Rewrite', instruction: 'Rewrite the passage for stronger imagery, clarity, and narrative flow while keeping the same events.' },
  { id: 'improve', label: 'Improve Prose', instruction: 'Polish sentence rhythm, word precision, and sensory detail without altering plot facts.' },
  { id: 'simplify', label: 'Simplify', instruction: 'Make this passage clearer, leaner, and easier to follow.' },
  { id: 'expand', label: 'Expand', instruction: 'Expand this beat with richer sensory texture, interiority, and pacing.' },
  { id: 'shorten', label: 'Shorten', instruction: 'Tighten this passage by cutting repetition and filler while preserving key meaning.' },
  { id: 'tone', label: 'Shift Tone', instruction: 'Subtly heighten emotional resonance and atmospheric tension.' },
  { id: 'dialogue', label: 'Improve Dialogue', instruction: 'Sharpen dialogue subtext, natural rhythm, and speaker voice.' },
  { id: 'pacing', label: 'Improve Pacing', instruction: 'Adjust sentence cadence and scene beats for stronger narrative momentum.' },
  { id: 'grammar', label: 'Grammar & Clarity', instruction: 'Correct grammar, punctuation, and awkward phrasing with minimal stylistic intrusion.' },
  { id: 'explain', label: 'Explain', instruction: 'Explain the subtext, pacing choices, and narrative function of this passage concisely without rewriting it.' },
  { id: 'critique', label: 'Critique Only', instruction: 'Give constructive editorial critique on what works and what could be improved. Do not rewrite.' },
] as const;

type FontSizeOpt = '16' | '18' | '20' | '22';
type LineSpacingOpt = '1.5' | '1.75' | '2.0';
type ParagraphSpacingOpt = 'compact' | 'comfortable' | 'spacious';

function fontSizeClass(size: FontSizeOpt): string {
  if (size === '18') return 'text-lg';
  if (size === '20') return 'text-xl';
  if (size === '22') return 'text-[22px]';
  return 'text-base';
}

function lineSpacingClass(ls: LineSpacingOpt): string {
  if (ls === '1.5') return 'leading-normal';
  if (ls === '2.0') return 'leading-loose';
  return 'leading-relaxed';
}

function renderSimpleMarkdown(text: string, paraSpacing: ParagraphSpacingOpt): React.ReactNode[] {
  const mbClass = paraSpacing === 'compact' ? 'mb-2' : paraSpacing === 'spacious' ? 'mb-5' : 'mb-3.5';
  return text.split('\n').map((line, i) => {
    if (line.startsWith('### ')) {
      return (
        <h3 key={i} className="font-display text-lg font-semibold mt-4 mb-1">
          {line.slice(4)}
        </h3>
      );
    }
    if (line.startsWith('## ')) {
      return (
        <h2 key={i} className="font-display text-xl font-semibold mt-5 mb-2">
          {line.slice(3)}
        </h2>
      );
    }
    if (line.startsWith('# ')) {
      return (
        <h1 key={i} className="font-display text-2xl font-bold mt-6 mb-2">
          {line.slice(2)}
        </h1>
      );
    }
    if (!line.trim()) return <div key={i} className="h-3" />;
    return (
      <p key={i} className={`${mbClass} leading-relaxed`}>
        {line}
      </p>
    );
  });
}

function computeLineDiff(oldText: string, newText: string): { type: 'same' | 'removed' | 'added'; line: string }[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const out: { type: 'same' | 'removed' | 'added'; line: string }[] = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const la = a[i];
    const lb = b[i];
    if (la === lb && la !== undefined) {
      out.push({ type: 'same', line: la });
    } else {
      if (la !== undefined) out.push({ type: 'removed', line: la });
      if (lb !== undefined) out.push({ type: 'added', line: lb });
    }
  }
  return out;
}

export const ChaptersTab: React.FC<ChaptersTabProps> = ({
  novelId,
  project,
  builtContext,
  selectedChapterId,
  onSelectChapterId,
  onChaptersUpdated,
  onUpdateProject,
  onOpenAIWriterWithChapter,
  onOpenAIConnections,
}) => {
  const [chapters, setChapters] = useState<Chapter[]>(() => StorageService.getChapters(novelId));
  const [selectedId, setSelectedId] = useState<string>(
    () => selectedChapterId || chapters[0]?.id || ''
  );

  const selectedChapter = chapters.find((c) => c.id === selectedId) || chapters[0] || null;

  const [title, setTitle] = useState(selectedChapter?.title || '');
  const [content, setContent] = useState(selectedChapter?.content || '');
  const [summary, setSummary] = useState(selectedChapter?.summary || '');
  const [objectives, setObjectives] = useState(selectedChapter?.objectives || '');
  const [scenePlanning, setScenePlanning] = useState(selectedChapter?.scenePlanning || '');
  const [status, setStatus] = useState<Chapter['status']>(selectedChapter?.status || 'Drafting');

  // Undo / Redo stacks (debounced/grouped for fast typing on large chapters)
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);
  const lastUndoPushRef = useRef<number>(0);

  // Writing comfort controls
  const [showComfortControls, setShowComfortControls] = useState(false);
  const [fontSize, setFontSize] = useState<FontSizeOpt>('16');
  const [lineSpacing, setLineSpacing] = useState<LineSpacingOpt>('1.75');
  const [paraSpacing, setParaSpacing] = useState<ParagraphSpacingOpt>('comfortable');

  // Daily word goal controls
  const [showDailyGoalEditor, setShowDailyGoalEditor] = useState(false);
  const [customGoalInput, setCustomGoalInput] = useState('');
  const baselineWordsRef = useRef<number>(
    selectedChapter?.content?.trim() ? selectedChapter.content.trim().split(/\s+/).length : 0
  );

  const [savingStatus, setSavingStatus] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [showMobileChapters, setShowMobileChapters] = useState(false);
  const [previewMarkdown, setPreviewMarkdown] = useState(false);
  const [showFindReplace, setShowFindReplace] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');

  // History, Diff & Branches
  const [showHistory, setShowHistory] = useState(false);
  const [compareSnapshotId, setCompareSnapshotId] = useState<string | null>(null);
  const [showBranches, setShowBranches] = useState(false);
  const [branchTitle, setBranchTitle] = useState('');
  const [activeBranchId, setActiveBranchId] = useState<string | null>(null);

  // Selection & AI Preview Drawer (preserves selection range on mobile toolbar tap)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSelectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const [selectionWords, setSelectionWords] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [aiPreview, setAiPreview] = useState<{
    actionLabel: string;
    resultText: string;
    originalExcerpt?: string;
    selectionRange?: { start: number; end: number };
    isCritiqueOnly: boolean;
    error?: string;
  } | null>(null);
  const [pendingDeleteChapterId, setPendingDeleteChapterId] = useState<string | null>(null);
  const [pendingRestoreRevisionId, setPendingRestoreRevisionId] = useState<string | null>(null);
  const [showWriterHint, setShowWriterHint] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const branchSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Ref for reliable pending-edit flush on unmount / project switch
  const latestDraftRef = useRef({
    novelId,
    chapters,
    selectedChapter,
    title,
    content,
    summary,
    objectives,
    scenePlanning,
    status,
    activeBranchId,
  });
  latestDraftRef.current = {
    novelId,
    chapters,
    selectedChapter,
    title,
    content,
    summary,
    objectives,
    scenePlanning,
    status,
    activeBranchId,
  };

  const flushPendingDraft = async () => {
    const snap = latestDraftRef.current;
    if (!snap.selectedChapter || snap.activeBranchId) return;
    const ch = snap.selectedChapter;
    if (
      snap.content !== ch.content ||
      snap.title !== ch.title ||
      snap.summary !== (ch.summary || '') ||
      snap.objectives !== ch.objectives ||
      snap.scenePlanning !== ch.scenePlanning ||
      snap.status !== ch.status
    ) {
      const wordCount = snap.content.trim() ? snap.content.trim().split(/\s+/).length : 0;
      const updatedChapters = snap.chapters.map((item) =>
        item.id === ch.id
          ? {
              ...item,
              title: snap.title,
              content: snap.content,
              summary: snap.summary,
              objectives: snap.objectives,
              scenePlanning: snap.scenePlanning,
              status: snap.status,
              wordCount,
              updatedAt: Date.now(),
            }
          : item
      );
      try {
        await StorageService.saveChapters(snap.novelId, updatedChapters);
        setSaveError(null);
        onChaptersUpdated?.(updatedChapters);
      } catch (err) {
        setSaveError(formatStorageError(err));
      }
    }
  };

  useEffect(() => {
    const onVisibilityOrHide = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'hidden') {
        void flushPendingDraft();
      }
    };
    const onPageHide = () => {
      void flushPendingDraft();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityOrHide);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityOrHide);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      if (branchSaveTimerRef.current) {
        clearTimeout(branchSaveTimerRef.current);
      }
      void flushPendingDraft();
    };
  }, []);

  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && focusMode) {
        setFocusMode(false);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        setSavingStatus(true);
        void flushPendingDraft().finally(() => {
          setTimeout(() => setSavingStatus(false), 900);
        });
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [focusMode]);

  useEffect(() => {
    const fresh = StorageService.getChapters(novelId);
    setChapters(fresh);
    setSelectedId(selectedChapterId || fresh[0]?.id || '');
    setActiveBranchId(null);
    setUndoStack([]);
    setRedoStack([]);
    lastUndoPushRef.current = 0;
    lastSelectionRef.current = { start: 0, end: 0 };
    setSelectionWords(0);
  }, [novelId]);

  useEffect(() => {
    if (selectedChapterId && selectedChapterId !== selectedId) {
      void flushPendingDraft();
      setSelectedId(selectedChapterId);
    }
  }, [selectedChapterId]);

  useEffect(() => {
    if (selectedChapter) {
      setTitle(selectedChapter.title);
      setContent(selectedChapter.content || '');
      setSummary(selectedChapter.summary || '');
      setObjectives(selectedChapter.objectives || '');
      setScenePlanning(selectedChapter.scenePlanning || '');
      setStatus(selectedChapter.status);
      setActiveBranchId(null);
      setCompareSnapshotId(null);
      setUndoStack([]);
      setRedoStack([]);
      lastUndoPushRef.current = 0;
      lastSelectionRef.current = { start: 0, end: 0 };
      setSelectionWords(0);
      baselineWordsRef.current = selectedChapter.content?.trim()
        ? selectedChapter.content.trim().split(/\s+/).length
        : 0;
    }
  }, [selectedChapter?.id]);

  // Autosave to IndexedDB + Daily word count log
  useEffect(() => {
    if (!selectedChapter || activeBranchId) return;
    const timer = setTimeout(async () => {
      const wordCount = content.trim() ? content.trim().split(/\s+/).length : 0;
      if (
        content !== selectedChapter.content ||
        title !== selectedChapter.title ||
        summary !== (selectedChapter.summary || '') ||
        objectives !== selectedChapter.objectives ||
        scenePlanning !== selectedChapter.scenePlanning ||
        status !== selectedChapter.status
      ) {
        const updatedChapters = chapters.map((ch) =>
          ch.id === selectedChapter.id
            ? {
                ...ch,
                title,
                content,
                summary,
                objectives,
                scenePlanning,
                status,
                wordCount,
                updatedAt: Date.now(),
              }
            : ch
        );
        setSavingStatus(true);
        try {
          await StorageService.saveChapters(novelId, updatedChapters);
          setSaveError(null);
          setChapters(updatedChapters);
          onChaptersUpdated?.(updatedChapters);

          // Update daily word goal delta if net words added today
          const delta = wordCount - baselineWordsRef.current;
          if (delta > 0 && project && onUpdateProject) {
            const todayKey = new Date().toISOString().slice(0, 10);
            const prevLog = project.writingPreferences?.dailyWordsLog || {};
            baselineWordsRef.current = wordCount;
            onUpdateProject({
              ...project,
              writingPreferences: {
                ...project.writingPreferences,
                dailyWordsLog: {
                  ...prevLog,
                  [todayKey]: (prevLog[todayKey] || 0) + delta,
                },
              },
              updatedAt: Date.now(),
            });
          }
        } catch (err) {
          setSaveError(formatStorageError(err));
        } finally {
          setTimeout(() => setSavingStatus(false), 1200);
        }
      }
    }, 800);

    return () => clearTimeout(timer);
  }, [content, title, summary, objectives, scenePlanning, status, activeBranchId]);

  const pushUndoAndSetContent = (nextText: string, forceSnapshot = false) => {
    const now = Date.now();
    const shouldPush =
      forceSnapshot ||
      undoStack.length === 0 ||
      now - lastUndoPushRef.current > 800 ||
      Math.abs(nextText.length - content.length) >= 25;
    if (shouldPush) {
      setUndoStack((prev) => [...prev.slice(-49), content]);
      lastUndoPushRef.current = now;
    }
    setRedoStack([]);
    setContent(nextText);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prevText = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((r) => [...r, content]);
    lastUndoPushRef.current = 0;
    setContent(prevText);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const nextText = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((s) => [...s.slice(-49), content]);
    lastUndoPushRef.current = 0;
    setContent(nextText);
  };

  const syncTextareaSelection = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    if (end > start) {
      lastSelectionRef.current = { start, end };
      const selected = ta.value.slice(start, end).trim();
      setSelectionWords(selected ? selected.split(/\s+/).length : 0);
    } else if (typeof document !== 'undefined' && document.activeElement === ta) {
      lastSelectionRef.current = { start: 0, end: 0 };
      setSelectionWords(0);
    }
  };

  const handleSelectChapter = async (ch: Chapter) => {
    await flushPendingDraft();
    setSelectedId(ch.id);
    onSelectChapterId?.(ch.id);
  };

  const handleCreateChapter = async () => {
    await flushPendingDraft();
    const nextNum = chapters.length + 1;
    const newChapter: Chapter = {
      id: `chap-${Date.now()}`,
      novelId,
      chapterNumber: nextNum,
      title: `Chapter ${nextNum}`,
      summary: '',
      objectives: '',
      scenePlanning: '',
      content: '',
      wordCount: 0,
      status: 'Drafting',
      revisions: [],
      branches: [],
      updatedAt: Date.now(),
    };
    const updated = [...chapters, newChapter];
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setSelectedId(newChapter.id);
    onSelectChapterId?.(newChapter.id);
  };

  const handleDeleteChapter = async (id: string) => {
    if (chapters.length <= 1) return;
    const updated = chapters.filter((c) => c.id !== id);
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setPendingDeleteChapterId(null);
    if (selectedChapter?.id === id && updated[0]) {
      setSelectedId(updated[0].id);
      onSelectChapterId?.(updated[0].id);
    }
  };

  const handleSaveRevision = async (label?: string) => {
    if (!selectedChapter) return;
    const rev = {
      id: `rev-${Date.now()}`,
      timestamp: Date.now(),
      content,
      summary: label || `Snapshot (${content.trim() ? content.trim().split(/\s+/).length : 0} words)`,
    };
    const updated = chapters.map((ch) =>
      ch.id === selectedChapter.id ? { ...ch, revisions: [rev, ...(ch.revisions || [])] } : ch
    );
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
  };

  const handleReplaceAll = () => {
    if (!findText) return;
    pushUndoAndSetContent(content.split(findText).join(replaceText), true);
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedChapter || !branchTitle.trim()) return;
    const branch: WhatIfBranch = {
      id: `branch-${Date.now()}`,
      title: branchTitle.trim(),
      description: 'Alternate What-If draft',
      content,
      createdAt: Date.now(),
    };
    const updated = chapters.map((ch) =>
      ch.id === selectedChapter.id
        ? { ...ch, branches: [branch, ...(ch.branches || [])] }
        : ch
    );
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setBranchTitle('');
    setActiveBranchId(branch.id);
  };

  const handleUpdateBranchContent = (branchId: string, nextContent: string) => {
    if (!selectedChapter) return;
    const updated = chapters.map((ch) =>
      ch.id === selectedChapter.id
        ? {
            ...ch,
            branches: (ch.branches || []).map((b) =>
              b.id === branchId ? { ...b, content: nextContent } : b
            ),
          }
        : ch
    );
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setSavingStatus(true);
    if (branchSaveTimerRef.current) clearTimeout(branchSaveTimerRef.current);
    branchSaveTimerRef.current = setTimeout(async () => {
      try {
        await StorageService.saveChapters(novelId, updated);
        setSaveError(null);
      } catch (err) {
        setSaveError(formatStorageError(err));
      } finally {
        setTimeout(() => setSavingStatus(false), 900);
      }
    }, 650);
  };

  const handleApplyBranchToMain = async (branch: WhatIfBranch) => {
    if (!selectedChapter) return;
    await handleSaveRevision(`Before merging branch "${branch.title}"`);
    pushUndoAndSetContent(branch.content, true);
    setActiveBranchId(null);
  };

  const handleRunQuickAI = async (action: (typeof AI_QUICK_ACTIONS)[number]) => {
    if (!selectedChapter || aiLoading) return;
    const g = StorageService.getGlobalAIState();
    const taskKey = action.id === 'critique' || action.id === 'explain' ? 'editor' : 'writer';
    const route = project?.aiPreferences?.taskRouting?.[taskKey] || g.taskRouting?.[taskKey];
    const pid: AIProviderId =
      route?.providerId || project?.aiPreferences?.defaultProviderId || g.defaultProviderId;
    const model =
      route?.model || g.providers[pid]?.defaultModel || PROVIDER_CATALOG[pid].defaultModel;
    const apiKey = StorageService.getProviderApiKey(pid);

    if (PROVIDER_CATALOG[pid].requiresKey && !apiKey) {
      onOpenAIConnections?.();
      return;
    }

    const ta = textareaRef.current;
    const liveStart = ta?.selectionStart ?? 0;
    const liveEnd = ta?.selectionEnd ?? 0;
    const fallbackSel = lastSelectionRef.current;
    const rawStart = liveEnd > liveStart ? liveStart : fallbackSel.start;
    const rawEnd = liveEnd > liveStart ? liveEnd : fallbackSel.end;
    const start = Math.max(0, Math.min(rawStart, content.length));
    const end = Math.max(start, Math.min(rawEnd, content.length));
    const hasSelection = end > start;
    const targetExcerpt = hasSelection ? content.slice(start, end) : content.slice(-5000);

    const controller = new AbortController();
    abortRef.current = controller;
    setAiLoading(true);
    setCopiedPreview(false);
    setAiPreview({
      actionLabel: action.label,
      resultText: '',
      originalExcerpt: hasSelection ? targetExcerpt : undefined,
      selectionRange: hasSelection ? { start, end } : undefined,
      isCritiqueOnly: action.id === 'critique' || action.id === 'explain',
    });

    try {
      const res = await AIService.runTask({
        providerId: pid,
        apiKey,
        baseUrl: g.providers[pid]?.baseUrl,
        modelName: model,
        mode: taskKey,
        contextText: builtContext?.text || `Chapter ${selectedChapter.chapterNumber}: ${title}`,
        prompt: `${action.instruction}\n\n[PASSAGE]\n${targetExcerpt || '(Empty chapter—draft an opening scene based on chapter objectives and scene planning.)'}`,
        signal: controller.signal,
        onToken: (partial) =>
          setAiPreview((prev) => (prev ? { ...prev, resultText: partial } : null)),
        usageContext: {
          projectId: project?.id || novelId,
          projectTitle: project?.title,
          task: taskKey,
        },
      });
      setAiPreview((prev) => (prev ? { ...prev, resultText: res.text } : null));
    } catch (err) {
      setAiPreview((prev) =>
        prev
          ? {
              ...prev,
              error: err instanceof Error ? err.message : 'AI request failed.',
            }
          : null
      );
    } finally {
      setAiLoading(false);
      abortRef.current = null;
    }
  };

  const handleAcceptAIPreview = async () => {
    if (!aiPreview || !selectedChapter || aiPreview.isCritiqueOnly) return;
    await handleSaveRevision(`Before AI "${aiPreview.actionLabel}"`);
    if (aiPreview.selectionRange) {
      const safeStart = Math.max(0, Math.min(aiPreview.selectionRange.start, content.length));
      const safeEnd = Math.max(safeStart, Math.min(aiPreview.selectionRange.end, content.length));
      pushUndoAndSetContent(
        content.slice(0, safeStart) + aiPreview.resultText.trim() + content.slice(safeEnd),
        true
      );
    } else if (aiPreview.actionLabel === 'Continue') {
      pushUndoAndSetContent(`${content.trim()}${content.trim() ? '\n\n' : ''}${aiPreview.resultText.trim()}`, true);
    } else {
      pushUndoAndSetContent(aiPreview.resultText.trim(), true);
    }
    setAiPreview(null);
  };

  const handleSaveAIPreviewAsBranch = async () => {
    if (!aiPreview || !selectedChapter) return;
    const branch: WhatIfBranch = {
      id: `branch-${Date.now()}`,
      title: `AI: ${aiPreview.actionLabel}`,
      description: 'Generated suggestion saved for comparison',
      content: aiPreview.resultText,
      createdAt: Date.now(),
    };
    const updated = chapters.map((ch) =>
      ch.id === selectedChapter.id
        ? { ...ch, branches: [branch, ...(ch.branches || [])] }
        : ch
    );
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setAiPreview(null);
    setShowBranches(true);
  };

  const handleSaveAIPreviewAsNewDraft = async () => {
    if (!aiPreview) return;
    const nextNum = chapters.length + 1;
    const clean = aiPreview.resultText.trim();
    const newCh: Chapter = {
      id: `chap-${Date.now()}`,
      novelId,
      chapterNumber: nextNum,
      title: `${aiPreview.actionLabel} Draft (Ch. ${nextNum})`,
      summary: '',
      objectives: '',
      scenePlanning: '',
      content: clean,
      wordCount: clean ? clean.split(/\s+/).length : 0,
      status: 'Drafting',
      revisions: [],
      branches: [],
      updatedAt: Date.now(),
    };
    const updated = [...chapters, newCh];
    await StorageService.saveChapters(novelId, updated);
    setChapters(updated);
    onChaptersUpdated?.(updated);
    setAiPreview(null);
  };

  const handleSetDailyGoal = (goal: number) => {
    if (!project || !onUpdateProject || goal <= 0) return;
    onUpdateProject({
      ...project,
      writingPreferences: {
        ...project.writingPreferences,
        dailyWordGoal: goal,
      },
      updatedAt: Date.now(),
    });
    setShowDailyGoalEditor(false);
  };

  const currentWordCount = useMemo(() => countWordsFast(content), [content]);
  const currentCharCount = content.length;
  const chapterGoal = project?.writingPreferences?.targetChapterWords || 0;
  const goalPct = chapterGoal > 0 ? Math.min(100, Math.round((currentWordCount / chapterGoal) * 100)) : 0;

  const todayKey = new Date().toISOString().slice(0, 10);
  const dailyGoal = project?.writingPreferences?.dailyWordGoal || 500;
  const todayWords = project?.writingPreferences?.dailyWordsLog?.[todayKey] || 0;
  const dailyPct = dailyGoal > 0 ? Math.min(100, Math.round((todayWords / dailyGoal) * 100)) : 0;

  const activeBranch =
    activeBranchId && selectedChapter
      ? (selectedChapter.branches || []).find((b) => b.id === activeBranchId) || null
      : null;

  const compareSnapshot =
    compareSnapshotId && selectedChapter
      ? (selectedChapter.revisions || []).find((r) => r.id === compareSnapshotId) || null
      : null;

  const sortedChapters = chapters.slice().sort((a, b) => a.chapterNumber - b.chapterNumber);
  const currentChIdx = sortedChapters.findIndex((c) => c.id === selectedChapter?.id);
  const prevChapter = currentChIdx > 0 ? sortedChapters[currentChIdx - 1] : null;
  const nextChapter = currentChIdx >= 0 && currentChIdx < sortedChapters.length - 1 ? sortedChapters[currentChIdx + 1] : null;

  return (
    <div
      className={
        focusMode
          ? 'fixed inset-0 z-40 bg-[#FAF9F6] dark:bg-[#111113] overflow-y-auto p-4 sm:p-8'
          : 'max-w-7xl mx-auto p-3 sm:p-6'
      }
    >
      {/* Compact Chapter Jump Bar for Mobile & Focus Mode */}
      <div
        className={`mb-4 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-2.5 flex flex-wrap items-center justify-between gap-2 ${
          focusMode ? 'max-w-4xl mx-auto' : 'lg:hidden'
        }`}
      >
        <div className="flex items-center gap-1.5 flex-1 min-w-[200px]">
          <button
            type="button"
            disabled={!prevChapter}
            onClick={() => prevChapter && handleSelectChapter(prevChapter)}
            aria-label="Previous chapter"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-zinc-200 dark:border-zinc-800 disabled:opacity-40"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <select
            aria-label="Jump to chapter"
            value={selectedChapter?.id || ''}
            onChange={(e) => {
              const target = sortedChapters.find((c) => c.id === e.target.value);
              if (target) void handleSelectChapter(target);
            }}
            className="flex-1 min-w-0 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-2.5 text-xs font-medium truncate"
          >
            {sortedChapters.map((ch) => (
              <option key={ch.id} value={ch.id}>
                Ch. {ch.chapterNumber}: {ch.title} ({(ch.wordCount || 0).toLocaleString()}w)
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!nextChapter}
            onClick={() => nextChapter && handleSelectChapter(nextChapter)}
            aria-label="Next chapter"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-zinc-200 dark:border-zinc-800 disabled:opacity-40"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {!focusMode && (
            <button
              type="button"
              onClick={() => setShowMobileChapters(!showMobileChapters)}
              className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5"
            >
              <List className="w-3.5 h-3.5" />
              {showMobileChapters ? 'Hide List' : `Chapters (${chapters.length})`}
            </button>
          )}
          <button
            type="button"
            onClick={handleCreateChapter}
            className="min-h-[40px] px-3 rounded-xl bg-indigo-700 text-white text-xs font-medium flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Add
          </button>
        </div>
      </div>

      {saveError && (
        <div className="mb-4 p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 flex items-start justify-between gap-2 text-xs text-red-900 dark:text-red-200">
          <div>
            <strong>Save warning:</strong> {saveError} Your current draft text remains in the editor—keep a backup copy before closing.
          </div>
          <button
            type="button"
            onClick={() => setSaveError(null)}
            aria-label="Dismiss save error"
            className="p-1 text-red-700 dark:text-red-300 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className={`grid grid-cols-1 ${focusMode ? '' : 'lg:grid-cols-4'} gap-5`}>
        {/* Chapters List (Always visible on lg+, toggled on mobile) */}
        {!focusMode && (
          <div
            className={`${
              showMobileChapters ? 'block' : 'hidden lg:block'
            } bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-3 h-fit`}
          >
            <div className="flex items-center justify-between pb-2 border-b border-zinc-200 dark:border-zinc-800">
              <h3 className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Manuscript ({chapters.length} chapters)
              </h3>
              <button
                onClick={handleCreateChapter}
                className="min-h-[36px] flex items-center gap-1 bg-indigo-700 hover:bg-indigo-800 text-white px-3 py-1 text-xs rounded-xl font-medium"
              >
                <Plus className="w-3.5 h-3.5" /> Add
              </button>
            </div>

            <div className="space-y-1.5 max-h-[540px] overflow-y-auto">
              {sortedChapters.map((ch) => {
                const active = selectedChapter?.id === ch.id;
                return (
                  <div
                    key={ch.id}
                    role="button"
                    tabIndex={0}
                    aria-current={active ? 'true' : undefined}
                    onClick={() => {
                      void handleSelectChapter(ch);
                      setShowMobileChapters(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleSelectChapter(ch);
                        setShowMobileChapters(false);
                      }
                    }}
                    className={`p-3 rounded-xl border cursor-pointer transition-colors flex items-center justify-between ${
                      active
                        ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500'
                        : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800 hover:border-zinc-400 dark:hover:border-zinc-600'
                    }`}
                  >
                    <div className="truncate pr-2">
                      <span className="text-[11px] font-mono-tabular text-zinc-500 dark:text-zinc-400">
                        Ch. {ch.chapterNumber} · {ch.status}
                      </span>
                      <h4 className="font-display font-semibold text-sm text-zinc-900 dark:text-zinc-100 truncate">
                        {ch.title}
                      </h4>
                      <p className="text-[11px] font-mono-tabular text-zinc-500 dark:text-zinc-400 mt-0.5">
                        {(ch.wordCount || 0).toLocaleString()} words
                      </p>
                    </div>
                    {chapters.length > 1 && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setPendingDeleteChapterId(
                            pendingDeleteChapterId === ch.id ? null : ch.id
                          );
                        }}
                        aria-label={`Delete ${ch.title}`}
                        className="p-2 text-zinc-400 hover:text-red-500 shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            {pendingDeleteChapterId && (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 space-y-2 text-xs">
                <p className="text-red-900 dark:text-red-200 font-medium">
                  Delete &ldquo;
                  {chapters.find((c) => c.id === pendingDeleteChapterId)?.title || 'this chapter'}
                  &rdquo; permanently? Its revisions and branches will also be removed.
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleDeleteChapter(pendingDeleteChapterId)}
                    className="min-h-[36px] px-3 rounded-lg bg-red-600 text-white font-medium"
                  >
                    Confirm Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setPendingDeleteChapterId(null)}
                    className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Editor Workspace */}
        <div
          className={`${
            focusMode ? 'max-w-4xl mx-auto w-full' : 'lg:col-span-3'
          } bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-4`}
        >
          {selectedChapter ? (
            <>
              {/* Top Editor Controls */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
                <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                  <span className="text-xs font-mono-tabular text-zinc-500 shrink-0">
                    Ch. {selectedChapter.chapterNumber}
                  </span>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    onBlur={() => void flushPendingDraft()}
                    aria-label="Chapter Title"
                    className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-base font-display font-semibold text-zinc-900 dark:text-zinc-100"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as Chapter['status'])}
                    className="min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs rounded-xl px-2.5"
                  >
                    <option value="Outline">Outline</option>
                    <option value="Drafting">Drafting</option>
                    <option value="Review">Review</option>
                    <option value="Final">Final</option>
                  </select>

                  <button
                    onClick={handleUndo}
                    disabled={undoStack.length === 0}
                    title="Undo (Ctrl/Cmd+Z)"
                    aria-label="Undo edit"
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-zinc-200 dark:border-zinc-800 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={handleRedo}
                    disabled={redoStack.length === 0}
                    title="Redo (Ctrl/Cmd+Shift+Z)"
                    aria-label="Redo edit"
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-zinc-200 dark:border-zinc-800 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Redo2 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => setShowComfortControls(!showComfortControls)}
                    title="Typography & Comfort Controls"
                    aria-label="Typography Controls"
                    className={`min-h-[40px] px-2.5 rounded-xl border text-xs font-medium flex items-center gap-1 ${
                      showComfortControls
                        ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-400'
                        : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <Type className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => setPreviewMarkdown(!previewMarkdown)}
                    title="Toggle Markdown Preview"
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    {previewMarkdown ? <Edit3 className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    <span className="hidden sm:inline">{previewMarkdown ? 'Edit' : 'Preview'}</span>
                  </button>

                  <button
                    onClick={() => setShowFindReplace(!showFindReplace)}
                    title="Find & Replace"
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Search className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => handleSaveRevision()}
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <History className="w-3.5 h-3.5" /> Snapshot
                  </button>

                  <button
                    onClick={() => setShowBranches(!showBranches)}
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">What-If ({selectedChapter.branches?.length || 0})</span>
                  </button>

                  <button
                    onClick={() => setFocusMode(!focusMode)}
                    title={focusMode ? 'Exit Focus Mode' : 'Distraction-Free Fullscreen'}
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    {focusMode ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                  </button>

                  {onOpenAIWriterWithChapter && (
                    <button
                      onClick={() => onOpenAIWriterWithChapter(selectedChapter)}
                      className="min-h-[40px] px-3 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
                    >
                      <Sparkles className="w-3.5 h-3.5" /> Chat
                    </button>
                  )}
                </div>
              </div>

              {/* Writing Comfort Controls Bar */}
              {showComfortControls && (
                <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-4 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-500 font-medium">Font Size:</span>
                    {(['16', '18', '20', '22'] as FontSizeOpt[]).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setFontSize(s)}
                        className={`px-2.5 py-1 rounded-lg border ${
                          fontSize === s
                            ? 'bg-indigo-700 text-white border-indigo-700'
                            : 'bg-white dark:bg-zinc-900 border-zinc-300 dark:border-zinc-700'
                        }`}
                      >
                        {s}px
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-500 font-medium">Line Spacing:</span>
                    {(['1.5', '1.75', '2.0'] as LineSpacingOpt[]).map((ls) => (
                      <button
                        key={ls}
                        type="button"
                        onClick={() => setLineSpacing(ls)}
                        className={`px-2.5 py-1 rounded-lg border ${
                          lineSpacing === ls
                            ? 'bg-indigo-700 text-white border-indigo-700'
                            : 'bg-white dark:bg-zinc-900 border-zinc-300 dark:border-zinc-700'
                        }`}
                      >
                        {ls}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-500 font-medium">Paragraphs:</span>
                    {(['compact', 'comfortable', 'spacious'] as ParagraphSpacingOpt[]).map((ps) => (
                      <button
                        key={ps}
                        type="button"
                        onClick={() => setParaSpacing(ps)}
                        className={`px-2.5 py-1 rounded-lg border capitalize ${
                          paraSpacing === ps
                            ? 'bg-indigo-700 text-white border-indigo-700'
                            : 'bg-white dark:bg-zinc-900 border-zinc-300 dark:border-zinc-700'
                        }`}
                      >
                        {ps}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Search & Replace Bar */}
              {showFindReplace && (
                <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={findText}
                    onChange={(e) => setFindText(e.target.value)}
                    placeholder="Find text..."
                    className="min-h-[38px] flex-1 min-w-[140px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 text-xs"
                  />
                  <input
                    type="text"
                    value={replaceText}
                    onChange={(e) => setReplaceText(e.target.value)}
                    placeholder="Replace with..."
                    className="min-h-[38px] flex-1 min-w-[140px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 text-xs"
                  />
                  <button
                    onClick={handleReplaceAll}
                    disabled={!findText}
                    className="min-h-[38px] px-3 rounded-lg bg-indigo-700 text-white text-xs font-medium disabled:opacity-40"
                  >
                    Replace All
                  </button>
                </div>
              )}

              {/* Planning Metadata (hidden in Focus Mode for calm writing) */}
              {!focusMode && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                      Chapter Objectives
                    </label>
                    <input
                      type="text"
                      value={objectives}
                      onChange={(e) => setObjectives(e.target.value)}
                      onBlur={() => void flushPendingDraft()}
                      placeholder="Key goal for this chapter..."
                      className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                      Scene Planning
                    </label>
                    <input
                      type="text"
                      value={scenePlanning}
                      onChange={(e) => setScenePlanning(e.target.value)}
                      onBlur={() => void flushPendingDraft()}
                      placeholder="Scene 1 -> Scene 2..."
                      className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                      Story Memory Summary
                    </label>
                    <input
                      type="text"
                      value={summary}
                      onChange={(e) => setSummary(e.target.value)}
                      onBlur={() => void flushPendingDraft()}
                      placeholder="Compact summary for next chapter context..."
                      className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
                    />
                  </div>
                </div>
              )}

              {/* AI Quick Actions Toolbar (12 actions including Explain) */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 shrink-0 mr-1">
                  {selectionWords > 0
                    ? `Selected: ${selectionWords}w`
                    : 'AI Tools (selection or draft):'}
                </span>
                {selectionWords > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      lastSelectionRef.current = { start: 0, end: 0 };
                      setSelectionWords(0);
                    }}
                    className="min-h-[34px] px-2 rounded-lg text-[11px] text-indigo-700 dark:text-indigo-300 underline shrink-0"
                  >
                    Clear
                  </button>
                )}
                {AI_QUICK_ACTIONS.map((act) => (
                  <button
                    key={act.id}
                    type="button"
                    disabled={aiLoading}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleRunQuickAI(act)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-xs text-zinc-700 dark:text-zinc-300 shrink-0 transition-colors"
                  >
                    {act.label}
                  </button>
                ))}
              </div>

              {/* Helpful First-Draft Hint (Never injects sample text) */}
              {!focusMode && showWriterHint && !content.trim() && chapters.length === 1 && !activeBranch && (
                <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs text-zinc-600 dark:text-zinc-400">
                  <span>
                    Tip: Start typing your chapter below—everything saves automatically offline. You can add Characters or an optional Story Guide from the menu anytime, with or without AI.
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowWriterHint(false)}
                    className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 shrink-0 px-2 py-1"
                  >
                    Hide
                  </button>
                </div>
              )}

              {/* Active What-If Branch Banner */}
              {activeBranch && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span>
                    Editing What-If Branch: <strong>{activeBranch.title}</strong> (Main chapter prose is untouched)
                  </span>
                  <div className="flex gap-2">
                    <button
                      onClick={() => handleApplyBranchToMain(activeBranch)}
                      className="px-3 py-1 rounded-lg bg-indigo-700 text-white font-medium"
                    >
                      Promote to Main Draft
                    </button>
                    <button
                      onClick={() => setActiveBranchId(null)}
                      className="px-3 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700"
                    >
                      Back to Main
                    </button>
                  </div>
                </div>
              )}

              {/* Main Prose Surface */}
              {previewMarkdown ? (
                <div
                  className={`min-h-[420px] p-5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 font-prose ${fontSizeClass(
                    fontSize
                  )} ${lineSpacingClass(lineSpacing)} text-zinc-900 dark:text-zinc-100`}
                >
                  {content.trim() ? (
                    renderSimpleMarkdown(content, paraSpacing)
                  ) : (
                    <p className="text-zinc-400">Nothing written yet.</p>
                  )}
                </div>
              ) : (
                <textarea
                  ref={textareaRef}
                  rows={focusMode ? 24 : 18}
                  value={activeBranch ? activeBranch.content : content}
                  onSelect={syncTextareaSelection}
                  onKeyUp={syncTextareaSelection}
                  onMouseUp={syncTextareaSelection}
                  onBlur={() => void flushPendingDraft()}
                  aria-label="Manuscript prose editor"
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
                      if (e.shiftKey) {
                        e.preventDefault();
                        handleRedo();
                      } else if (undoStack.length > 0) {
                        e.preventDefault();
                        handleUndo();
                      }
                    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y' && redoStack.length > 0) {
                      e.preventDefault();
                      handleRedo();
                    }
                  }}
                  onChange={(e) =>
                    activeBranch
                      ? handleUpdateBranchContent(activeBranch.id, e.target.value)
                      : pushUndoAndSetContent(e.target.value)
                  }
                  placeholder="Write your manuscript prose here... Highlight any text and click an AI Tool above to review suggestions safely."
                  className={`w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-4 sm:p-6 font-prose ${fontSizeClass(
                    fontSize
                  )} ${lineSpacingClass(
                    lineSpacing
                  )} text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500`}
                />
              )}

              {/* Word, Character & Daily Goal Stats Bar */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400 font-mono-tabular">
                  <div className="flex flex-wrap items-center gap-3">
                    <span>{currentWordCount.toLocaleString()} words</span>
                    <span>·</span>
                    <span>{currentCharCount.toLocaleString()} chars</span>
                    {chapterGoal > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          Ch. Goal {goalPct}% ({chapterGoal.toLocaleString()})
                        </span>
                      </>
                    )}
                    {project && onUpdateProject && (
                      <>
                        <span>·</span>
                        <button
                          type="button"
                          onClick={() => setShowDailyGoalEditor(!showDailyGoalEditor)}
                          className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          <Target className="w-3.5 h-3.5" />
                          Today: {todayWords.toLocaleString()} / {dailyGoal.toLocaleString()} ({dailyPct}%)
                        </button>
                      </>
                    )}
                  </div>
                  <span
                    role="status"
                    aria-live="polite"
                    className={savingStatus ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}
                  >
                    {savingStatus ? 'Saving to IndexedDB...' : 'Saved locally'}
                  </span>
                </div>

                {project && onUpdateProject && (
                  <div className="h-1 w-full rounded-full bg-zinc-100 dark:bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full bg-indigo-600 transition-all"
                      style={{ width: `${dailyPct}%` }}
                    />
                  </div>
                )}

                {showDailyGoalEditor && (
                  <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium text-zinc-700 dark:text-zinc-300">Daily Word Goal:</span>
                    {[300, 500, 1000].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => handleSetDailyGoal(preset)}
                        className={`px-2.5 py-1 rounded-lg border ${
                          dailyGoal === preset
                            ? 'bg-indigo-700 text-white border-indigo-700'
                            : 'bg-white dark:bg-zinc-900 border-zinc-300 dark:border-zinc-700'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
                    <input
                      type="number"
                      min={50}
                      value={customGoalInput}
                      onChange={(e) => setCustomGoalInput(e.target.value)}
                      placeholder="Custom..."
                      className="w-24 px-2 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const n = parseInt(customGoalInput, 10);
                        if (n > 0) handleSetDailyGoal(n);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
                    >
                      Set
                    </button>
                  </div>
                )}
              </div>

              {/* AI Non-Destructive Preview Drawer */}
              {aiPreview && (
                <div className="p-4 rounded-2xl border border-indigo-300 dark:border-indigo-800 bg-indigo-50/50 dark:bg-indigo-950/30 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-indigo-950 dark:text-indigo-200">
                      AI Suggestion Preview — {aiPreview.actionLabel}
                      {aiPreview.selectionRange ? ' (Selected Text)' : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      {aiLoading && (
                        <button
                          onClick={() => abortRef.current?.abort()}
                          className="px-2.5 py-1 rounded-lg bg-red-600 text-white text-xs flex items-center gap-1"
                        >
                          <Square className="w-3 h-3 fill-current" /> Stop
                        </button>
                      )}
                      <button
                        onClick={() => setAiPreview(null)}
                        className="p-1 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  {aiPreview.originalExcerpt && (
                    <div className="p-2.5 rounded-xl bg-white/70 dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-400 max-h-24 overflow-y-auto">
                      <span className="font-semibold text-zinc-800 dark:text-zinc-200">Selected Original: </span>
                      {aiPreview.originalExcerpt}
                    </div>
                  )}
                  {aiPreview.error ? (
                    <p className="text-xs text-red-600 dark:text-red-400">{aiPreview.error}</p>
                  ) : (
                    <div className="max-h-60 overflow-y-auto p-3 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-sm font-prose whitespace-pre-wrap">
                      {aiPreview.resultText || 'Generating...'}
                    </div>
                  )}
                  {!aiLoading && aiPreview.resultText && !aiPreview.error && (
                    <div className="flex flex-wrap justify-end gap-2">
                      <button
                        onClick={async () => {
                          const ok = await copyTextSafely(aiPreview.resultText);
                          if (ok) {
                            setCopiedPreview(true);
                            setTimeout(() => setCopiedPreview(false), 1800);
                          }
                        }}
                        className="min-h-[38px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs flex items-center gap-1"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        {copiedPreview ? 'Copied' : 'Copy'}
                      </button>
                      <button
                        onClick={() => setAiPreview(null)}
                        className="min-h-[38px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs"
                      >
                        Reject
                      </button>
                      {!aiPreview.isCritiqueOnly && (
                        <>
                          <button
                            onClick={handleSaveAIPreviewAsNewDraft}
                            className="min-h-[38px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1"
                          >
                            <FilePlus className="w-3.5 h-3.5" /> Save as New Draft
                          </button>
                          <button
                            onClick={handleSaveAIPreviewAsBranch}
                            className="min-h-[38px] px-3 py-1.5 rounded-xl border border-indigo-300 dark:border-indigo-700 text-xs font-medium text-indigo-800 dark:text-indigo-200"
                          >
                            Save as What-If Branch
                          </button>
                          <button
                            onClick={handleAcceptAIPreview}
                            className="min-h-[38px] px-4 py-1.5 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1"
                          >
                            <Check className="w-3.5 h-3.5" /> Accept & Apply (Snapshot Saved)
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* What-If Branches Panel */}
              {showBranches && (
                <div className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <h4 className="text-xs font-semibold">What-If Alternate Branches</h4>
                  <form onSubmit={handleCreateBranch} className="flex gap-2">
                    <input
                      type="text"
                      value={branchTitle}
                      onChange={(e) => setBranchTitle(e.target.value)}
                      placeholder="New branch title (e.g. Alternate Ending)..."
                      className="flex-1 min-h-[38px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 text-xs"
                    />
                    <button
                      type="submit"
                      className="min-h-[38px] px-3 rounded-lg bg-indigo-700 text-white text-xs font-medium"
                    >
                      Fork Chapter
                    </button>
                  </form>
                  <div className="space-y-1.5">
                    {(selectedChapter.branches || []).map((b) => (
                      <div
                        key={b.id}
                        className="p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-xs"
                      >
                        <div>
                          <span className="font-medium">{b.title}</span>
                          <span className="text-zinc-500 ml-2 font-mono-tabular">
                            {new Date(b.createdAt).toLocaleDateString()}
                          </span>
                        </div>
                        <button
                          onClick={() => setActiveBranchId(b.id)}
                          className="px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 font-medium"
                        >
                          Open Branch
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Revisions + Compare Drafts */}
              {(selectedChapter.revisions?.length || 0) > 0 && (
                <div className="pt-2">
                  <button
                    onClick={() => setShowHistory(!showHistory)}
                    className="text-xs text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1.5 font-medium"
                  >
                    <History className="w-3.5 h-3.5" />
                    {showHistory
                      ? 'Hide Revision Snapshots'
                      : `Revision Snapshots & Compare Drafts (${selectedChapter.revisions.length})`}
                  </button>

                  {showHistory && (
                    <div className="mt-3 p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                      <div className="space-y-2 max-h-48 overflow-y-auto">
                        {selectedChapter.revisions.map((rev) => (
                          <div
                            key={rev.id}
                            className="p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div>
                              <span className="font-medium">{new Date(rev.timestamp).toLocaleString()}</span>
                              <p className="text-zinc-500 text-[11px]">{rev.summary}</p>
                            </div>
                            <div className="flex gap-2">
                              <button
                                onClick={() =>
                                  setCompareSnapshotId(compareSnapshotId === rev.id ? null : rev.id)
                                }
                                className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 flex items-center gap-1"
                              >
                                <ArrowLeftRight className="w-3 h-3" />
                                {compareSnapshotId === rev.id ? 'Hide Diff' : 'Compare'}
                              </button>
                              {pendingRestoreRevisionId === rev.id ? (
                                <div className="flex items-center gap-1.5">
                                  <button
                                    onClick={async () => {
                                      await handleSaveRevision('Before restoring older snapshot');
                                      pushUndoAndSetContent(rev.content, true);
                                      setPendingRestoreRevisionId(null);
                                    }}
                                    className="px-2.5 py-1 rounded-lg bg-indigo-700 text-white font-medium"
                                  >
                                    Confirm Restore
                                  </button>
                                  <button
                                    onClick={() => setPendingRestoreRevisionId(null)}
                                    className="px-2 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button
                                  onClick={() => setPendingRestoreRevisionId(rev.id)}
                                  className="px-2.5 py-1 rounded-lg bg-indigo-700 text-white"
                                >
                                  Restore
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>

                      {compareSnapshot && (
                        <div className="border-t border-zinc-200 dark:border-zinc-800 pt-3">
                          <div className="text-xs font-semibold mb-2">
                            Diff: Snapshot ({new Date(compareSnapshot.timestamp).toLocaleTimeString()}) vs Current Draft
                          </div>
                          <div className="max-h-56 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 text-xs font-mono-tabular space-y-1">
                            {computeLineDiff(compareSnapshot.content, content).map((d, idx) => (
                              <div
                                key={idx}
                                className={
                                  d.type === 'added'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 px-1.5 rounded'
                                    : d.type === 'removed'
                                    ? 'bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200 px-1.5 rounded line-through'
                                    : 'text-zinc-500 px-1.5'
                                }
                              >
                                {d.type === 'added' ? '+ ' : d.type === 'removed' ? '- ' : '  '}
                                {d.line || ' '}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="text-center py-20 text-zinc-500">
              <FileText className="w-10 h-10 mx-auto mb-2 opacity-40" />
              <p className="text-sm">Select a chapter or click Add to start writing.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

