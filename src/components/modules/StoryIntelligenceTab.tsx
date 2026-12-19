import React, { useState } from 'react';
import {
  Novel,
  Chapter,
  CanonFact,
  PlotThread,
  StyleProfile,
  Character,
  StoryBible,
  AIProviderId,
  TimelineEvent,
  WorldBuildingItem,
} from '../../types';
import { StorageService } from '../../db/storage';
import { AIService } from '../../services/aiService';
import { PROVIDER_CATALOG } from '../../services/ai/providerRegistry';
import {
  Brain,
  Lock,
  Unlock,
  Plus,
  Trash2,
  GitBranch,
  Feather,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  Check,
  ShieldCheck,
  Users,
} from 'lucide-react';

interface StoryIntelligenceTabProps {
  project: Novel;
  chapters: Chapter[];
  characters: Character[];
  guide: StoryBible;
  timeline?: TimelineEvent[];
  world?: WorldBuildingItem[];
  canonFacts: CanonFact[];
  plotThreads: PlotThread[];
  styleProfile: StyleProfile;
  onChaptersUpdated: (chapters: Chapter[]) => void;
  onCharactersUpdated?: (characters: Character[]) => void;
  onGuideUpdated?: (guide: StoryBible) => void;
  onCanonUpdated: (facts: CanonFact[]) => void;
  onPlotThreadsUpdated: (threads: PlotThread[]) => void;
  onStyleProfileUpdated: (profile: StyleProfile) => void;
  onOpenAIConnections: () => void;
}

export interface ContinuityFinding {
  id: string;
  category: string;
  problem: string;
  sourceChapter: string;
  passage?: string;
  severity: 'Potential' | 'Confirmed Error';
  resolution: string;
  resolved?: boolean;
  canonFactId?: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findWordBoundaryMatches(text: string, term: string): string[] {
  const clean = term.trim();
  if (!clean) return [];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(clean)}(?![\\p{L}\\p{N}_])`, 'giu');
  return text.match(pattern) || [];
}

export function runDeterministicContinuityScan(params: {
  chapters: Chapter[];
  characters: Character[];
  canonFacts: CanonFact[];
  plotThreads: PlotThread[];
  timeline?: TimelineEvent[];
  dismissedIds?: string[];
}): ContinuityFinding[] {
  const { chapters, characters, canonFacts, plotThreads, timeline = [], dismissedIds = [] } = params;
  const dismissedSet = new Set(dismissedIds);
  const findings: ContinuityFinding[] = [];
  const lockedChars = characters.filter((c) => c.canonLocked);
  const seenParagraphs = new Map<string, { chapterLabel: string }>();
  let repeatCount = 0;

  chapters.forEach((ch) => {
    const chLabel = `Ch. ${ch.chapterNumber}: ${ch.title}`;
    if (!ch.content.trim()) {
      findings.push({
        id: `find-empty-${ch.id}`,
        category: 'Manuscript Completeness',
        problem: 'Chapter has no written prose yet.',
        sourceChapter: chLabel,
        severity: 'Potential',
        resolution: 'Draft prose or mark chapter status as Outline.',
      });
    } else {
      // Repeated paragraph detection (intra-chapter & cross-chapter for paragraphs >= 40 chars and >= 6 words)
      const paragraphs = ch.content.split(/\n{2,}/);
      paragraphs.forEach((rawPara) => {
        const normalized = rawPara.replace(/\s+/g, ' ').trim();
        const wordCount = normalized.split(/\s+/).length;
        if (normalized.length < 40 || wordCount < 6) return;
        const key = normalized.toLowerCase();
        const prior = seenParagraphs.get(key);
        if (prior) {
          repeatCount += 1;
          findings.push({
            id: `find-repeat-${ch.id}-${repeatCount}`,
            category: 'Repeated Paragraph',
            problem:
              prior.chapterLabel === chLabel
                ? 'Duplicate paragraph appears more than once in this chapter.'
                : `Paragraph repeats verbatim from ${prior.chapterLabel}.`,
            sourceChapter: chLabel,
            passage: normalized.slice(0, 140),
            severity: 'Potential',
            resolution: 'Verify if repetition is intentional or remove the duplicate passage.',
          });
        } else {
          seenParagraphs.set(key, { chapterLabel: chLabel });
        }
      });
    }

    lockedChars.forEach((char) => {
      const cleanName = char.name.trim();
      if (cleanName.length <= 2) return;
      const matches = findWordBoundaryMatches(ch.content, cleanName);
      if (matches.length > 0 && matches.some((m) => m !== cleanName)) {
        const mismatched = matches.find((m) => m !== cleanName) || cleanName;
        const idx = ch.content.indexOf(mismatched);
        findings.push({
          id: `find-cap-${ch.id}-${char.id}`,
          category: 'Character Name Consistency',
          problem: `Locked character "${cleanName}" appears with differing capitalization ("${mismatched}").`,
          sourceChapter: chLabel,
          passage: idx >= 0 ? ch.content.slice(Math.max(0, idx - 25), idx + cleanName.length + 35) : undefined,
          severity: 'Confirmed Error',
          resolution: `Standardize capitalization to "${cleanName}".`,
        });
      }
      if (char.status === 'Deceased' && matches.length > 0 && char.firstAppearance !== chLabel) {
        findings.push({
          id: `find-status-${ch.id}-${char.id}`,
          category: 'Character Status',
          problem: `Character "${cleanName}" is marked Deceased; verify whether this mention is a flashback or continuity error.`,
          sourceChapter: chLabel,
          severity: 'Potential',
          resolution: 'Clarify flashback context or update character status.',
        });
      }
    });

    canonFacts
      .filter((f) => f.locked)
      .forEach((fact) => {
        if (fact.approvedExceptions?.includes(ch.id)) return;
        const keywords = (fact.statement.match(/[\p{L}\p{N}]{5,}/gu) || []).map((w) => w.toLowerCase());
        const hit = keywords.find((kw) => {
          const negPattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:not|never)\\s+${escapeRegExp(kw)}(?![\\p{L}\\p{N}_])`, 'iu');
          return negPattern.test(ch.content);
        });
        if (hit) {
          const idx = ch.content.toLowerCase().indexOf(hit);
          findings.push({
            id: `find-canon-${ch.id}-${fact.id}`,
            category: fact.category,
            problem: `Potential conflict with locked canon fact "${fact.statement}" (negation near "${hit}").`,
            sourceChapter: chLabel,
            passage: idx >= 0 ? ch.content.slice(Math.max(0, idx - 40), idx + 60) : undefined,
            severity: 'Potential',
            resolution: 'Verify chapter prose or Approve Canon Exception.',
            canonFactId: fact.id,
          });
        }
      });
  });

  // Timeline consistency checks
  if (timeline.length > 0) {
    const orderMap = new Map<number, TimelineEvent[]>();
    timeline.forEach((ev) => {
      if (!Number.isFinite(ev.chronologyOrder) || ev.chronologyOrder <= 0) {
        findings.push({
          id: `find-time-order-${ev.id}`,
          category: 'Timeline Consistency',
          problem: `Timeline event "${ev.title}" has an invalid chronology order (${ev.chronologyOrder}).`,
          sourceChapter: ev.actOrPhase || 'Timeline',
          severity: 'Confirmed Error',
          resolution: 'Assign a positive sequence number to preserve chronological ordering.',
        });
      } else {
        const list = orderMap.get(ev.chronologyOrder) || [];
        list.push(ev);
        orderMap.set(ev.chronologyOrder, list);
      }

      if (characters.length > 0 && Array.isArray(ev.charactersInvolved)) {
        ev.charactersInvolved.forEach((name) => {
          const trimmed = name.trim();
          if (!trimmed) return;
          const matched = characters.find(
            (c) => c.name.toLowerCase() === trimmed.toLowerCase()
          );
          if (!matched) {
            findings.push({
              id: `find-time-char-missing-${ev.id}-${trimmed}`,
              category: 'Timeline Consistency',
              problem: `Timeline event "${ev.title}" references "${trimmed}", who is not in the project cast list.`,
              sourceChapter: `Timeline #${ev.chronologyOrder}`,
              severity: 'Potential',
              resolution: 'Add the character to Characters or fix the spelling in Timeline.',
            });
          } else if (matched.status === 'Deceased') {
            findings.push({
              id: `find-time-char-deceased-${ev.id}-${matched.id}`,
              category: 'Timeline Consistency',
              problem: `Timeline event "${ev.title}" involves "${matched.name}", whose cast status is Deceased.`,
              sourceChapter: `Timeline #${ev.chronologyOrder}`,
              severity: 'Potential',
              resolution: 'Confirm this timeline event precedes their death or is a flashback.',
            });
          }
        });
      }
    });

    orderMap.forEach((eventsAtOrder, orderNum) => {
      if (eventsAtOrder.length > 1) {
        findings.push({
          id: `find-time-dup-${orderNum}`,
          category: 'Timeline Consistency',
          problem: `${eventsAtOrder.length} timeline events share sequence #${orderNum}: ${eventsAtOrder.map((e) => e.title).join(', ')}.`,
          sourceChapter: 'Timeline',
          severity: 'Potential',
          resolution: 'Assign distinct chronology numbers if these events occur sequentially.',
        });
      }
    });
  }

  const openThreads = plotThreads.filter((t) => t.status !== 'resolved');
  if (openThreads.length > 0) {
    findings.push({
      id: 'find-threads-open',
      category: 'Unresolved Threads',
      problem: `${openThreads.length} plot thread(s) remain open/developing: ${openThreads.map((t) => t.title).join(', ')}.`,
      sourceChapter: 'Project-wide',
      severity: 'Potential',
      resolution: 'Ensure planned payoffs before final chapter.',
    });
  }

  return findings.filter((f) => !dismissedSet.has(f.id));
}

function parseAIContinuityFindings(raw: string): ContinuityFinding[] {
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        return parsed.map((item, i) => ({
          id: `ai-find-${Date.now()}-${i}`,
          category: String(item.category || 'Continuity'),
          problem: String(item.problem || item.issue || 'Potential issue detected'),
          sourceChapter: String(item.sourceChapter || item.chapter || 'Unspecified'),
          passage: item.passage ? String(item.passage) : undefined,
          severity: item.severity === 'Confirmed Error' ? 'Confirmed Error' : 'Potential',
          resolution: String(item.resolution || item.suggestion || 'Review manually.'),
        }));
      }
    } catch {
      // fall through
    }
  }
  return raw
    .split(/\n+/)
    .map((l) => l.trim().replace(/^[-*•\d.]+\s*/, ''))
    .filter((l) => l.length > 10)
    .map((line, i) => ({
      id: `ai-line-${Date.now()}-${i}`,
      category: 'AI Audit Finding',
      problem: line,
      sourceChapter: 'See description',
      severity: /contradict|impossible|error|wrong/i.test(line) ? 'Confirmed Error' : 'Potential',
      resolution: 'Inspect referenced scene and reconcile with Story Guide.',
    }));
}

export const StoryIntelligenceTab: React.FC<StoryIntelligenceTabProps> = ({
  project,
  chapters,
  characters,
  guide,
  timeline = [],
  canonFacts,
  plotThreads,
  styleProfile,
  onChaptersUpdated,
  onCharactersUpdated,
  onGuideUpdated,
  onCanonUpdated,
  onPlotThreadsUpdated,
  onStyleProfileUpdated,
  onOpenAIConnections,
}) => {
  const [subtab, setSubtab] = useState<'canon' | 'memory' | 'cast' | 'threads' | 'style'>('canon');

  // Canon state
  const [factCategory, setFactCategory] = useState<CanonFact['category']>('Fact');
  const [factStatement, setFactStatement] = useState('');
  const [findings, setFindings] = useState<ContinuityFinding[]>([]);
  const [auditRan, setAuditRan] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [checkingContinuity, setCheckingContinuity] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);

  // Plot thread state
  const [threadTitle, setThreadTitle] = useState('');
  const [threadType, setThreadType] = useState<PlotThread['type']>('mystery');
  const [threadStatus, setThreadStatus] = useState<PlotThread['status']>('open');
  const [threadDesc, setThreadDesc] = useState('');
  const [onlyUnresolvedMysteries, setOnlyUnresolvedMysteries] = useState(false);
  const [suggestingThreads, setSuggestingThreads] = useState(false);
  const [suggestedThreads, setSuggestedThreads] = useState<Omit<PlotThread, 'id' | 'projectId'>[]>([]);

  // Style profile draft
  const [styleDraft, setStyleDraft] = useState<StyleProfile>(styleProfile);
  const [analyzingStyle, setAnalyzingStyle] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);

  // Memory summary preview
  const [summarizingId, setSummarizingId] = useState<string | null>(null);
  const [summaryPreview, setSummaryPreview] = useState<{ chapterId: string; summary: string } | null>(null);

  // Cast development & relationship tracking
  const [castReviewLoading, setCastReviewLoading] = useState(false);
  const [castReviewOutput, setCastReviewOutput] = useState('');
  const [castReviewError, setCastReviewError] = useState('');

  const resolveAI = (task: 'continuity' | 'editor') => {
    const g = StorageService.getGlobalAIState();
    const pr = project.aiPreferences?.taskRouting?.[task];
    const gr = g.taskRouting?.[task];
    const pid: AIProviderId =
      pr?.providerId || project.aiPreferences?.defaultProviderId || gr?.providerId || g.defaultProviderId;
    const model =
      pr?.model ||
      gr?.model ||
      g.providers[pid]?.defaultModel ||
      PROVIDER_CATALOG[pid].defaultModel;
    const key = StorageService.getProviderApiKey(pid);
    return { pid, model, key, baseUrl: g.providers[pid]?.baseUrl };
  };

  // --- Canon & Continuity ---
  const handleAddFact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!factStatement.trim()) return;
    const fact: CanonFact = {
      id: `canon-${Date.now()}`,
      projectId: project.id,
      category: factCategory,
      statement: factStatement.trim(),
      locked: true,
      createdAt: Date.now(),
    };
    const next = [fact, ...canonFacts];
    await StorageService.saveCanonFacts(project.id, next);
    onCanonUpdated(next);
    setFactStatement('');
  };

  const toggleLock = async (id: string) => {
    const next = canonFacts.map((f) => (f.id === id ? { ...f, locked: !f.locked } : f));
    await StorageService.saveCanonFacts(project.id, next);
    onCanonUpdated(next);
  };

  const handleApproveException = async (factId: string, findingId: string, chapterLabel: string) => {
    const matchingChapter = chapters.find((ch) => `Ch. ${ch.chapterNumber}: ${ch.title}` === chapterLabel);
    const exceptionToken = matchingChapter?.id || chapterLabel;
    const next = canonFacts.map((f) =>
      f.id === factId
        ? {
            ...f,
            approvedExceptions: Array.from(new Set([...(f.approvedExceptions || []), exceptionToken])),
          }
        : f
    );
    await StorageService.saveCanonFacts(project.id, next);
    onCanonUpdated(next);
    setFindings((prev) => prev.map((fn) => (fn.id === findingId ? { ...fn, resolved: true } : fn)));
  };

  const deleteFact = async (id: string) => {
    const next = canonFacts.filter((f) => f.id !== id);
    await StorageService.saveCanonFacts(project.id, next);
    onCanonUpdated(next);
  };

  const dismissedIds = guide.dismissedContinuityIds || [];

  const handleDismissFinding = async (findingId: string) => {
    const nextIds = Array.from(new Set([...dismissedIds, findingId]));
    const nextGuide: StoryBible = { ...guide, dismissedContinuityIds: nextIds };
    await StorageService.saveStoryBible(nextGuide);
    onGuideUpdated?.(nextGuide);
    setFindings((prev) => prev.filter((f) => f.id !== findingId));
  };

  const handleClearDismissed = async () => {
    const nextGuide: StoryBible = { ...guide, dismissedContinuityIds: [] };
    await StorageService.saveStoryBible(nextGuide);
    onGuideUpdated?.(nextGuide);
    if (auditRan) {
      setFindings(
        runDeterministicContinuityScan({
          chapters,
          characters,
          canonFacts,
          plotThreads,
          timeline,
          dismissedIds: [],
        })
      );
    }
  };

  const runLocalContinuityScan = () => {
    setAuditError('');
    setFindings(
      runDeterministicContinuityScan({
        chapters,
        characters,
        canonFacts,
        plotThreads,
        timeline,
        dismissedIds: showDismissed ? [] : dismissedIds,
      })
    );
    setAuditRan(true);
  };

  const runAIContinuityCheck = async () => {
    const { pid, model, key, baseUrl } = resolveAI('continuity');
    if (PROVIDER_CATALOG[pid].requiresKey && !key) {
      onOpenAIConnections();
      return;
    }
    setCheckingContinuity(true);
    setAuditError('');
    try {
      const context = [
        `Project: ${project.title}`,
        `Story Rules: ${guide.storyRules.join('; ') || 'None'}`,
        `Locked Canon Facts:\n${canonFacts.filter((f) => f.locked).map((f) => `- [${f.category}] ${f.statement}`).join('\n') || 'None'}`,
        `Characters:\n${characters.map((c) => `- ${c.name} (${c.role}, Age ${c.age}, Status ${c.status || 'Active'}): ${c.personality} | Appearance: ${c.appearance} | Secrets: ${c.secrets}`).join('\n') || 'None'}`,
        `Chapters:\n${chapters.map((ch) => `Ch.${ch.chapterNumber} ${ch.title}:\n${ch.summary || ch.content.slice(0, 1800)}`).join('\n---\n')}`,
      ].join('\n\n');

      const res = await AIService.runTask({
        providerId: pid,
        apiKey: key,
        baseUrl,
        modelName: model,
        mode: 'editor',
        contextText: context,
        prompt:
          'Perform a strict Continuity Guardian audit checking: timeline order, appearance, age, knowledge/secrets, relationships, locations, world rules, repeated paragraphs or events, and conflicting facts. Return ONLY a JSON array of objects with keys: category, problem, sourceChapter, passage, severity ("Potential" or "Confirmed Error"), resolution. If none, return [].',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'continuity',
        },
      });
      setFindings(parseAIContinuityFindings(res.text));
      setAuditRan(true);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Continuity check failed.');
    } finally {
      setCheckingContinuity(false);
    }
  };

  // --- Plot Threads ---
  const handleAddThread = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!threadTitle.trim()) return;
    const item: PlotThread = {
      id: `thread-${Date.now()}`,
      projectId: project.id,
      title: threadTitle.trim(),
      type: threadType,
      status: threadStatus,
      description: threadDesc.trim(),
    };
    const next = [item, ...plotThreads];
    await StorageService.savePlotThreads(project.id, next);
    onPlotThreadsUpdated(next);
    setThreadTitle('');
    setThreadDesc('');
  };

  const handleSuggestThreads = async () => {
    const { pid, model, key, baseUrl } = resolveAI('editor');
    if (PROVIDER_CATALOG[pid].requiresKey && !key) {
      onOpenAIConnections();
      return;
    }
    setSuggestingThreads(true);
    try {
      const ctx = chapters
        .map((c) => `Ch.${c.chapterNumber} ${c.title}: ${c.summary || c.content.slice(0, 1000)}`)
        .join('\n');
      const res = await AIService.runTask({
        providerId: pid,
        apiKey: key,
        baseUrl,
        modelName: model,
        mode: 'planner',
        contextText: ctx || guide.premise,
        prompt:
          'Extract 2-4 key plot threads or mysteries from this manuscript. Return ONLY a JSON array with keys: title, type ("mystery"|"conflict"|"foreshadowing"|"goal"|"promise"|"reveal"), status ("open"|"developing"|"resolved"), description.',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'editor',
        },
      });
      const match = res.text.match(/\[[\s\S]*\]/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed)) {
          setSuggestedThreads(
            parsed.map((item) => ({
              title: String(item.title || 'Untitled Thread'),
              type: item.type || 'mystery',
              status: item.status || 'open',
              description: String(item.description || ''),
            }))
          );
        }
      }
    } finally {
      setSuggestingThreads(false);
    }
  };

  const handleApproveSuggestedThread = async (idx: number) => {
    const s = suggestedThreads[idx];
    if (!s) return;
    const item: PlotThread = {
      id: `thread-${Date.now()}-${idx}`,
      projectId: project.id,
      ...s,
    };
    const next = [item, ...plotThreads];
    await StorageService.savePlotThreads(project.id, next);
    onPlotThreadsUpdated(next);
    setSuggestedThreads((prev) => prev.filter((_, i) => i !== idx));
  };

  const cycleThreadStatus = async (id: string) => {
    const order: PlotThread['status'][] = ['open', 'developing', 'resolved'];
    const next = plotThreads.map((t) => {
      if (t.id !== id) return t;
      const nextStatus = order[(order.indexOf(t.status) + 1) % order.length];
      return { ...t, status: nextStatus };
    });
    await StorageService.savePlotThreads(project.id, next);
    onPlotThreadsUpdated(next);
  };

  const deleteThread = async (id: string) => {
    const next = plotThreads.filter((t) => t.id !== id);
    await StorageService.savePlotThreads(project.id, next);
    onPlotThreadsUpdated(next);
  };

  // --- Story Memory Summaries ---
  const updateChapterSummary = async (
    chapterId: string,
    summary: string,
    summaryStatus: Chapter['summaryStatus'] = 'manual'
  ) => {
    const next = chapters.map((ch) =>
      ch.id === chapterId ? { ...ch, summary, summaryStatus, updatedAt: Date.now() } : ch
    );
    await StorageService.saveChapters(project.id, next);
    onChaptersUpdated(next);
  };

  const handleAISummarizeChapter = async (ch: Chapter) => {
    const { pid, model, key, baseUrl } = resolveAI('editor');
    if (PROVIDER_CATALOG[pid].requiresKey && !key) {
      onOpenAIConnections();
      return;
    }
    setSummarizingId(ch.id);
    try {
      const res = await AIService.runTask({
        providerId: pid,
        apiKey: key,
        baseUrl,
        modelName: model,
        mode: 'editor',
        contextText: `Chapter ${ch.chapterNumber}: ${ch.title}\n\n${ch.content.slice(0, 12000)}`,
        prompt: 'Write a concise 3-4 sentence Story Memory summary capturing plot events, character shifts, and clues.',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'editor',
        },
      });
      setSummaryPreview({ chapterId: ch.id, summary: res.text.trim() });
    } finally {
      setSummarizingId(null);
    }
  };

  // --- Style Profile ---
  const handleSaveStyle = async (e: React.FormEvent) => {
    e.preventDefault();
    await StorageService.saveStyleProfile({ ...styleDraft, projectId: project.id });
    onStyleProfileUpdated({ ...styleDraft, projectId: project.id });
    setStyleSaved(true);
    setTimeout(() => setStyleSaved(false), 2000);
  };

  const handleAnalyzeStyle = async () => {
    if (!styleDraft.sampleExcerpt.trim()) return;
    const { pid, model, key, baseUrl } = resolveAI('editor');
    if (PROVIDER_CATALOG[pid].requiresKey && !key) {
      onOpenAIConnections();
      return;
    }
    setAnalyzingStyle(true);
    try {
      const res = await AIService.runTask({
        providerId: pid,
        apiKey: key,
        baseUrl,
        modelName: model,
        mode: 'editor',
        contextText: styleDraft.sampleExcerpt.slice(0, 5000),
        prompt:
          'Analyze this writing sample concisely. Reply with plain lines labeled: Voice:, Sentence Rhythm:, Vocabulary:, Dialogue:, Description:, Pacing:.',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'editor',
        },
      });
      setStyleDraft((prev) => ({
        ...prev,
        customNotes: `${prev.customNotes ? prev.customNotes + '\n\n' : ''}${res.text.trim()}`,
      }));
    } finally {
      setAnalyzingStyle(false);
    }
  };

  // --- Cast Development & Relationship Evolution ---
  const handleUpdateCharacterDev = async (charId: string, developmentNotes: string) => {
    const next = characters.map((c) => (c.id === charId ? { ...c, developmentNotes } : c));
    await StorageService.saveCharacters(project.id, next);
    onCharactersUpdated?.(next);
  };

  const handleUpdateRelationshipEvolution = async (relId: string, evolution: string) => {
    const nextRels = (guide.characterRelationships || []).map((r) =>
      r.id === relId ? { ...r, evolution } : r
    );
    const nextGuide: StoryBible = { ...guide, characterRelationships: nextRels };
    await StorageService.saveStoryBible(nextGuide);
    onGuideUpdated?.(nextGuide);
  };

  const handleAIReviewCastArcs = async () => {
    const { pid, model, key, baseUrl } = resolveAI('editor');
    if (PROVIDER_CATALOG[pid].requiresKey && !key) {
      onOpenAIConnections();
      return;
    }
    setCastReviewLoading(true);
    setCastReviewError('');
    try {
      const relSummary = (guide.characterRelationships || [])
        .map((r) => {
          const from = characters.find((c) => c.id === r.fromCharacterId)?.name || 'Unknown';
          const to = characters.find((c) => c.id === r.toCharacterId)?.name || 'Unknown';
          return `- ${from} -> ${to} (${r.label || r.type}): ${r.notes || ''} | Evolution: ${r.evolution || 'Not tracked'}`;
        })
        .join('\n');
      const ctx = [
        `Project: ${project.title}`,
        `Characters:\n${characters.map((c) => `- ${c.name} (${c.role}, Status: ${c.status || 'Active'}): Arc=${c.arc || 'Unset'} | DevNotes=${c.developmentNotes || 'None'}`).join('\n') || 'None'}`,
        `Relationships:\n${relSummary || 'None'}`,
        `Chapter Summaries:\n${chapters.map((ch) => `Ch.${ch.chapterNumber} ${ch.title}: ${ch.summary || ch.content.slice(0, 700)}`).join('\n')}`,
      ].join('\n\n');
      const res = await AIService.runTask({
        providerId: pid,
        apiKey: key,
        baseUrl,
        modelName: model,
        mode: 'editor',
        contextText: ctx,
        prompt:
          'Review how each main character develops across chapters and note any relationship shifts or flat arcs. Provide concise, actionable notes only—do not rewrite manuscript prose.',
        usageContext: {
          projectId: project.id,
          projectTitle: project.title,
          task: 'editor',
        },
      });
      setCastReviewOutput(res.text.trim());
    } catch (err) {
      setCastReviewError(err instanceof Error ? err.message : 'Cast review failed.');
    } finally {
      setCastReviewLoading(false);
    }
  };

  const summaryProvenanceLabel = (status?: Chapter['summaryStatus']) => {
    if (status === 'user-approved') return 'AI Summary (User Approved)';
    if (status === 'ai-draft') return 'AI Draft (Needs Review)';
    return 'Manual Summary';
  };

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Brain className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Story Intelligence
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Canon facts, continuity guardian, chapter memory, plot threads, and style profile for {project.title}
            </p>
          </div>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { id: 'canon', label: 'Canon Lock & Continuity' },
            { id: 'memory', label: 'Story Memory' },
            { id: 'cast', label: 'Cast Arcs & Relationships' },
            { id: 'threads', label: 'Plot Threads' },
            { id: 'style', label: 'Style Profile' },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            onClick={() => setSubtab(t.id)}
            className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-medium border transition-colors ${
              subtab === t.id
                ? 'bg-indigo-700 text-white border-indigo-700'
                : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {subtab === 'canon' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
            <h3 className="font-display text-base font-semibold">Canon Lock Facts</h3>
            <form onSubmit={handleAddFact} className="space-y-2.5">
              <div className="flex gap-2">
                <select
                  value={factCategory}
                  onChange={(e) => setFactCategory(e.target.value as CanonFact['category'])}
                  className="min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                >
                  <option value="Fact">Fact</option>
                  <option value="Character">Character</option>
                  <option value="Timeline">Timeline</option>
                  <option value="Location">Location</option>
                  <option value="World Rule">World Rule</option>
                  <option value="Relationship">Relationship</option>
                </select>
                <input
                  type="text"
                  value={factStatement}
                  onChange={(e) => setFactStatement(e.target.value)}
                  placeholder="Immutable story fact..."
                  className="flex-1 min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                />
                <button
                  type="submit"
                  className="min-h-[44px] px-3.5 rounded-xl bg-indigo-700 text-white text-xs font-medium flex items-center gap-1"
                >
                  <Plus className="w-4 h-4" /> Lock
                </button>
              </div>
            </form>

            <div className="space-y-2 max-h-96 overflow-y-auto">
              {canonFacts.length === 0 ? (
                <p className="text-xs text-zinc-500 py-6 text-center">No canon facts added yet.</p>
              ) : (
                canonFacts.map((f) => (
                  <div
                    key={f.id}
                    className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-start justify-between gap-2"
                  >
                    <div>
                      <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                        {f.category} · {f.locked ? 'Locked' : 'Unlocked'}
                        {f.approvedExceptions?.length ? ` · ${f.approvedExceptions.length} exception(s)` : ''}
                      </span>
                      <p className="text-xs text-zinc-900 dark:text-zinc-100 mt-0.5">{f.statement}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => toggleLock(f.id)}
                        title={f.locked ? 'Unlock' : 'Lock'}
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-indigo-600"
                      >
                        {f.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                      </button>
                      <button
                        onClick={() => deleteFact(f.id)}
                        title="Delete"
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-red-500"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
            <h3 className="font-display text-base font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-500" /> Continuity Guardian
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Audit your manuscript against locked canon facts, cast profiles, and plot threads. Never alters manuscript text automatically.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={runLocalContinuityScan}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800"
              >
                Run Offline Quick Check
              </button>
              <button
                onClick={runAIContinuityCheck}
                disabled={checkingContinuity}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {checkingContinuity ? 'Auditing...' : 'Run AI Continuity Audit'}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showDismissed}
                  onChange={(e) => setShowDismissed(e.target.checked)}
                />
                <span>Include {dismissedIds.length} dismissed finding(s)</span>
              </label>
              {dismissedIds.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearDismissed}
                  className="text-indigo-700 dark:text-indigo-400 hover:underline"
                >
                  Restore Dismissed
                </button>
              )}
            </div>

            {auditError && (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                {auditError}
              </div>
            )}

            {auditRan && findings.length === 0 && !auditError && (
              <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                No active continuity warnings detected in this check.
              </div>
            )}

            {findings.length > 0 && (
              <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1">
                {findings.map((fn) => (
                  <div
                    key={fn.id}
                    className={`p-3.5 rounded-xl border space-y-2 ${
                      fn.resolved
                        ? 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900 opacity-75'
                        : fn.severity === 'Confirmed Error'
                        ? 'bg-red-50/50 dark:bg-red-950/20 border-red-200 dark:border-red-900'
                        : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                        {fn.category} · {fn.sourceChapter}
                      </span>
                      <span
                        className={`font-semibold ${
                          fn.resolved
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : fn.severity === 'Confirmed Error'
                            ? 'text-red-700 dark:text-red-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {fn.resolved ? 'Resolved' : fn.severity}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-900 dark:text-zinc-100">{fn.problem}</p>
                    {fn.passage && (
                      <p className="text-[11px] font-prose italic text-zinc-600 dark:text-zinc-400 border-l-2 border-zinc-300 dark:border-zinc-700 pl-2">
                        &ldquo;{fn.passage}&rdquo;
                      </p>
                    )}
                    <div className="text-[11px] text-zinc-600 dark:text-zinc-400">
                      <strong>Resolution:</strong> {fn.resolution}
                    </div>
                    {!fn.resolved && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {fn.canonFactId && (
                          <button
                            onClick={() => handleApproveException(fn.canonFactId!, fn.id, fn.sourceChapter)}
                            className="min-h-[34px] px-2.5 rounded-lg bg-indigo-700 text-white text-[11px] font-medium"
                          >
                            Approve Canon Exception
                          </button>
                        )}
                        <button
                          onClick={() =>
                            setFindings((prev) =>
                              prev.map((item) => (item.id === fn.id ? { ...item, resolved: true } : item))
                            )
                          }
                          className="min-h-[34px] px-2.5 rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[11px]"
                        >
                          Mark Resolved
                        </button>
                        <button
                          onClick={() => handleDismissFinding(fn.id)}
                          className="min-h-[34px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-[11px] text-zinc-600 dark:text-zinc-300"
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {subtab === 'memory' && (
        <div className="space-y-4">
          {summaryPreview && (
            <div className="p-4 rounded-2xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 space-y-2">
              <div className="text-xs font-semibold text-indigo-950 dark:text-indigo-200">
                Review Proposed AI Chapter Summary (Save as Canon Summary)
              </div>
              <p className="text-xs text-zinc-800 dark:text-zinc-200">{summaryPreview.summary}</p>
              <div className="flex gap-2">
                <button
                  onClick={async () => {
                    await updateChapterSummary(summaryPreview.chapterId, summaryPreview.summary, 'user-approved');
                    setSummaryPreview(null);
                  }}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg bg-indigo-700 text-white text-xs font-medium flex items-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" /> Approve & Save Canon Summary
                </button>
                <button
                  onClick={() => setSummaryPreview(null)}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          {chapters
            .slice()
            .sort((a, b) => a.chapterNumber - b.chapterNumber)
            .map((ch) => (
              <div
                key={ch.id}
                className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs text-zinc-500 font-mono-tabular">
                      Ch. {ch.chapterNumber} · {(ch.wordCount || 0).toLocaleString()} words ·{' '}
                      {summaryProvenanceLabel(ch.summaryStatus)}
                    </span>
                    <h4 className="font-display font-semibold text-sm">{ch.title}</h4>
                  </div>
                  <div className="flex items-center gap-2">
                    {ch.summary && ch.summaryStatus !== 'user-approved' && (
                      <button
                        onClick={() => updateChapterSummary(ch.id, ch.summary || '', 'user-approved')}
                        className="min-h-[36px] px-3 py-1 rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-medium"
                      >
                        Approve Canon
                      </button>
                    )}
                    <button
                      onClick={() => handleAISummarizeChapter(ch)}
                      disabled={summarizingId === ch.id || !ch.content.trim()}
                      className="min-h-[36px] px-3 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-medium disabled:opacity-40"
                    >
                      {summarizingId === ch.id ? 'Summarizing...' : 'AI Summarize'}
                    </button>
                  </div>
                </div>
                <textarea
                  rows={2}
                  value={ch.summary || ''}
                  onChange={(e) => updateChapterSummary(ch.id, e.target.value, 'manual')}
                  placeholder="Write or generate a compact Story Memory summary for context efficiency..."
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 text-xs"
                />
              </div>
            ))}
        </div>
      )}

      {subtab === 'cast' && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-base font-semibold flex items-center gap-2">
                  <Users className="w-4 h-4 text-indigo-600" /> Character Development Tracking
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Track how characters evolve chapter-by-chapter alongside their planned arc.
                </p>
              </div>
              <button
                type="button"
                onClick={handleAIReviewCastArcs}
                disabled={castReviewLoading}
                className="min-h-[40px] px-3.5 rounded-xl border border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-xs font-medium flex items-center gap-1.5 disabled:opacity-40"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {castReviewLoading ? 'Reviewing...' : 'AI Review Cast Arcs (Notes Only)'}
              </button>
            </div>

            {castReviewError && (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                {castReviewError}
              </div>
            )}

            {castReviewOutput && (
              <div className="p-4 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold text-indigo-950 dark:text-indigo-200">
                  <span>AI Cast & Relationship Review (Read-Only)</span>
                  <button onClick={() => setCastReviewOutput('')} className="text-zinc-500 hover:text-zinc-900">
                    Dismiss
                  </button>
                </div>
                <p className="text-xs whitespace-pre-wrap leading-relaxed text-zinc-800 dark:text-zinc-200">
                  {castReviewOutput}
                </p>
              </div>
            )}

            {characters.length === 0 ? (
              <p className="text-xs text-zinc-500 py-4 text-center">No characters added to this project yet.</p>
            ) : (
              <div className="space-y-3">
                {characters.map((ch) => (
                  <div
                    key={ch.id}
                    className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        {ch.name}
                      </span>
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {ch.role} · {ch.status || 'Active'}
                        {ch.firstAppearance ? ` · First: ${ch.firstAppearance}` : ''}
                      </span>
                    </div>
                    {ch.arc && (
                      <div className="text-xs text-zinc-600 dark:text-zinc-400">
                        <strong>Planned Arc:</strong> {ch.arc}
                      </div>
                    )}
                    <textarea
                      rows={2}
                      value={ch.developmentNotes || ''}
                      onChange={(e) => handleUpdateCharacterDev(ch.id, e.target.value)}
                      placeholder="Track turning points, emotional shifts, or knowledge gained across chapters..."
                      className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 text-xs"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-3">
            <h3 className="font-display text-base font-semibold">Relationship Shifts Over Time</h3>
            {(guide.characterRelationships || []).length === 0 ? (
              <p className="text-xs text-zinc-500 py-4 text-center">
                No relationships mapped yet. Add character relationships in the Characters tab.
              </p>
            ) : (
              <div className="space-y-3">
                {(guide.characterRelationships || []).map((rel) => {
                  const fromName = characters.find((c) => c.id === rel.fromCharacterId)?.name || 'Unknown';
                  const toName = characters.find((c) => c.id === rel.toCharacterId)?.name || 'Unknown';
                  return (
                    <div
                      key={rel.id}
                      className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2"
                    >
                      <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        {fromName} → {toName} · {rel.label || rel.type}
                      </div>
                      {rel.notes && (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{rel.notes}</div>
                      )}
                      <input
                        type="text"
                        value={rel.evolution || ''}
                        onChange={(e) => handleUpdateRelationshipEvolution(rel.id, e.target.value)}
                        placeholder="How does this dynamic shift across acts or chapters?"
                        className="w-full min-h-[40px] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {subtab === 'threads' && (
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-base font-semibold">Plot Threads & Mysteries</h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Track open promises, clues, and payoffs—or ask AI to extract candidate threads for your approval.
              </p>
            </div>
            <button
              type="button"
              onClick={handleSuggestThreads}
              disabled={suggestingThreads}
              className="min-h-[40px] px-3.5 rounded-xl border border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-xs font-medium flex items-center gap-1.5 disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {suggestingThreads ? 'Scanning...' : 'Suggest Threads with AI (Preview)'}
            </button>
          </div>

          {suggestedThreads.length > 0 && (
            <div className="p-4 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 space-y-2.5">
              <div className="text-xs font-semibold text-indigo-950 dark:text-indigo-200">
                AI-Suggested Threads (Approve to Add)
              </div>
              {suggestedThreads.map((st, idx) => (
                <div
                  key={`${st.title}-${idx}`}
                  className="p-3 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="text-[11px] text-zinc-500">
                      {st.type} · {st.status}
                    </div>
                    <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">{st.title}</div>
                    {st.description && <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-0.5">{st.description}</p>}
                  </div>
                  <div className="flex gap-1.5 shrink-0">
                    <button
                      onClick={() => handleApproveSuggestedThread(idx)}
                      className="min-h-[34px] px-3 rounded-lg bg-indigo-700 text-white text-xs font-medium"
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => setSuggestedThreads((prev) => prev.filter((_, i) => i !== idx))}
                      className="min-h-[34px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleAddThread} className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <input
              type="text"
              value={threadTitle}
              onChange={(e) => setThreadTitle(e.target.value)}
              placeholder="Plot thread / mystery / promise..."
              className="sm:col-span-2 min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
            />
            <select
              value={threadType}
              onChange={(e) => setThreadType(e.target.value as PlotThread['type'])}
              className="min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
            >
              <option value="mystery">Mystery</option>
              <option value="conflict">Conflict</option>
              <option value="foreshadowing">Foreshadowing</option>
              <option value="goal">Goal</option>
              <option value="promise">Promise</option>
              <option value="reveal">Reveal</option>
            </select>
            <button
              type="submit"
              className="min-h-[44px] rounded-xl bg-indigo-700 text-white text-xs font-medium"
            >
              Add Thread
            </button>
            <input
              type="text"
              value={threadDesc}
              onChange={(e) => setThreadDesc(e.target.value)}
              placeholder="Notes, clues, or intended payoff..."
              className="sm:col-span-4 min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
            />
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={onlyUnresolvedMysteries}
                onChange={(e) => setOnlyUnresolvedMysteries(e.target.checked)}
              />
              <span>Show Unresolved Mysteries Only</span>
            </label>
            <span className="text-[11px] text-zinc-500 font-mono-tabular">
              {plotThreads.filter((t) => t.status !== 'resolved').length} unresolved of {plotThreads.length}
            </span>
          </div>

          <div className="space-y-2">
            {plotThreads.filter((t) => !onlyUnresolvedMysteries || (t.type === 'mystery' && t.status !== 'resolved')).length === 0 ? (
              <p className="text-xs text-zinc-500 text-center py-6">
                {onlyUnresolvedMysteries ? 'No unresolved mysteries found.' : 'No plot threads tracked yet.'}
              </p>
            ) : (
              plotThreads
                .filter((t) => !onlyUnresolvedMysteries || (t.type === 'mystery' && t.status !== 'resolved'))
                .map((t) => (
                <div
                  key={t.id}
                  className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
                      <GitBranch className="w-3.5 h-3.5" />
                      <span>{t.type}</span> · <span>{t.status}</span>
                    </div>
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5">{t.title}</div>
                    {t.description && <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">{t.description}</p>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => cycleThreadStatus(t.id)}
                      className="min-h-[36px] px-3 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs"
                    >
                      Cycle Status
                    </button>
                    <button onClick={() => deleteThread(t.id)} className="p-2 text-zinc-400 hover:text-red-500">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {subtab === 'style' && (
        <form
          onSubmit={handleSaveStyle}
          className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-base font-semibold flex items-center gap-2">
              <Feather className="w-4 h-4 text-indigo-600" /> Writing Style Profile
            </h3>
            <button
              type="button"
              onClick={handleAnalyzeStyle}
              disabled={analyzingStyle || !styleDraft.sampleExcerpt.trim()}
              className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium disabled:opacity-40"
            >
              {analyzingStyle ? 'Analyzing...' : 'Analyze Sample with AI'}
            </button>
          </div>

          <div>
            <label className="block text-xs font-medium mb-1">Optional Sample Prose Excerpt</label>
            <textarea
              rows={3}
              value={styleDraft.sampleExcerpt}
              onChange={(e) => setStyleDraft({ ...styleDraft, sampleExcerpt: e.target.value })}
              placeholder="Paste 2-4 paragraphs representing your desired prose voice..."
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-xs font-prose"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(
              [
                ['narrativeVoice', 'Narrative Voice'],
                ['sentenceLength', 'Sentence Rhythm'],
                ['vocabulary', 'Vocabulary Register'],
                ['dialogueStyle', 'Dialogue Style'],
                ['descriptionDensity', 'Description Density'],
                ['pacing', 'Pacing'],
              ] as const
            ).map(([field, label]) => (
              <div key={field}>
                <label className="block text-xs font-medium mb-1">{label}</label>
                <input
                  type="text"
                  value={styleDraft[field]}
                  onChange={(e) => setStyleDraft({ ...styleDraft, [field]: e.target.value })}
                  className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                />
              </div>
            ))}
          </div>

          <div>
            <label className="block text-xs font-medium mb-1">Additional Style Notes</label>
            <textarea
              rows={3}
              value={styleDraft.customNotes}
              onChange={(e) => setStyleDraft({ ...styleDraft, customNotes: e.target.value })}
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-xs"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
            >
              {styleSaved && <CheckCircle2 className="w-4 h-4" />}
              {styleSaved ? 'Style Profile Saved' : 'Save Style Profile'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
