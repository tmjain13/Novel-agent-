import { AIMode, Novel, StoryBible, Character, Chapter, AIProviderId } from '../types';
import {
  generateWithProvider,
  testProviderConnection,
  GenerateOptions,
  GenerateResult,
} from './ai/providerRegistry';

export const AIService = {
  async testConnection(
    apiKey: string,
    modelName: string = 'gemini-2.5-flash',
    providerId: AIProviderId = 'gemini',
    baseUrl?: string
  ): Promise<{ success: boolean; message: string }> {
    return testProviderConnection(providerId, apiKey, modelName, baseUrl);
  },

  async runTask(options: {
    providerId: AIProviderId;
    apiKey: string;
    baseUrl?: string;
    modelName: string;
    mode: AIMode;
    prompt: string;
    contextText: string;
    temperature?: number;
    signal?: AbortSignal;
    onToken?: (partial: string) => void;
    customSystemDirective?: string;
    usageContext?: GenerateOptions['usageContext'];
  }): Promise<GenerateResult> {
    const {
      providerId,
      apiKey,
      baseUrl,
      modelName,
      mode,
      prompt,
      contextText,
      temperature = 0.7,
      signal,
      onToken,
      customSystemDirective,
      usageContext,
    } = options;

    const modeDirectives: Record<AIMode, string> = {
      planner:
        'You are operating in PLANNER mode. Help the author brainstorm, structure plots, develop characters, organize timelines, and refine worldbuilding without inventing unverified real-world citations.',
      writer:
        'You are operating in WRITER mode. Draft or continue vivid, cohesive narrative prose matching the author’s tone, POV, and existing chapter context.',
      editor:
        'You are operating in EDITOR mode. Provide clear, actionable critique on grammar, clarity, pacing, dialogue, repetition, and continuity contradictions without altering the manuscript directly.',
    };

    const systemPrompt = customSystemDirective
      ? `${customSystemDirective}\n\n${contextText}`
      : `${modeDirectives[mode]}\n\n${contextText}`;

    return generateWithProvider({
      providerId,
      apiKey,
      baseUrl,
      model: modelName,
      systemPrompt,
      userPrompt: prompt,
      temperature,
      signal,
      onToken,
      usageContext,
    });
  },

  // Backward-compatible method preserving existing callers
  async generateContent(options: {
    apiKey: string;
    modelName: string;
    mode: AIMode;
    prompt: string;
    novel: Novel;
    bible?: StoryBible;
    characters?: Character[];
    currentChapter?: Chapter;
  }): Promise<string> {
    const contextText = this.buildLegacyContextText(options);
    const res = await this.runTask({
      providerId: 'gemini',
      apiKey: options.apiKey,
      modelName: options.modelName || 'gemini-2.5-flash',
      mode: options.mode,
      prompt: options.prompt,
      contextText,
    });
    return res.text;
  },

  buildLegacyContextText(options: {
    mode: AIMode;
    novel: Novel;
    bible?: StoryBible;
    characters?: Character[];
    currentChapter?: Chapter;
  }): string {
    const { mode, novel, bible, characters, currentChapter } = options;
    let text = `Project: "${novel.title}" (${novel.genre})\nTone: ${novel.tone} | Style: ${novel.writingStyle}\n`;
    if (bible && bible.novelId === novel.id) {
      text += `\n[STORY GUIDE]\nPremise: ${bible.premise}\nSetting: ${bible.setting}\nRules: ${bible.storyRules.join('; ')}\n`;
    }
    if (characters && characters.length > 0) {
      const safeChars = characters.filter((c) => c.novelId === novel.id);
      if (safeChars.length > 0) {
        text +=
          `\n[CHARACTERS]\n` +
          safeChars.map((c) => `- ${c.name} (${c.role}, Age ${c.age}): ${c.personality} | Motivation: ${c.motivation}`).join('\n') +
          '\n';
      }
    }
    if (currentChapter && currentChapter.novelId === novel.id && mode === 'writer') {
      text += `\n[CURRENT CHAPTER CONTEXT]\nChapter ${currentChapter.chapterNumber}: ${currentChapter.title}\nObjectives: ${currentChapter.objectives}\nScene Planning: ${currentChapter.scenePlanning}\nExisting Draft:\n${currentChapter.content}\n`;
    }
    return text;
  },

  buildManualPromptFromContext(mode: AIMode, prompt: string, contextText: string): string {
    return `=== AI NOVEL STUDIO PROMPT (${mode.toUpperCase()} MODE) ===\n\n${contextText}\n\n[USER INSTRUCTION]\n${prompt}\n\n=== END PROMPT ===`;
  },

  buildManualPrompt(options: {
    mode: AIMode;
    prompt: string;
    novel: Novel;
    bible?: StoryBible;
    characters?: Character[];
    currentChapter?: Chapter;
  }): string {
    const contextText = this.buildLegacyContextText(options);
    return this.buildManualPromptFromContext(options.mode, options.prompt, contextText);
  },
};
