import { StorageService, createEmptyStoryGuide } from '../../db/storage';
import {
  Novel,
  Chapter,
} from '../../types';
import { runDeterministicContinuityScan } from '../../utils/continuityScanner';
import { validateAgainstSchema, JsonSchema } from '../agent/schemaValidator';

export interface MCPToolRequest {
  toolName: string;
  arguments: Record<string, any>;
  approvalId?: string;
}

export interface MCPToolResponse {
  success: boolean;
  data?: any;
  error?: string;
  requiresApproval?: boolean;
  approvalId?: string;
  previewDiff?: {
    before: string;
    after: string;
    description: string;
  };
}

export interface MCPToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description?: string }>;
    required?: string[];
  };
}

export const MCP_MUTATING_WRITE_TOOLS = new Set([
  'create_chapter',
  'save_chapter',
  'update_chapter',
  'update_character',
  'update_story_guide',
  'update_timeline',
  'create_project',
]);

export const MCP_WRITE_TOOLS = new Set([...MCP_MUTATING_WRITE_TOOLS]);

/** Unimplemented tool names retained solely to return explicit NOT_IMPLEMENTED errors instead of silent stubs. */
export const MCP_NOT_IMPLEMENTED_TOOLS = new Set([
  'create_draft',
  'revise_draft',
  'prepare_chapter_outline',
  'update_timeline',
]);

/** Documented aliases mapped to canonical entries in MCP_TOOL_DEFINITIONS. */
export const MCP_TOOL_ALIASES: Record<string, string> = {
  save_chapter: 'update_chapter',
  get_locations: 'get_world_information',
  search_timeline: 'get_timeline',
  check_character_continuity: 'analyze_chapter_continuity',
  check_plot_consistency: 'analyze_chapter_continuity',
  find_unresolved_plot_threads: 'analyze_chapter_continuity',
  analyze_repeated_phrases: 'analyze_chapter_continuity',
  get_world_rules: 'get_story_guide',
  search_world_information: 'search_story_guide',
};

export const MCP_TOOL_DEFINITIONS: MCPToolDefinition[] = [
  { name: 'list_projects', description: 'List novel projects available in the authorized workspace.', readOnly: true, inputSchema: { type: 'object', properties: {} } },
  { name: 'get_project', description: 'Retrieve metadata for a novel project.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_project_summary', description: 'Retrieve word count, chapter count, and character count summary.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'search_projects', description: 'Search projects by title or genre.', readOnly: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'get_project_metadata', description: 'Get project timestamps and language.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'list_chapters', description: 'List chapters for a novel project.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_chapter', description: 'Read a specific chapter by ID.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, chapterId: { type: 'string' } }, required: ['projectId', 'chapterId'] } },
  { name: 'search_manuscript', description: 'Search chapter titles, summaries, and prose.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, query: { type: 'string' } }, required: ['projectId', 'query'] } },
  { name: 'get_chapter_summary', description: 'Get chapter summary, objectives, and word count.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, chapterId: { type: 'string' } }, required: ['projectId', 'chapterId'] } },
  { name: 'get_word_count', description: 'Get total manuscript word count.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_story_guide', description: 'Read the Story Guide / Story Bible.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'search_story_guide', description: 'Search Story Guide rules.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, query: { type: 'string' } }, required: ['projectId', 'query'] } },
  { name: 'get_canon_facts', description: 'Get canon facts for a project.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_plot_threads', description: 'Get plot threads for a project.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'list_characters', description: 'List characters in a project.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_character', description: 'Get full character profile.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, characterId: { type: 'string' } }, required: ['projectId', 'characterId'] } },
  { name: 'search_characters', description: 'Search character profiles.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, query: { type: 'string' } }, required: ['projectId', 'query'] } },
  { name: 'analyze_character_consistency', description: 'Run deterministic character name & deceased-status continuity scan across chapters.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, characterId: { type: 'string' } }, required: ['projectId', 'characterId'] } },
  { name: 'get_world_information', description: 'List worldbuilding entries.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'get_timeline', description: 'Get timeline events.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'check_timeline_conflicts', description: 'Run deterministic timeline chronology and cast consistency checks.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'analyze_chapter_continuity', description: 'Run deterministic continuity scan for chapters, canon facts, repeated paragraphs, and open threads.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'compare_chapter_versions', description: 'Compare current chapter word count and stored revision snapshots.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, chapterId: { type: 'string' } }, required: ['projectId', 'chapterId'] } },
  { name: 'export_project', description: 'Export project, chapters, and Story Guide JSON.', readOnly: true, inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] } },
  { name: 'create_project', description: 'Create a new novel project with initialized Story Guide (requires write scope & approval).', readOnly: false, inputSchema: { type: 'object', properties: { title: { type: 'string' }, genre: { type: 'string' }, language: { type: 'string' } }, required: ['title'] } },
  { name: 'create_chapter', description: 'Create a new chapter (requires write scope & approval).', readOnly: false, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, chapterNumber: { type: 'number' } }, required: ['projectId'] } },
  { name: 'update_chapter', description: 'Update an existing chapter (requires write scope & approval).', readOnly: false, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, chapterId: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' } }, required: ['projectId', 'chapterId'] } },
  { name: 'update_character', description: 'Update a character profile (requires write scope & approval).', readOnly: false, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, characterId: { type: 'string' }, data: { type: 'object' } }, required: ['projectId', 'characterId', 'data'] } },
  { name: 'update_story_guide', description: 'Update Story Guide fields (requires write scope & approval).', readOnly: false, inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, data: { type: 'object' } }, required: ['projectId', 'data'] } },
];

function validateToolArguments(toolName: string, args: unknown): string | null {
  if (!toolName || typeof toolName !== 'string' || !toolName.trim()) {
    return 'Valid tool name is required.';
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Tool arguments must be a JSON object.';
  }
  if (MCP_NOT_IMPLEMENTED_TOOLS.has(toolName)) {
    return null;
  }
  const canonicalName = MCP_TOOL_ALIASES[toolName] || toolName;
  const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === canonicalName);
  if (!def) {
    return `Unknown tool name: ${toolName}`;
  }

  const schema: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: def.inputSchema.required,
    properties: Object.fromEntries(
      Object.entries(def.inputSchema.properties).map(([key, prop]) => [
        key,
        {
          type: prop.type as JsonSchema['type'],
          ...(prop.type === 'object' ? { additionalProperties: true } : {}),
          ...(prop.type === 'string' && def.inputSchema.required?.includes(key) ? { minLength: 1 } : {}),
        },
      ])
    ),
  };

  const validation = validateAgainstSchema(args, schema, { strict: true });
  if (!validation.valid) {
    const first = validation.errors[0];
    return `Invalid tool arguments (${first.path}): ${first.message}`;
  }

  const record = args as Record<string, any>;
  for (const reqKey of def.inputSchema.required || []) {
    const val = record[reqKey];
    const expectedType = def.inputSchema.properties[reqKey]?.type;
    if (expectedType === 'string' && typeof val === 'string' && !val.trim()) {
      return `Missing or empty required argument: ${reqKey}`;
    }
  }
  return null;
}

export function previewMCPWriteOperation(request: MCPToolRequest): { before: string; after: string; description: string } {
  const { toolName, arguments: args } = request;
  if (toolName === 'create_chapter') {
    const cleanContent = String(args.content || '').trim();
    return {
      before: '(New chapter does not exist yet)',
      after: `${args.title || 'New Chapter'}\n\n${cleanContent.slice(0, 300)}`,
      description: `Create chapter "${args.title || 'New Chapter'}" in project ${args.projectId}`,
    };
  }
  if (toolName === 'update_chapter' || toolName === 'save_chapter') {
    const chapters = StorageService.getChapters(args.projectId);
    const oldCh = chapters.find((c) => c.id === args.chapterId);
    const before = oldCh ? oldCh.content.slice(0, 300) : '(Chapter not found)';
    const after = String(args.content ?? oldCh?.content ?? '').slice(0, 300);
    return {
      before,
      after,
      description: `Update chapter ${oldCh?.chapterNumber ?? ''} (${args.title ?? oldCh?.title ?? args.chapterId})`,
    };
  }
  if (toolName === 'update_character') {
    const chars = StorageService.getCharacters(args.projectId);
    const oldChar = chars.find((c) => c.id === args.characterId);
    return {
      before: oldChar ? JSON.stringify(oldChar).slice(0, 250) : '(Character not found)',
      after: JSON.stringify(args.data || {}).slice(0, 250),
      description: `Update character ${oldChar?.name ?? args.characterId}`,
    };
  }
  if (toolName === 'update_story_guide') {
    const guide = StorageService.getStoryBible(args.projectId);
    return {
      before: JSON.stringify({ premise: guide.premise, setting: guide.setting }).slice(0, 250),
      after: JSON.stringify(args.data || {}).slice(0, 250),
      description: `Update Story Guide for project ${args.projectId}`,
    };
  }
  if (toolName === 'create_project') {
    return {
      before: '(Project does not exist yet)',
      after: `Title: ${args.title || 'New Novel'} (${args.genre || 'Fiction'})`,
      description: `Create new novel project "${args.title || 'New Novel'}"`,
    };
  }
  return {
    before: '',
    after: JSON.stringify(args || {}).slice(0, 250),
    description: `Execute ${toolName}`,
  };
}

export interface MCPPromptDefinition {
  name: string;
  description: string;
  arguments?: { name: string; description: string; required: boolean }[];
}

export const MCP_PROMPTS: MCPPromptDefinition[] = [
  {
    name: 'review_my_novel',
    description: 'Perform a comprehensive structural review of an active novel project.',
    arguments: [{ name: 'projectId', description: 'Project ID', required: true }],
  },
  {
    name: 'analyze_chapter_continuity',
    description: 'Check a specific chapter for logical or narrative continuity issues.',
    arguments: [
      { name: 'projectId', description: 'Project ID', required: true },
      { name: 'chapterId', description: 'Chapter ID', required: true },
    ],
  },
  {
    name: 'check_character_consistency',
    description: 'Analyze dialogue and actions for consistency against character profiles.',
    arguments: [{ name: 'projectId', description: 'Project ID', required: true }],
  },
  {
    name: 'find_timeline_contradictions',
    description: 'Cross-reference event dates and timeline milestones for schedule or narrative conflicts.',
    arguments: [{ name: 'projectId', description: 'Project ID', required: true }],
  },
  {
    name: 'prepare_next_chapter',
    description: 'Draft an outline and objectives for the subsequent chapter based on existing plot threads.',
    arguments: [{ name: 'projectId', description: 'Project ID', required: true }],
  },
];

export async function executeMCPTool(request: MCPToolRequest): Promise<MCPToolResponse> {
  const { toolName, arguments: args } = request;
  const argErr = validateToolArguments(toolName, args);
  if (argErr) {
    return { success: false, error: argErr };
  }

  try {
    switch (toolName) {
      case 'list_projects': {
        const novels = StorageService.getNovels();
        return {
          success: true,
          data: novels.map((n) => {
            const chs = StorageService.getChapters(n.id);
            const totalWords = chs.reduce((acc, c) => acc + (c.wordCount || 0), 0);
            return { id: n.id, title: n.title, genre: n.genre, wordCount: totalWords, targetWordCount: n.targetWordCount };
          }),
        };
      }
      case 'get_project': {
        const { projectId } = args;
        const novel = StorageService.getNovels().find((n) => n.id === projectId);
        if (!novel) return { success: false, error: `Project ${projectId} not found.` };
        return { success: true, data: novel };
      }
      case 'get_project_summary': {
        const { projectId } = args;
        const novel = StorageService.getNovels().find((n) => n.id === projectId);
        if (!novel) return { success: false, error: `Project ${projectId} not found.` };
        const chapters = StorageService.getChapters(projectId);
        const characters = StorageService.getCharacters(projectId);
        const totalWords = chapters.reduce((acc, c) => acc + (c.wordCount || 0), 0);
        return {
          success: true,
          data: {
            title: novel.title,
            genre: novel.genre,
            tone: novel.tone,
            wordCount: totalWords,
            targetWordCount: novel.targetWordCount,
            chapterCount: chapters.length,
            characterCount: characters.length,
          },
        };
      }
      case 'search_projects': {
        const { query } = args;
        const novels = StorageService.getNovels();
        const q = (query || '').toLowerCase();
        const matches = novels.filter((n) => n.title.toLowerCase().includes(q) || n.genre.toLowerCase().includes(q));
        return { success: true, data: matches };
      }
      case 'get_project_metadata': {
        const { projectId } = args;
        const novel = StorageService.getNovels().find((n) => n.id === projectId);
        if (!novel) return { success: false, error: `Project ${projectId} not found.` };
        return { success: true, data: { id: novel.id, createdAt: novel.createdAt, updatedAt: novel.updatedAt, language: novel.language } };
      }

      case 'list_chapters': {
        const { projectId } = args;
        const chapters = StorageService.getChapters(projectId);
        return { success: true, data: chapters.map((c) => ({ id: c.id, chapterNumber: c.chapterNumber, title: c.title, wordCount: c.wordCount, status: c.status })) };
      }
      case 'get_chapter': {
        const { projectId, chapterId } = args;
        const chapters = StorageService.getChapters(projectId);
        const chapter = chapters.find((c) => c.id === chapterId);
        if (!chapter) return { success: false, error: `Chapter ${chapterId} not found.` };
        return { success: true, data: chapter };
      }
      case 'search_manuscript': {
        const { projectId, query } = args;
        const chapters = StorageService.getChapters(projectId);
        const q = (query || '').toLowerCase();
        const results = chapters.filter((c) => c.title.toLowerCase().includes(q) || c.content.toLowerCase().includes(q) || (c.summary || '').toLowerCase().includes(q));
        return { success: true, data: results.map((c) => ({ chapterId: c.id, chapterNumber: c.chapterNumber, title: c.title })) };
      }
      case 'get_chapter_summary': {
        const { projectId, chapterId } = args;
        const chapters = StorageService.getChapters(projectId);
        const chapter = chapters.find((c) => c.id === chapterId);
        if (!chapter) return { success: false, error: `Chapter ${chapterId} not found.` };
        return { success: true, data: { chapterNumber: chapter.chapterNumber, title: chapter.title, summary: chapter.summary || '', objectives: chapter.objectives, wordCount: chapter.wordCount } };
      }
      case 'get_word_count': {
        const { projectId } = args;
        const chapters = StorageService.getChapters(projectId);
        const total = chapters.reduce((acc, c) => acc + (c.wordCount || 0), 0);
        return { success: true, data: { totalWordCount: total, chapterCount: chapters.length } };
      }

      case 'get_story_guide': {
        const { projectId } = args;
        const guide = StorageService.getStoryBible(projectId);
        return { success: true, data: guide };
      }
      case 'search_story_guide': {
        const { projectId, query } = args;
        const guide = StorageService.getStoryBible(projectId);
        const q = (query || '').toLowerCase();
        const matches = guide.storyRules.filter((r) => r.toLowerCase().includes(q));
        return { success: true, data: { premise: guide.premise, setting: guide.setting, matchingRules: matches } };
      }
      case 'get_canon_facts': {
        const { projectId } = args;
        const facts = StorageService.getCanonFacts(projectId);
        return { success: true, data: facts };
      }
      case 'get_plot_threads': {
        const { projectId } = args;
        const threads = StorageService.getPlotThreads(projectId);
        return { success: true, data: threads };
      }

      case 'list_characters': {
        const { projectId } = args;
        const chars = StorageService.getCharacters(projectId);
        return { success: true, data: chars.map((c) => ({ id: c.id, name: c.name, role: c.role, age: c.age, status: c.status, canonLocked: Boolean(c.canonLocked) })) };
      }
      case 'get_character': {
        const { projectId, characterId } = args;
        const chars = StorageService.getCharacters(projectId);
        const char = chars.find((c) => c.id === characterId);
        if (!char) return { success: false, error: `Character ${characterId} not found.` };
        return { success: true, data: char };
      }
      case 'search_characters': {
        const { projectId, query } = args;
        const chars = StorageService.getCharacters(projectId);
        const q = (query || '').toLowerCase();
        const matches = chars.filter((c) => c.name.toLowerCase().includes(q) || c.personality.toLowerCase().includes(q));
        return { success: true, data: matches };
      }
      case 'analyze_character_consistency': {
        const { projectId, characterId } = args;
        const chars = StorageService.getCharacters(projectId);
        const char = chars.find((c) => c.id === characterId);
        if (!char) return { success: false, error: `Character ${characterId} not found.` };
        const chapters = StorageService.getChapters(projectId);
        const timeline = StorageService.getTimeline(projectId);
        const guide = StorageService.getStoryBible(projectId);
        const scan = runDeterministicContinuityScan({
          chapters,
          characters: [char],
          canonFacts: StorageService.getCanonFacts(projectId),
          plotThreads: StorageService.getPlotThreads(projectId),
          timeline,
          dismissedIds: guide.dismissedContinuityIds,
        });
        const charFindings = scan.filter(
          (f) => f.category === 'Character Name Consistency' || f.category === 'Character Status' || f.category === 'Timeline Consistency'
        );
        const lowerName = char.name.trim().toLowerCase();
        const appearingChapters = chapters
          .filter((ch) => lowerName && ch.content.toLowerCase().includes(lowerName))
          .map((ch) => ({ chapterId: ch.id, chapterNumber: ch.chapterNumber, title: ch.title }));
        return {
          success: true,
          data: {
            characterId: char.id,
            characterName: char.name,
            canonLocked: Boolean(char.canonLocked),
            appearingChapters,
            findingCount: charFindings.length,
            findings: charFindings,
          },
        };
      }

      case 'get_world_information':
      case 'get_locations': {
        const { projectId } = args;
        const world = StorageService.getWorld(projectId);
        return { success: true, data: world };
      }
      case 'search_world_information': {
        const { projectId, query } = args;
        const world = StorageService.getWorld(projectId);
        const q = (query || '').toLowerCase();
        const matches = world.filter((w) => w.name.toLowerCase().includes(q) || w.description.toLowerCase().includes(q));
        return { success: true, data: matches };
      }
      case 'get_world_rules': {
        const { projectId } = args;
        const guide = StorageService.getStoryBible(projectId);
        return { success: true, data: guide.storyRules };
      }

      case 'get_timeline':
      case 'search_timeline': {
        const { projectId } = args;
        const timeline = StorageService.getTimeline(projectId);
        return { success: true, data: timeline };
      }
      case 'check_timeline_conflicts': {
        const { projectId } = args;
        const timeline = StorageService.getTimeline(projectId);
        const chapters = StorageService.getChapters(projectId);
        const characters = StorageService.getCharacters(projectId);
        const guide = StorageService.getStoryBible(projectId);
        const findings = runDeterministicContinuityScan({
          chapters,
          characters,
          canonFacts: StorageService.getCanonFacts(projectId),
          plotThreads: StorageService.getPlotThreads(projectId),
          timeline,
          dismissedIds: guide.dismissedContinuityIds,
        }).filter((f) => f.category === 'Timeline Consistency');

        return {
          success: true,
          data: {
            conflictCount: findings.length,
            timelineEvents: timeline.length,
            findings,
          },
        };
      }

      case 'analyze_chapter_continuity':
      case 'check_character_continuity':
      case 'check_plot_consistency':
      case 'find_unresolved_plot_threads':
      case 'analyze_repeated_phrases': {
        const { projectId } = args;
        const chapters = StorageService.getChapters(projectId);
        const characters = StorageService.getCharacters(projectId);
        const canonFacts = StorageService.getCanonFacts(projectId);
        const plotThreads = StorageService.getPlotThreads(projectId);
        const timeline = StorageService.getTimeline(projectId);
        const guide = StorageService.getStoryBible(projectId);
        const allFindings = runDeterministicContinuityScan({
          chapters,
          characters,
          canonFacts,
          plotThreads,
          timeline,
          dismissedIds: guide.dismissedContinuityIds,
        });
        const filteredFindings =
          toolName === 'analyze_repeated_phrases'
            ? allFindings.filter((f) => f.category === 'Repeated Paragraph')
            : toolName === 'check_character_continuity'
            ? allFindings.filter(
                (f) => f.category === 'Character Name Consistency' || f.category === 'Character Status'
              )
            : allFindings;
        const unresolved = plotThreads.filter((t) => t.status === 'open' || t.status === 'developing');
        return {
          success: true,
          data: {
            tool: toolName,
            findingCount: filteredFindings.length,
            findings: filteredFindings,
            unresolvedThreads: unresolved,
          },
        };
      }

      case 'create_draft':
      case 'revise_draft':
      case 'prepare_chapter_outline':
      case 'update_timeline': {
        return {
          success: false,
          error: `NOT_IMPLEMENTED: "${toolName}" is not executable via this local deterministic MCP connector.`,
        };
      }
      case 'compare_chapter_versions': {
        const { projectId, chapterId } = args;
        const chapters = StorageService.getChapters(projectId);
        const ch = chapters.find((c) => c.id === chapterId);
        if (!ch) return { success: false, error: `Chapter not found.` };
        return {
          success: true,
          data: {
            currentWordCount: ch.wordCount,
            revisionsCount: (ch.revisions || []).length,
            latestRevisionTimestamp: ch.revisions?.[0]?.timestamp || null,
          },
        };
      }

      case 'create_chapter': {
        const { projectId, title, content, chapterNumber } = args;
        const chapters = StorageService.getChapters(projectId);
        const nextNum = chapterNumber || chapters.length + 1;
        const cleanContent = (content || '').trim();
        const newCh: Chapter = {
          id: `chap-${Date.now()}`,
          novelId: projectId,
          chapterNumber: nextNum,
          title: title || `Chapter ${nextNum}`,
          summary: '',
          objectives: '',
          scenePlanning: '',
          content: cleanContent,
          wordCount: cleanContent ? cleanContent.split(/\s+/).length : 0,
          status: 'Drafting',
          revisions: [],
          branches: [],
          updatedAt: Date.now(),
        };
        const next = [...chapters, newCh];
        await StorageService.saveChapters(projectId, next);
        return { success: true, data: { createdChapterId: newCh.id, chapterNumber: nextNum } };
      }
      case 'update_chapter':
      case 'save_chapter': {
        const { projectId, chapterId, content, title } = args;
        const chapters = StorageService.getChapters(projectId);
        const index = chapters.findIndex((c) => c.id === chapterId);
        if (index === -1) return { success: false, error: `Chapter ${chapterId} not found.` };
        const oldCh = chapters[index];
        const nextContent = content !== undefined ? content : oldCh.content;
        const nextTitle = title !== undefined ? title : oldCh.title;
        const wordCount = nextContent ? nextContent.split(/\s+/).length : 0;

        const updatedCh: Chapter = {
          ...oldCh,
          title: nextTitle,
          content: nextContent,
          wordCount,
          revisions: [{ id: `rev-${Date.now()}`, timestamp: Date.now(), content: oldCh.content, summary: 'MCP Connector update' }, ...(oldCh.revisions || [])],
          updatedAt: Date.now(),
        };
        chapters[index] = updatedCh;
        await StorageService.saveChapters(projectId, chapters);
        return {
          success: true,
          data: { chapterId, updatedWordCount: wordCount },
          previewDiff: {
            before: oldCh.content.slice(0, 200),
            after: nextContent.slice(0, 200),
            description: `Updated chapter ${updatedCh.chapterNumber}: ${updatedCh.title}`,
          },
        };
      }
      case 'update_character': {
        const { projectId, characterId, data } = args;
        const chars = StorageService.getCharacters(projectId);
        const index = chars.findIndex((c) => c.id === characterId);
        if (index === -1) return { success: false, error: `Character not found.` };
        chars[index] = {
          ...chars[index],
          ...data,
          id: chars[index].id,
          novelId: projectId,
        };
        await StorageService.saveCharacters(projectId, chars);
        return { success: true, data: chars[index] };
      }
      case 'update_story_guide': {
        const { projectId, data } = args;
        const guide = StorageService.getStoryBible(projectId);
        const updated = { ...guide, ...data, novelId: projectId };
        await StorageService.saveStoryBible(updated);
        return { success: true, data: updated };
      }
      case 'create_project': {
        const { title, genre, language } = args;
        const id = `novel-${Date.now()}`;
        const newNovel: Novel = {
          id,
          title: title || 'New Novel',
          genre: genre || 'Fiction',
          language: language || 'English',
          tone: 'Neutral',
          writingStyle: 'Standard',
          synopsis: '',
          targetWordCount: 50000,
          targetChapters: 20,
          status: 'Drafting',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        const bible = {
          ...createEmptyStoryGuide(id),
          genre: newNovel.genre,
        };
        await StorageService.createProjectBundle({
          novel: newNovel,
          bible,
          characters: [],
          world: [],
          research: [],
          timeline: [],
          chapters: [],
        });
        return { success: true, data: { projectId: id, title: newNovel.title } };
      }

      case 'export_project': {
        const { projectId } = args;
        const novel = StorageService.getNovels().find((n) => n.id === projectId);
        if (!novel) return { success: false, error: `Project not found.` };
        const chapters = StorageService.getChapters(projectId);
        const guide = StorageService.getStoryBible(projectId);
        return { success: true, data: { novel, chapters, guide } };
      }
      default:
        return { success: false, error: `Unknown tool name: ${toolName}` };
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
