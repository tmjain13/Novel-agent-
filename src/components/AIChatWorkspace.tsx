import React, { useState, useRef, useEffect } from 'react';
import {
  Novel,
  AIMode,
  AIProviderId,
  Conversation,
  ChatMessage,
  Chapter,
} from '../types';
import { StorageService } from '../db/storage';
import { AIService } from '../services/aiService';
import { BuiltContext } from '../services/contextEngine';
import { PROVIDER_CATALOG } from '../services/ai/providerRegistry';
import { useOnlineStatus } from '../hooks/usePWA';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import { copyTextSafely } from '../utils/browserCapabilities';
import {
  Send,
  Square,
  Plus,
  Copy,
  Check,
  RotateCcw,
  FilePlus,
  ArrowDownToLine,
  Trash2,
  Key,
  SlidersHorizontal,
  ClipboardList,
  X,
  Pin,
  Edit2,
  Search,
} from 'lucide-react';

interface AIChatWorkspaceProps {
  project: Novel;
  chapters: Chapter[];
  activeChapterId?: string;
  builtContext: BuiltContext;
  onChaptersUpdated: (chapters: Chapter[]) => void;
  onOpenAIConnections: () => void;
  onOpenInspector: () => void;
}

const MODE_OPTIONS: { id: AIMode; label: string; hint: string }[] = [
  { id: 'planner', label: 'Planner', hint: 'Brainstorm, outlines, pacing, and worldbuilding' },
  { id: 'writer', label: 'Writer', hint: 'Draft scenes, continue chapters, or write dialogue' },
  { id: 'editor', label: 'Editor', hint: 'Critique structure, rhythm, clarity, and continuity' },
];

export const AIChatWorkspace: React.FC<AIChatWorkspaceProps> = ({
  project,
  chapters,
  activeChapterId,
  builtContext,
  onChaptersUpdated,
  onOpenAIConnections,
  onOpenInspector,
}) => {
  const isOnline = useOnlineStatus();
  const [conversations, setConversations] = useState<Conversation[]>(() =>
    StorageService.getConversations(project.id)
  );
  const [activeConvId, setActiveConvId] = useState<string>(() => conversations[0]?.id || '');
  const [mode, setMode] = useState<AIMode>('writer');
  const [prompt, setPrompt] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [convSearch, setConvSearch] = useState('');
  const [renamingConv, setRenamingConv] = useState(false);
  const [renameTitle, setRenameTitle] = useState('');

  // Manual mode state
  const [manualModeOpen, setManualModeOpen] = useState(false);
  const [generatedManualPrompt, setGeneratedManualPrompt] = useState('');
  const [manualResponseInput, setManualResponseInput] = useState('');
  const [manualCopied, setManualCopied] = useState(false);

  // Non-destructive chapter insert preview
  const [insertCandidate, setInsertCandidate] = useState<{
    text: string;
    targetChapterId: string;
    strategy: 'append' | 'replace';
  } | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const insertDialogRef = useRef<HTMLDivElement | null>(null);

  useDialogAccessibility(Boolean(insertCandidate), insertDialogRef, () => setInsertCandidate(null));

  useEffect(() => {
    const list = StorageService.getConversations(project.id);
    setConversations(list);
    setActiveConvId(list[0]?.id || '');
    setErrorMsg('');
    setStreamText('');
  }, [project.id]);

  const globalAI = StorageService.getGlobalAIState();
  const projectRoute = project.aiPreferences?.taskRouting?.[mode];
  const globalRoute = globalAI.taskRouting?.[mode];
  const resolvedProviderId: AIProviderId =
    projectRoute?.providerId ||
    project.aiPreferences?.defaultProviderId ||
    globalRoute?.providerId ||
    globalAI.defaultProviderId;
  const resolvedModel: string =
    projectRoute?.model ||
    (project.aiPreferences?.defaultProviderId === resolvedProviderId ? project.aiPreferences.defaultModel : undefined) ||
    globalRoute?.model ||
    globalAI.providers[resolvedProviderId]?.defaultModel ||
    PROVIDER_CATALOG[resolvedProviderId].defaultModel;

  const providerMeta = PROVIDER_CATALOG[resolvedProviderId];
  const sessionKey = StorageService.getProviderApiKey(resolvedProviderId);
  const canCallLiveAI =
    (isOnline || resolvedProviderId === 'ollama') &&
    (!providerMeta.requiresKey || Boolean(sessionKey)) &&
    Boolean(resolvedModel.trim());

  const activeConversation = conversations.find((c) => c.id === activeConvId) || null;

  const persistConversations = async (next: Conversation[]) => {
    setConversations(next);
    await StorageService.saveConversations(project.id, next);
  };

  const handleNewChat = async () => {
    const conv: Conversation = {
      id: `conv-${Date.now()}`,
      projectId: project.id,
      title: `New ${mode.charAt(0).toUpperCase() + mode.slice(1)} Chat`,
      mode,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = [conv, ...conversations];
    await persistConversations(next);
    setActiveConvId(conv.id);
    setErrorMsg('');
  };

  const handleDeleteConversation = async (id: string) => {
    const next = conversations.filter((c) => c.id !== id);
    await persistConversations(next);
    if (activeConvId === id) {
      setActiveConvId(next[0]?.id || '');
    }
  };

  const handleTogglePinConversation = async (id: string) => {
    const next = conversations.map((c) =>
      c.id === id ? { ...c, pinned: !c.pinned, updatedAt: Date.now() } : c
    );
    await persistConversations(next);
  };

  const handleSaveRenameConversation = async () => {
    if (!activeConversation || !renameTitle.trim()) {
      setRenamingConv(false);
      return;
    }
    const next = conversations.map((c) =>
      c.id === activeConversation.id
        ? { ...c, title: renameTitle.trim(), updatedAt: Date.now() }
        : c
    );
    await persistConversations(next);
    setRenamingConv(false);
  };

  const sortedFilteredConversations = [...conversations]
    .filter((c) => {
      if (!convSearch.trim()) return true;
      const q = convSearch.toLowerCase();
      return (
        c.title.toLowerCase().includes(q) ||
        c.messages.some((m) => m.content.toLowerCase().includes(q))
      );
    })
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

  const ensureConversation = async (firstPrompt: string): Promise<Conversation> => {
    if (activeConversation) return activeConversation;
    const conv: Conversation = {
      id: `conv-${Date.now()}`,
      projectId: project.id,
      title: firstPrompt.slice(0, 42) || 'Writing Session',
      mode,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = [conv, ...conversations];
    await persistConversations(next);
    setActiveConvId(conv.id);
    return conv;
  };

  const runPrompt = async (promptText: string, convOverride?: Conversation) => {
    const trimmed = promptText.trim();
    if (!trimmed || isStreaming) return;
    setErrorMsg('');

    const targetConv = convOverride || (await ensureConversation(trimmed));
    const userMsg: ChatMessage = {
      id: `msg-${Date.now()}-u`,
      role: 'user',
      content: trimmed,
      timestamp: Date.now(),
      mode,
      contextSummary: builtContext.includedLabels.join(' · ') || 'No context selected',
    };

    const withUser: Conversation = {
      ...targetConv,
      title: targetConv.messages.length === 0 ? trimmed.slice(0, 44) : targetConv.title,
      mode,
      messages: [...targetConv.messages, userMsg],
      updatedAt: Date.now(),
    };

    const updatedListAfterUser = conversations.some((c) => c.id === targetConv.id)
      ? conversations.map((c) => (c.id === targetConv.id ? withUser : c))
      : [withUser, ...conversations];
    await persistConversations(updatedListAfterUser);
    setPrompt('');

    if (!canCallLiveAI) {
      const manual = AIService.buildManualPromptFromContext(mode, trimmed, builtContext.text);
      setGeneratedManualPrompt(manual);
      setManualModeOpen(true);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsStreaming(true);
    setStreamText('');
    let streamedBuffer = '';

    try {
      const res = await AIService.runTask({
        providerId: resolvedProviderId,
        apiKey: sessionKey,
        baseUrl: globalAI.providers[resolvedProviderId]?.baseUrl,
        modelName: resolvedModel,
        mode,
        prompt: trimmed,
        contextText: builtContext.text,
        temperature: globalAI.temperature ?? 0.7,
        signal: controller.signal,
        onToken: (partial) => {
          streamedBuffer = partial;
          setStreamText(partial);
        },
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: mode,
        },
      });

      const assistantMsg: ChatMessage = {
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        content: res.text,
        timestamp: Date.now(),
        providerId: resolvedProviderId,
        model: resolvedModel,
        mode,
      };
      const withAssistant: Conversation = {
        ...withUser,
        messages: [...withUser.messages, assistantMsg],
        updatedAt: Date.now(),
      };
      await persistConversations(
        updatedListAfterUser.map((c) => (c.id === targetConv.id ? withAssistant : c))
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request failed.';
      setErrorMsg(msg);
      if (streamedBuffer.trim()) {
        const partialMsg: ChatMessage = {
          id: `msg-${Date.now()}-p`,
          role: 'assistant',
          content: `${streamedBuffer}\n\n[Generation stopped]`,
          timestamp: Date.now(),
          providerId: resolvedProviderId,
          model: resolvedModel,
          mode,
        };
        const withPartial: Conversation = {
          ...withUser,
          messages: [...withUser.messages, partialMsg],
          updatedAt: Date.now(),
        };
        await persistConversations(
          updatedListAfterUser.map((c) => (c.id === targetConv.id ? withPartial : c))
        );
      }
    } finally {
      setIsStreaming(false);
      setStreamText('');
      abortControllerRef.current = null;
    }
  };

  const handleStop = () => {
    abortControllerRef.current?.abort();
  };

  const handleRegenerate = async () => {
    if (!activeConversation || isStreaming) return;
    const lastUser = [...activeConversation.messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) return;
    await runPrompt(lastUser.content, activeConversation);
  };

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } else {
      setErrorMsg('Clipboard copy was blocked by this browser. Select the text manually to copy.');
    }
  };

  const handleSaveAsNewChapter = async (text: string) => {
    const nextNum = chapters.length + 1;
    const clean = text.trim();
    const newCh: Chapter = {
      id: `chap-${Date.now()}`,
      novelId: project.id,
      chapterNumber: nextNum,
      title: `Chapter ${nextNum} (Draft)`,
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
    const next = [...chapters, newCh];
    await StorageService.saveChapters(project.id, next);
    onChaptersUpdated(next);
    setErrorMsg('');
  };

  const handleConfirmInsertIntoChapter = async () => {
    if (!insertCandidate) return;
    const target = chapters.find((c) => c.id === insertCandidate.targetChapterId);
    if (!target) return;

    const snapshot = {
      id: `rev-${Date.now()}`,
      timestamp: Date.now(),
      content: target.content,
      summary: 'Before AI draft insertion',
    };
    const nextContent =
      insertCandidate.strategy === 'replace'
        ? insertCandidate.text.trim()
        : `${target.content.trim()}${target.content.trim() ? '\n\n' : ''}${insertCandidate.text.trim()}`;
    const wordCount = nextContent ? nextContent.split(/\s+/).length : 0;

    const next = chapters.map((ch) =>
      ch.id === target.id
        ? {
            ...ch,
            content: nextContent,
            wordCount,
            revisions: [snapshot, ...(ch.revisions || [])],
            updatedAt: Date.now(),
          }
        : ch
    );
    await StorageService.saveChapters(project.id, next);
    onChaptersUpdated(next);
    setInsertCandidate(null);
  };

  const handleImportManualResponse = async () => {
    const text = manualResponseInput.trim();
    if (!text) return;
    const conv = await ensureConversation('Manual External AI Prompt');
    const importedMsg: ChatMessage = {
      id: `msg-${Date.now()}-m`,
      role: 'assistant',
      content: text,
      timestamp: Date.now(),
      providerId: 'manual',
      model: 'External Paste',
      mode,
    };
    const updatedConv: Conversation = {
      ...conv,
      messages: [...conv.messages, importedMsg],
      updatedAt: Date.now(),
    };
    const nextList = conversations.some((c) => c.id === conv.id)
      ? conversations.map((c) => (c.id === conv.id ? updatedConv : c))
      : [updatedConv, ...conversations];
    await persistConversations(nextList);
    setManualResponseInput('');
    setManualModeOpen(false);
  };

  const quickStarters: Record<AIMode, string[]> = {
    planner: [
      'Outline the next 3 major turning points for this project.',
      'Suggest two unexpected plot complications fitting our story rules.',
    ],
    writer: [
      'Continue the active chapter naturally in the same voice and pacing.',
      'Draft an intense dialogue exchange between the main characters.',
    ],
    editor: [
      'Review the active chapter draft for pacing, clarity, and dialogue rhythm.',
      'Check for continuity issues against our Story Guide and Canon Facts.',
    ],
  };

  return (
    <div className="h-full min-h-0 flex flex-col max-w-4xl mx-auto w-full px-3 sm:px-6 py-4 gap-3">
      {/* Top Controls Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {renamingConv && activeConversation ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                autoFocus
                value={renameTitle}
                onChange={(e) => setRenameTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSaveRenameConversation();
                  if (e.key === 'Escape') setRenamingConv(false);
                }}
                className="min-h-[40px] w-48 bg-white dark:bg-zinc-900 border border-indigo-400 rounded-xl px-2.5 text-xs"
              />
              <button
                onClick={handleSaveRenameConversation}
                aria-label="Save conversation name"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-emerald-600 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <Check className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <select
              aria-label="Select conversation"
              value={activeConvId}
              onChange={(e) => setActiveConvId(e.target.value)}
              className="min-h-[40px] max-w-[180px] sm:max-w-[240px] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate"
            >
              {sortedFilteredConversations.length === 0 ? (
                <option value="">{conversations.length === 0 ? 'New Chat' : 'No matching chat'}</option>
              ) : (
                sortedFilteredConversations.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.pinned ? '★ ' : ''}
                    {c.title}
                  </option>
                ))
              )}
            </select>
          )}
          <button
            onClick={handleNewChat}
            title="New Conversation"
            className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-medium flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> New
          </button>
          {activeConversation && (
            <>
              <button
                onClick={() => {
                  setRenameTitle(activeConversation.title);
                  setRenamingConv(true);
                }}
                title="Rename Conversation"
                aria-label="Rename Conversation"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <Edit2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => handleTogglePinConversation(activeConversation.id)}
                title={activeConversation.pinned ? 'Unpin Conversation' : 'Pin Conversation'}
                aria-label="Pin Conversation"
                className={`min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                  activeConversation.pinned ? 'text-indigo-600 dark:text-indigo-400' : 'text-zinc-500'
                }`}
              >
                <Pin className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => handleDeleteConversation(activeConversation.id)}
                title="Delete Conversation"
                aria-label="Delete Conversation"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-zinc-400 hover:text-red-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}
          {conversations.length > 1 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-3" />
              <input
                type="text"
                value={convSearch}
                onChange={(e) => setConvSearch(e.target.value)}
                placeholder="Search chats..."
                className="min-h-[38px] w-32 sm:w-40 pl-7 pr-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs"
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={onOpenInspector}
            className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5 lg:hidden"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Context (~{builtContext.approxTokens})
          </button>
          <button
            onClick={() => {
              const p = AIService.buildManualPromptFromContext(mode, prompt || '[Write your instruction here]', builtContext.text);
              setGeneratedManualPrompt(p);
              setManualModeOpen(!manualModeOpen);
            }}
            className={`min-h-[40px] px-3 rounded-xl border text-xs font-medium flex items-center gap-1.5 ${
              manualModeOpen
                ? 'bg-indigo-50 dark:bg-indigo-950/60 border-indigo-400 text-indigo-800 dark:text-indigo-200'
                : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300'
            }`}
          >
            <ClipboardList className="w-3.5 h-3.5" /> Manual Mode
          </button>
          <button
            onClick={onOpenAIConnections}
            className="min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-medium flex items-center gap-1.5"
          >
            <Key className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            <span className="hidden sm:inline">{providerMeta.shortName}</span>
          </button>
        </div>
      </div>

      {/* Mode Segmented Bar */}
      <div className="grid grid-cols-3 gap-2 shrink-0">
        {MODE_OPTIONS.map((opt) => {
          const active = mode === opt.id;
          return (
            <button
              key={opt.id}
              onClick={() => setMode(opt.id)}
              className={`min-h-[44px] px-3 py-2 rounded-xl border text-left transition-colors ${
                active
                  ? 'bg-indigo-700 text-white border-indigo-700'
                  : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800'
              }`}
            >
              <div className="text-xs sm:text-sm font-semibold">{opt.label}</div>
              <div className={`text-[11px] truncate hidden sm:block ${active ? 'text-indigo-100' : 'text-zinc-500 dark:text-zinc-400'}`}>
                {opt.hint}
              </div>
            </button>
          );
        })}
      </div>

      {/* Optional Manual Mode Drawer */}
      {manualModeOpen && (
        <div className="rounded-2xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/30 p-4 space-y-3 shrink-0">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-indigo-950 dark:text-indigo-200">
              Manual Prompt & External Response Importer (Works Offline / Without API Key)
            </h3>
            <button
              onClick={() => setManualModeOpen(false)}
              className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            >
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-zinc-700 dark:text-zinc-300 font-medium">1. Copy Structured Prompt</span>
                <button
                  onClick={async () => {
                    const txt = AIService.buildManualPromptFromContext(
                      mode,
                      prompt.trim() || '[Enter your prompt]',
                      builtContext.text
                    );
                    setGeneratedManualPrompt(txt);
                    const ok = await copyTextSafely(txt);
                    if (ok) {
                      setManualCopied(true);
                      setTimeout(() => setManualCopied(false), 1800);
                    }
                  }}
                  className="text-xs font-medium text-indigo-700 dark:text-indigo-300 flex items-center gap-1"
                >
                  {manualCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {manualCopied ? 'Copied' : 'Build & Copy'}
                </button>
              </div>
              <textarea
                rows={4}
                readOnly
                value={generatedManualPrompt}
                className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 text-xs font-mono-tabular"
              />
            </div>
            <div className="space-y-2">
              <span className="text-xs text-zinc-700 dark:text-zinc-300 font-medium block">
                2. Paste External AI Response
              </span>
              <textarea
                rows={4}
                value={manualResponseInput}
                onChange={(e) => setManualResponseInput(e.target.value)}
                placeholder="Paste output from ChatGPT, Claude, Gemini web, or local tools..."
                className="w-full bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 text-xs"
              />
              <div className="flex justify-end">
                <button
                  onClick={handleImportManualResponse}
                  disabled={!manualResponseInput.trim()}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg bg-indigo-700 text-white text-xs font-medium disabled:opacity-50"
                >
                  Import into Chat
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Messages Feed */}
      <div className="flex-1 min-h-0 overflow-y-auto space-y-4 pr-1">
        {(!activeConversation || activeConversation.messages.length === 0) && !isStreaming ? (
          <div className="py-8 px-4 text-center space-y-4">
            <h3 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              {project.title} — {mode.charAt(0).toUpperCase() + mode.slice(1)} Workspace
            </h3>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 max-w-lg mx-auto">
              Ask questions, plan scenes, draft prose, or request editorial feedback. Only selected items from this project are included.
            </p>
            {!canCallLiveAI && (
              <div className="max-w-lg mx-auto p-3.5 rounded-2xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-left text-xs space-y-2">
                <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                  No AI key connected yet — you still have full control:
                </div>
                <div className="text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  Use <strong>Manual Mode</strong> to copy a structured prompt and paste replies from any external AI, or connect your own session API key in <strong>AI Connections</strong>.
                </div>
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      const p = AIService.buildManualPromptFromContext(mode, prompt || '[Write your instruction here]', builtContext.text);
                      setGeneratedManualPrompt(p);
                      setManualModeOpen(true);
                    }}
                    className="min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 font-medium text-zinc-800 dark:text-zinc-200"
                  >
                    Open Manual Mode
                  </button>
                  <button
                    type="button"
                    onClick={onOpenAIConnections}
                    className="min-h-[38px] px-3 rounded-xl bg-indigo-700 text-white font-medium"
                  >
                    Connect AI Key
                  </button>
                </div>
              </div>
            )}
            <div className="flex flex-wrap justify-center gap-2 pt-2">
              {quickStarters[mode].map((q) => (
                <button
                  key={q}
                  onClick={() => setPrompt(q)}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-xs text-zinc-700 dark:text-zinc-300 text-left max-w-xs"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {activeConversation?.messages.map((msg) => (
              <div
                key={msg.id}
                className={`rounded-2xl p-4 sm:p-5 border ${
                  msg.role === 'user'
                    ? 'bg-zinc-100/80 dark:bg-zinc-800/60 border-zinc-200 dark:border-zinc-700 ml-4 sm:ml-12'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 mr-0 sm:mr-6'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300">
                    {msg.role === 'user'
                      ? `You · ${msg.mode || mode}`
                      : `${msg.providerId === 'manual' ? 'Manual Import' : msg.model || 'AI Response'} · ${msg.mode || mode}`}
                  </span>
                  <span className="font-mono-tabular">
                    {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>

                <div
                  className={`whitespace-pre-wrap leading-relaxed text-zinc-900 dark:text-zinc-100 ${
                    msg.role === 'assistant' && msg.mode === 'writer' ? 'font-prose text-base' : 'text-sm sm:text-base'
                  }`}
                >
                  {msg.content}
                </div>

                {msg.role === 'assistant' && (
                  <div className="flex flex-wrap items-center gap-2 mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800">
                    <button
                      onClick={() => handleCopy(msg.id, msg.content)}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                    >
                      {copiedId === msg.id ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      Copy
                    </button>

                    {chapters.length > 0 && (
                      <button
                        onClick={() =>
                          setInsertCandidate({
                            text: msg.content,
                            targetChapterId: activeChapterId || chapters[0].id,
                            strategy: 'append',
                          })
                        }
                        className="min-h-[36px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                      >
                        <ArrowDownToLine className="w-3.5 h-3.5" /> Insert into Chapter
                      </button>
                    )}

                    <button
                      onClick={() => handleSaveAsNewChapter(msg.content)}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1"
                    >
                      <FilePlus className="w-3.5 h-3.5" /> Save as New Chapter
                    </button>

                    <button
                      onClick={handleRegenerate}
                      disabled={isStreaming}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 flex items-center gap-1 ml-auto"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Regenerate
                    </button>
                  </div>
                )}
              </div>
            ))}

            {isStreaming && (
              <div className="rounded-2xl p-4 sm:p-5 border border-indigo-200 dark:border-indigo-900 bg-white dark:bg-zinc-900 mr-0 sm:mr-6">
                <div className="flex items-center justify-between mb-2 text-xs text-indigo-700 dark:text-indigo-400 font-medium">
                  <span>Generating with {resolvedModel}...</span>
                  <button
                    onClick={handleStop}
                    className="px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 flex items-center gap-1"
                  >
                    <Square className="w-3 h-3 fill-current" /> Stop
                  </button>
                </div>
                <div className="whitespace-pre-wrap text-base font-prose leading-relaxed text-zinc-900 dark:text-zinc-100">
                  {streamText || 'Waiting for response stream...'}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {errorMsg && (
        <div className="px-4 py-2.5 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-800 dark:text-red-200 shrink-0">
          {errorMsg}
        </div>
      )}

      {/* Composer — Frosted Ice Glass */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          runPrompt(prompt);
        }}
        className="relative overflow-hidden rounded-2xl border border-[#8EDCFF]/60 dark:border-[#4DA9D8]/40 bg-gradient-to-br from-[#EAF8FF]/95 via-[#D3EEFF]/85 to-[#BCE4FF]/75 dark:from-[#123B58]/95 dark:via-[#1A4F75]/90 dark:to-[#0D2A40]/95 backdrop-blur-md [-webkit-backdrop-filter:blur(10px)] p-3.5 shadow-[0_8px_32px_0_rgba(18,59,88,0.18)] dark:shadow-[0_8px_32px_0_rgba(0,0,0,0.5)] ring-1 ring-white/70 dark:ring-white/10 space-y-2 shrink-0"
      >
        {/* Soft Glowing Icy-Blue Orb */}
        <div className="absolute -top-10 -left-10 w-32 h-32 rounded-full bg-[#8EDCFF]/45 dark:bg-[#4DA9D8]/30 blur-2xl pointer-events-none" />

        {/* Crystalline Ice Cracks SVG Overlay */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none opacity-30 dark:opacity-40 text-[#8EDCFF] dark:text-[#EAF8FF]"
          xmlns="http://www.w3.org/2000/svg"
          preserveAspectRatio="none"
          viewBox="0 0 100 100"
        >
          <path d="M0,0 L14,6 L4,16 Z M0,0 L8,2 L2,10 Z" fill="currentColor" opacity="0.6" />
          <path d="M100,0 L86,6 L96,16 Z M100,0 L92,2 L98,10 Z" fill="currentColor" opacity="0.6" />
          <path d="M0,100 L14,94 L4,84 Z M0,100 L8,98 L2,90 Z" fill="currentColor" opacity="0.6" />
          <path d="M100,100 L86,94 L96,84 Z M100,100 L92,98 L98,90 Z" fill="currentColor" opacity="0.6" />
          <line x1="0" y1="0" x2="18" y2="18" stroke="currentColor" strokeWidth="0.4" />
          <line x1="18" y1="18" x2="28" y2="14" stroke="currentColor" strokeWidth="0.3" />
          <line x1="100" y1="0" x2="82" y2="18" stroke="currentColor" strokeWidth="0.4" />
          <line x1="0" y1="100" x2="16" y2="84" stroke="currentColor" strokeWidth="0.4" />
          <line x1="100" y1="100" x2="84" y2="84" stroke="currentColor" strokeWidth="0.4" />
        </svg>

        {/* Floating Snow Particles (12 particles) */}
        <div className="absolute inset-0 pointer-events-none overflow-hidden">
          {[
            { top: '15%', left: '8%', delay: '0s', duration: '3.5s', size: '2px' },
            { top: '25%', left: '22%', delay: '0.8s', duration: '4.2s', size: '1.5px' },
            { top: '10%', left: '45%', delay: '1.2s', duration: '3.8s', size: '2px' },
            { top: '30%', left: '68%', delay: '0.3s', duration: '4.5s', size: '1px' },
            { top: '20%', left: '88%', delay: '1.5s', duration: '3.6s', size: '2px' },
            { top: '70%', left: '12%', delay: '0.5s', duration: '4.0s', size: '1.5px' },
            { top: '80%', left: '35%', delay: '1.8s', duration: '3.9s', size: '2px' },
            { top: '75%', left: '58%', delay: '0.9s', duration: '4.3s', size: '1px' },
            { top: '85%', left: '82%', delay: '0.2s', duration: '3.7s', size: '2px' },
            { top: '45%', left: '50%', delay: '1.1s', duration: '4.1s', size: '1.5px' },
            { top: '55%', left: '18%', delay: '0.7s', duration: '3.8s', size: '1px' },
            { top: '50%', left: '92%', delay: '1.4s', duration: '4.4s', size: '2px' },
          ].map((p, idx) => (
            <div
              key={idx}
              className="absolute rounded-full bg-white/95 dark:bg-[#8EDCFF]/95 shadow-[0_0_4px_rgba(255,255,255,0.9)] animate-snow"
              style={{
                top: p.top,
                left: p.left,
                width: p.size,
                height: p.size,
                animationDelay: p.delay,
                animationDuration: p.duration,
              }}
            />
          ))}
        </div>

        {/* Mini Ice Mascot / Crystal Sparkle */}
        <div className="absolute right-3 bottom-2.5 pointer-events-none select-none opacity-70 dark:opacity-85 flex items-center gap-1 text-[10px] text-[#123B58] dark:text-[#8EDCFF] font-semibold z-10">
          <span className="animate-spin text-xs">❄</span>
          <span className="hidden sm:inline">IceGlass AI</span>
        </div>

        {/* Honest pre-send context & route disclosure */}
        <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[#123B58]/90 dark:text-[#8EDCFF]/90 font-medium">
          <span className="truncate">
            {canCallLiveAI
              ? `${providerMeta.shortName} · ${resolvedModel} · Project: ${project.title} · ~${builtContext.approxTokens} tokens`
              : `Manual Mode (${!isOnline && resolvedProviderId !== 'ollama' ? 'Offline' : 'No key loaded for ' + providerMeta.shortName})`}
          </span>
          <button
            type="button"
            onClick={onOpenAIConnections}
            className="text-[#123B58] dark:text-[#EAF8FF] hover:underline shrink-0 font-semibold"
          >
            {canCallLiveAI ? 'Switch model' : 'Connect AI key'}
          </button>
        </div>

        <div className="relative z-10 flex items-end gap-2">
          <textarea
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                runPrompt(prompt);
              }
            }}
            placeholder={`Ask ${mode} mode about "${project.title}"... (Shift+Enter for new line)`}
            className="flex-1 bg-white/50 dark:bg-black/35 border border-white/70 dark:border-white/15 rounded-xl resize-none text-base text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-500 dark:placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-[#4DA9D8] px-3 py-2 shadow-inner"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={handleStop}
              aria-label="Stop generation"
              className="min-h-[44px] min-w-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-medium flex items-center gap-1.5 shrink-0 shadow-md"
            >
              <Square className="w-4 h-4 fill-current" /> Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!prompt.trim()}
              className="min-h-[44px] px-4 rounded-xl bg-gradient-to-r from-[#123B58] to-[#2B6D9E] hover:from-[#0D2A40] hover:to-[#123B58] disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0 shadow-[0_4px_12px_rgba(18,59,88,0.3)]"
            >
              <Send className="w-4 h-4" />
              <span>{canCallLiveAI ? 'Send' : 'Prompt'}</span>
            </button>
          )}
        </div>
      </form>

      {/* Non-Destructive Insert Preview Modal */}
      {insertCandidate && (
        <div
          ref={insertDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Review before inserting into manuscript"
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl max-w-xl w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                Review Before Inserting into Manuscript
              </h3>
              <button
                onClick={() => setInsertCandidate(null)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              AI suggestions never overwrite your manuscript automatically. A revision snapshot of the current chapter will be saved before applying.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">Target Chapter</label>
                <select
                  value={insertCandidate.targetChapterId}
                  onChange={(e) =>
                    setInsertCandidate({ ...insertCandidate, targetChapterId: e.target.value })
                  }
                  className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                >
                  {chapters.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      Ch. {ch.chapterNumber}: {ch.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Insert Mode</label>
                <select
                  value={insertCandidate.strategy}
                  onChange={(e) =>
                    setInsertCandidate({
                      ...insertCandidate,
                      strategy: e.target.value as 'append' | 'replace',
                    })
                  }
                  className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                >
                  <option value="append">Append to end of chapter</option>
                  <option value="replace">Replace chapter draft (snapshot saved)</option>
                </select>
              </div>
            </div>
            <div className="max-h-48 overflow-y-auto p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs whitespace-pre-wrap font-prose">
              {insertCandidate.text}
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setInsertCandidate(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmInsertIntoChapter}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium"
              >
                Apply to Chapter
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
