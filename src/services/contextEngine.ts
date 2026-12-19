import {
  Novel,
  StoryBible,
  Character,
  Chapter,
  TimelineEvent,
  ResearchItem,
  CanonFact,
  ProjectFile,
  StyleProfile,
  WorldBuildingItem,
} from '../types';

export interface ContextSelection {
  includeProjectMeta: boolean;
  includeStoryGuide: boolean;
  selectedCharacterIds: string[];
  chapterId?: string;
  includeChapterContent: boolean;
  includePreviousSummary: boolean;
  includeTimeline: boolean;
  includeWorld: boolean;
  includeResearch: boolean;
  includeCanonFacts: boolean;
  includeStyleProfile: boolean;
  selectedFileIds: string[];
}

export interface ContextBuildInput {
  project: Novel;
  guide?: StoryBible;
  characters?: Character[];
  chapters?: Chapter[];
  timeline?: TimelineEvent[];
  world?: WorldBuildingItem[];
  research?: ResearchItem[];
  canonFacts?: CanonFact[];
  files?: ProjectFile[];
  styleProfile?: StyleProfile;
  selection: ContextSelection;
}

export interface BuiltContext {
  text: string;
  charCount: number;
  approxTokens: number;
  includedLabels: string[];
}

export function buildProjectContext(input: ContextBuildInput): BuiltContext {
  const {
    project,
    guide,
    characters = [],
    chapters = [],
    timeline = [],
    world = [],
    research = [],
    canonFacts = [],
    files = [],
    styleProfile,
    selection,
  } = input;

  // Enforce strict project isolation on all records
  const safeChars = characters.filter((c) => c.novelId === project.id);
  const safeChapters = chapters.filter((ch) => ch.novelId === project.id);
  const safeTimeline = timeline.filter((t) => t.novelId === project.id);
  const safeWorld = world.filter((w) => w.novelId === project.id);
  const safeResearch = research.filter((r) => r.novelId === project.id);
  const safeCanon = canonFacts.filter((f) => f.projectId === project.id);
  const safeFiles = files.filter((f) => f.projectId === project.id);

  const parts: string[] = [];
  const includedLabels: string[] = [];

  if (selection.includeProjectMeta) {
    includedLabels.push('Project Info');
    parts.push(
      `[ACTIVE PROJECT]\nTitle: ${project.title}\nType: ${project.projectType || 'novel'} | Genre: ${project.genre} | Language: ${project.language}\nTone: ${project.tone || 'Unspecified'} | Writing Style: ${project.writingStyle || 'Unspecified'}${
        project.synopsis ? `\nSynopsis: ${project.synopsis}` : ''
      }`
    );
  }

  if (selection.includeStoryGuide && guide && guide.novelId === project.id) {
    const lines: string[] = [];
    if (guide.premise) lines.push(`Premise: ${guide.premise}`);
    if (guide.setting) lines.push(`Setting: ${guide.setting}`);
    if (guide.narrativePerspective) lines.push(`POV: ${guide.narrativePerspective}`);
    if (guide.themes?.length) lines.push(`Themes: ${guide.themes.join(', ')}`);
    if (guide.conflicts) lines.push(`Core Conflicts: ${guide.conflicts}`);
    if (guide.mysteries) lines.push(`Mysteries: ${guide.mysteries}`);
    if (guide.storyRules?.length) lines.push(`World Rules: ${guide.storyRules.join('; ')}`);
    if (guide.writingConstraints?.length) lines.push(`Constraints: ${guide.writingConstraints.join('; ')}`);
    if (guide.customSections?.length) {
      guide.customSections.forEach((sec) => {
        if (sec.content.trim()) lines.push(`${sec.title}: ${sec.content}`);
      });
    }
    if (lines.length > 0) {
      includedLabels.push('Story Guide');
      parts.push(`[STORY GUIDE]\n${lines.join('\n')}`);
    }
  }

  const chosenChars = safeChars.filter((c) => selection.selectedCharacterIds.includes(c.id));
  if (chosenChars.length > 0) {
    includedLabels.push(`Characters (${chosenChars.length})`);
    parts.push(
      `[CHARACTERS]\n` +
        chosenChars
          .map(
            (c) =>
              `- ${c.name} (${c.role}${c.age ? `, Age ${c.age}` : ''}): ${c.personality || ''} ${
                c.motivation ? `| Motivation: ${c.motivation}` : ''
              } ${c.relationships ? `| Relationships: ${c.relationships}` : ''}`
          )
          .join('\n')
    );
  }

  if (selection.includeCanonFacts && safeCanon.length > 0) {
    const locked = safeCanon.filter((f) => f.locked);
    const list = locked.length > 0 ? locked : safeCanon;
    includedLabels.push(`Canon Facts (${list.length})`);
    parts.push(`[CANON FACTS]\n` + list.map((f) => `- [${f.category}] ${f.statement}`).join('\n'));
  }

  if (selection.includeWorld && safeWorld.length > 0) {
    includedLabels.push(`World Lore (${safeWorld.length})`);
    parts.push(
      `[WORLD BUILDING]\n` +
        safeWorld.map((w) => `- ${w.name} (${w.category}): ${w.description}`).join('\n')
    );
  }

  if (selection.includeTimeline && safeTimeline.length > 0) {
    includedLabels.push(`Timeline (${safeTimeline.length})`);
    parts.push(
      `[TIMELINE EVENTS]\n` +
        safeTimeline
          .slice()
          .sort((a, b) => a.chronologyOrder - b.chronologyOrder)
          .map((t) => `#${t.chronologyOrder} (${t.actOrPhase}) ${t.title}: ${t.description}`)
          .join('\n')
    );
  }

  if (selection.includeResearch && safeResearch.length > 0) {
    includedLabels.push(`Research (${safeResearch.length})`);
    parts.push(
      `[RESEARCH NOTES]\n` +
        safeResearch
          .map(
            (r) =>
              `- ${r.question} [${r.verified ? 'Verified' : 'Unverified'}]: ${r.findings}${
                r.sourceTitle ? ` (Source: ${r.sourceTitle})` : ''
              }`
          )
          .join('\n')
    );
  }

  if (selection.includeStyleProfile && styleProfile && styleProfile.projectId === project.id) {
    const spLines = [
      styleProfile.narrativeVoice && `Voice: ${styleProfile.narrativeVoice}`,
      styleProfile.sentenceLength && `Sentence Rhythm: ${styleProfile.sentenceLength}`,
      styleProfile.vocabulary && `Vocabulary: ${styleProfile.vocabulary}`,
      styleProfile.dialogueStyle && `Dialogue: ${styleProfile.dialogueStyle}`,
      styleProfile.descriptionDensity && `Description: ${styleProfile.descriptionDensity}`,
      styleProfile.pacing && `Pacing: ${styleProfile.pacing}`,
      styleProfile.customNotes && `Notes: ${styleProfile.customNotes}`,
    ].filter(Boolean);
    if (spLines.length > 0) {
      includedLabels.push('Style Profile');
      parts.push(`[WRITING STYLE PROFILE]\n${spLines.join('\n')}`);
    }
  }

  // Chapter Context & Previous Chapter Summary (never sends full manuscript!)
  if (selection.chapterId) {
    const sorted = safeChapters.slice().sort((a, b) => a.chapterNumber - b.chapterNumber);
    const idx = sorted.findIndex((c) => c.id === selection.chapterId);
    if (idx !== -1) {
      const target = sorted[idx];
      if (selection.includePreviousSummary && idx > 0) {
        const prev = sorted[idx - 1];
        const prevSummary =
          prev.summary?.trim() ||
          (prev.content ? `${prev.content.slice(0, 500)}${prev.content.length > 500 ? '...' : ''}` : '');
        if (prevSummary) {
          includedLabels.push(`Prev Ch. ${prev.chapterNumber} Summary`);
          parts.push(`[PREVIOUS CHAPTER SUMMARY - Ch. ${prev.chapterNumber}: ${prev.title}]\n${prevSummary}`);
        }
      }

      const chLines: string[] = [
        `Chapter ${target.chapterNumber}: ${target.title}`,
        target.objectives ? `Objectives: ${target.objectives}` : '',
        target.scenePlanning ? `Scene Planning: ${target.scenePlanning}` : '',
      ].filter(Boolean);

      if (selection.includeChapterContent && target.content.trim()) {
        // Keep context bounded sensibly if chapter is massive
        const excerpt =
          target.content.length > 12000
            ? `...[earlier text truncated for context budget]...\n${target.content.slice(-12000)}`
            : target.content;
        chLines.push(`Existing Draft:\n${excerpt}`);
      }
      includedLabels.push(`Ch. ${target.chapterNumber}`);
      parts.push(`[CURRENT CHAPTER CONTEXT]\n${chLines.join('\n')}`);
    }
  }

  const chosenFiles = safeFiles.filter((f) => selection.selectedFileIds.includes(f.id));
  if (chosenFiles.length > 0) {
    includedLabels.push(`Files (${chosenFiles.length})`);
    parts.push(
      `[ATTACHED REFERENCE FILES]\n` +
        chosenFiles
          .map(
            (f) =>
              `--- ${f.name}${f.attribution ? ` (Source: ${f.attribution})` : ''} ---\n${f.content.slice(0, 6000)}`
          )
          .join('\n\n')
    );
  }

  const text = parts.join('\n\n');
  const charCount = text.length;
  const approxTokens = Math.ceil(charCount / 4);

  return {
    text,
    charCount,
    approxTokens,
    includedLabels,
  };
}
