export type ProjectType =
  | 'novel'
  | 'short-story'
  | 'screenplay'
  | 'manga'
  | 'non-fiction'
  | 'worldbuilding'
  | 'custom';

export type AIProviderId =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'groq'
  | 'mistral'
  | 'deepseek'
  | 'openai-compatible'
  | 'ollama';

export type AIMode = 'planner' | 'writer' | 'editor';

export type WritingTaskType =
  | 'planner'
  | 'writer'
  | 'editor'
  | 'continuity'
  | 'writers-room';

export interface TaskRoutePreference {
  providerId: AIProviderId;
  model: string;
}

export interface ProjectAIPreferences {
  defaultProviderId?: AIProviderId;
  defaultModel?: string;
  taskRouting?: Partial<Record<WritingTaskType, TaskRoutePreference>>;
}

export interface WritingPreferences {
  targetChapterWords?: number;
  dailyWordGoal?: number;
  dailyWordsLog?: Record<string, number>;
  defaultPerspective?: string;
  styleNotes?: string;
}

export interface Novel {
  id: string;
  title: string;
  genre: string;
  subgenre?: string;
  language: string;
  projectType?: ProjectType;
  coverColor?: string;
  synopsis: string;
  targetWordCount: number;
  targetChapters: number;
  tone: string;
  writingStyle: string;
  status: 'Planning' | 'Drafting' | 'Editing' | 'Completed';
  pinned?: boolean;
  archived?: boolean;
  isSample?: boolean;
  writingPreferences?: WritingPreferences;
  aiPreferences?: ProjectAIPreferences;
  lastOpenedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CustomGuideSection {
  id: string;
  title: string;
  category: string;
  content: string;
}

export type RelationshipType =
  | 'Family'
  | 'Friendship'
  | 'Rivalry'
  | 'Romance'
  | 'Mentorship'
  | 'Conflict'
  | 'Custom';

export interface CharacterRelationship {
  id: string;
  fromCharacterId: string;
  toCharacterId: string;
  type: RelationshipType;
  label?: string;
  notes?: string;
  evolution?: string;
}

export interface StoryBible {
  novelId: string;
  premise: string;
  genre?: string;
  subgenre?: string;
  themes: string[];
  setting: string;
  narrativePerspective: string;
  conflicts?: string;
  mysteries?: string;
  unresolvedThreads?: string;
  glossary?: string;
  civilizations?: string;
  cultures?: string;
  geography?: string;
  languages?: string;
  history?: string;
  familyTrees?: string;
  politicalSystems?: string;
  scienceTech?: string;
  magicSystems?: string;
  mythology?: string;
  socialStructures?: string;
  storyRules: string[];
  importantFacts: string[];
  writingConstraints: string[];
  customSections?: CustomGuideSection[];
  characterRelationships?: CharacterRelationship[];
  dismissedContinuityIds?: string[];
}

export interface Character {
  id: string;
  novelId: string;
  name: string;
  role: 'Protagonist' | 'Antagonist' | 'Supporting' | 'Minor';
  archetype?: string;
  age: string;
  appearance: string;
  personality: string;
  motivation: string;
  background: string;
  relationships: string;
  voiceStyle?: string;
  firstAppearance?: string;
  status?: 'Active' | 'Archived' | 'Deceased' | 'Unknown';
  archived?: boolean;
  arc: string;
  developmentNotes?: string;
  secrets: string;
  notes: string;
  canonLocked?: boolean;
  attribution?: string;
}

export interface WorldBuildingItem {
  id: string;
  novelId: string;
  category:
    | 'Location'
    | 'Culture'
    | 'History'
    | 'Organization'
    | 'Rule'
    | 'Geography'
    | 'Technology'
    | 'Magic'
    | 'Mythology'
    | 'Politics';
  name: string;
  description: string;
  significance: string;
}

export interface ResearchItem {
  id: string;
  novelId: string;
  question: string;
  findings: string;
  sourceTitle: string;
  sourceUrl: string;
  author: string;
  publicationDate: string;
  notes: string;
  verified: boolean;
}

export interface TimelineEvent {
  id: string;
  novelId: string;
  actOrPhase: string;
  title: string;
  description: string;
  chronologyOrder: number;
  charactersInvolved: string[];
}

export interface ChapterRevision {
  id: string;
  timestamp: number;
  content: string;
  summary: string;
}

export interface WhatIfBranch {
  id: string;
  title: string;
  description: string;
  content: string;
  createdAt: number;
}

export interface Chapter {
  id: string;
  novelId: string;
  chapterNumber: number;
  title: string;
  summary?: string;
  summaryStatus?: 'manual' | 'ai-draft' | 'user-approved';
  objectives: string;
  scenePlanning: string;
  content: string;
  wordCount: number;
  status: 'Outline' | 'Drafting' | 'Review' | 'Final';
  revisions: ChapterRevision[];
  branches?: WhatIfBranch[];
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  providerId?: AIProviderId | 'manual';
  model?: string;
  mode?: AIMode;
  contextSummary?: string;
  savedAsDraft?: boolean;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  mode: AIMode;
  pinned?: boolean;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface CanonFact {
  id: string;
  projectId: string;
  category: 'Character' | 'Timeline' | 'Location' | 'World Rule' | 'Relationship' | 'Fact';
  statement: string;
  locked: boolean;
  approvedExceptions?: string[];
  sourceChapterId?: string;
  createdAt: number;
}

export interface PlotThread {
  id: string;
  projectId: string;
  title: string;
  type: 'mystery' | 'conflict' | 'foreshadowing' | 'goal' | 'promise' | 'reveal';
  status: 'open' | 'developing' | 'resolved';
  description: string;
  introducedChapter?: string;
  resolvedChapter?: string;
}

export interface StyleProfile {
  projectId: string;
  sampleExcerpt: string;
  sentenceLength: string;
  vocabulary: string;
  narrativeVoice: string;
  dialogueStyle: string;
  tone: string;
  descriptionDensity: string;
  pacing: string;
  customNotes: string;
}

export interface ProjectFile {
  id: string;
  projectId: string;
  name: string;
  mimeType: string;
  content: string;
  size: number;
  attribution?: string;
  createdAt: number;
}

export interface WriterRole {
  id: string;
  name: string;
  focus: string;
  systemPrompt: string;
  isCustom?: boolean;
}

export type ProviderConnectionStatus =
  | 'Verified Working'
  | 'Configured, Not Tested'
  | 'Requires Compatible Endpoint';

export type ConnectionErrorCategory =
  | 'invalid-key'
  | 'quota-limit'
  | 'cors-blocked'
  | 'provider-unavailable'
  | 'model-unavailable'
  | 'offline'
  | 'timeout'
  | 'cancelled'
  | 'unknown';

export interface ProviderConfig {
  providerId: AIProviderId;
  baseUrl?: string;
  defaultModel: string;
  recentModels: string[];
  favoriteModels?: string[];
  connectionStatus?: 'untested' | 'connected' | 'error';
  lastTestedAt?: number;
  lastErrorCategory?: ConnectionErrorCategory;
  lastErrorSummary?: string;
}

export interface GlobalAIState {
  defaultProviderId: AIProviderId;
  providers: Record<AIProviderId, ProviderConfig>;
  taskRouting: Partial<Record<WritingTaskType, TaskRoutePreference>>;
  temperature: number;
}

export interface AIUsageRecord {
  id: string;
  timestamp: number;
  providerId: AIProviderId;
  model: string;
  projectId?: string;
  projectTitle?: string;
  task: WritingTaskType | 'compare' | 'test';
  success: boolean;
  errorMessage?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  latencyMs: number;
}

// Legacy compatibility interface for older modules if referenced
export interface AISettings {
  provider: 'gemini' | 'none';
  apiKey: string;
  modelName: string;
  temperature: number;
}
