import { Chapter, Character, CanonFact, PlotThread, TimelineEvent } from '../types';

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
          const matched = characters.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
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
