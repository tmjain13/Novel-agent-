import React, { useState, useMemo } from 'react';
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
} from '../../types';
import { WorkspaceView } from '../LeftSidebar';
import { Search, ArrowRight } from 'lucide-react';

interface ProjectSearchTabProps {
  project: Novel;
  guide: StoryBible;
  characters: Character[];
  chapters: Chapter[];
  world: WorldBuildingItem[];
  timeline: TimelineEvent[];
  research: ResearchItem[];
  canonFacts: CanonFact[];
  plotThreads: PlotThread[];
  onJumpToView: (view: WorkspaceView, chapterId?: string) => void;
}

type SearchCategory =
  | 'all'
  | 'chapters'
  | 'characters'
  | 'guide'
  | 'world'
  | 'timeline'
  | 'research'
  | 'intelligence';

interface SearchHit {
  id: string;
  category: Exclude<SearchCategory, 'all'>;
  categoryLabel: string;
  title: string;
  snippet: string;
  targetView: WorkspaceView;
  chapterId?: string;
}

function makeSnippet(text: string, query: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return clean.slice(0, 160);
  const start = Math.max(0, idx - 50);
  const end = Math.min(clean.length, idx + query.length + 110);
  return `${start > 0 ? '...' : ''}${clean.slice(start, end)}${end < clean.length ? '...' : ''}`;
}

export const ProjectSearchTab: React.FC<ProjectSearchTabProps> = ({
  project,
  guide,
  characters,
  chapters,
  world,
  timeline,
  research,
  canonFacts,
  plotThreads,
  onJumpToView,
}) => {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<SearchCategory>('all');

  const hits = useMemo<SearchHit[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    const collected: SearchHit[] = [];

    chapters.forEach((ch) => {
      const hay = `${ch.title}\n${ch.summary || ''}\n${ch.objectives}\n${ch.scenePlanning}\n${ch.content}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `ch-${ch.id}`,
          category: 'chapters',
          categoryLabel: `Chapter ${ch.chapterNumber}`,
          title: ch.title,
          snippet: makeSnippet(ch.content || ch.summary || ch.objectives, q),
          targetView: 'manuscript',
          chapterId: ch.id,
        });
      }
    });

    characters.forEach((c) => {
      const hay = `${c.name} ${c.role} ${c.personality} ${c.appearance} ${c.motivation} ${c.background} ${c.secrets} ${c.notes}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `char-${c.id}`,
          category: 'characters',
          categoryLabel: 'Character',
          title: `${c.name} (${c.role})`,
          snippet: makeSnippet(hay, q),
          targetView: 'characters',
        });
      }
    });

    const guideFields: [string, string][] = [
      ['Premise', guide.premise],
      ['Setting', guide.setting],
      ['Narrative Perspective', guide.narrativePerspective],
      ['Conflicts', guide.conflicts || ''],
      ['Mysteries', guide.mysteries || ''],
      ['Glossary', guide.glossary || ''],
      ['Themes', guide.themes.join(', ')],
      ['Story Rules', guide.storyRules.join('; ')],
    ];
    guideFields.forEach(([label, val]) => {
      if (val && val.toLowerCase().includes(q)) {
        collected.push({
          id: `guide-${label}`,
          category: 'guide',
          categoryLabel: 'Story Guide',
          title: label,
          snippet: makeSnippet(val, q),
          targetView: 'guide',
        });
      }
    });
    (guide.customSections || []).forEach((sec) => {
      const hay = `${sec.title} ${sec.content}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `gsec-${sec.id}`,
          category: 'guide',
          categoryLabel: 'Story Guide Section',
          title: sec.title,
          snippet: makeSnippet(sec.content, q),
          targetView: 'guide',
        });
      }
    });

    world.forEach((w) => {
      const hay = `${w.name} ${w.category} ${w.description} ${w.significance}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `world-${w.id}`,
          category: 'world',
          categoryLabel: `Worldbuilding · ${w.category}`,
          title: w.name,
          snippet: makeSnippet(w.description || w.significance, q),
          targetView: 'world',
        });
      }
    });

    timeline.forEach((t) => {
      const hay = `${t.title} ${t.actOrPhase} ${t.description}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `time-${t.id}`,
          category: 'timeline',
          categoryLabel: `Timeline #${t.chronologyOrder}`,
          title: t.title,
          snippet: makeSnippet(t.description || t.actOrPhase, q),
          targetView: 'timeline',
        });
      }
    });

    research.forEach((r) => {
      const hay = `${r.question} ${r.findings} ${r.sourceTitle} ${r.notes}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `res-${r.id}`,
          category: 'research',
          categoryLabel: 'Research',
          title: r.question,
          snippet: makeSnippet(r.findings || r.notes, q),
          targetView: 'research',
        });
      }
    });

    canonFacts.forEach((f) => {
      if (f.statement.toLowerCase().includes(q) || f.category.toLowerCase().includes(q)) {
        collected.push({
          id: `canon-${f.id}`,
          category: 'intelligence',
          categoryLabel: `Canon Fact · ${f.category}`,
          title: f.statement,
          snippet: f.locked ? 'Locked immutable canon rule' : 'Unlocked canon note',
          targetView: 'intelligence',
        });
      }
    });

    plotThreads.forEach((p) => {
      const hay = `${p.title} ${p.type} ${p.description}`;
      if (hay.toLowerCase().includes(q)) {
        collected.push({
          id: `thread-${p.id}`,
          category: 'intelligence',
          categoryLabel: `Plot Thread · ${p.status}`,
          title: p.title,
          snippet: makeSnippet(p.description, q),
          targetView: 'intelligence',
        });
      }
    });

    return category === 'all' ? collected : collected.filter((h) => h.category === category);
  }, [query, category, chapters, characters, guide, world, timeline, research, canonFacts, plotThreads]);

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <div className="flex items-center gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
          <Search className="w-5 h-5" />
        </div>
        <div>
          <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
            Project Search — {project.title}
          </h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Instant offline search strictly isolated to this project&apos;s chapters, cast, Story Guide, world, timeline, and canon
          </p>
        </div>
      </div>

      <div className="space-y-3">
        <div className="relative">
          <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-3.5" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search character names, clues, chapters, locations, canon rules..."
            autoFocus
            className="w-full min-h-[46px] pl-10 pr-4 bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['all', 'All'],
              ['chapters', 'Chapters'],
              ['characters', 'Characters'],
              ['guide', 'Story Guide'],
              ['world', 'Worldbuilding'],
              ['timeline', 'Timeline'],
              ['research', 'Research'],
              ['intelligence', 'Canon & Threads'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setCategory(id)}
              className={`min-h-[36px] px-3 rounded-lg text-xs font-medium border ${
                category === id
                  ? 'bg-indigo-700 text-white border-indigo-700'
                  : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!query.trim() ? (
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-10 text-center text-xs text-zinc-500">
          Enter a keyword above to search across {chapters.length} chapters, {characters.length} characters, and {canonFacts.length} canon facts.
        </div>
      ) : hits.length === 0 ? (
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-10 text-center text-xs text-zinc-500">
          No matches found for &ldquo;{query}&rdquo; in {project.title}.
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="text-xs text-zinc-500">{hits.length} match(es) found</div>
          {hits.map((hit) => (
            <button
              key={hit.id}
              onClick={() => onJumpToView(hit.targetView, hit.chapterId)}
              className="w-full text-left p-4 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:border-indigo-400 dark:hover:border-indigo-600 transition-colors flex items-start justify-between gap-4"
            >
              <div className="min-w-0 space-y-1">
                <div className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-400">
                  {hit.categoryLabel}
                </div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{hit.title}</div>
                {hit.snippet && (
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-2">{hit.snippet}</p>
                )}
              </div>
              <ArrowRight className="w-4 h-4 text-zinc-400 shrink-0 mt-1" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
