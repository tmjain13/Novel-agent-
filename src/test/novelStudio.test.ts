import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import {
  StorageService,
  resetStorageStateForTests,
  formatStorageError,
  generateCollisionSafeProjectId,
} from '../db/storage';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { MCPClientService } from '../services/mcp/mcpClient';
import { A2AAdapter } from '../services/mcp/a2aAdapter';
import { RemoteMCPServerService, computeS256CodeChallenge } from '../services/mcp/remoteMcpServer';
import mcpWorker, { resetWorkerMemoryStateForTests, RemoteStorageProvider } from '../../worker/mcpWorker';
import { GoogleDriveAdapter } from '../services/storage/storageAdapter';
import {
  GOOGLE_DRIVE_BYOS_SCOPES,
  getGoogleDriveAccessToken,
  setGoogleDriveAccessTokenForTests,
  disconnectGoogleDriveBYOS,
} from '../services/storage/googleDriveAuth';
import { AIService } from '../services/aiService';
import { buildProjectContext } from '../services/contextEngine';
import {
  scrubApiKey,
  normalizeProviderError,
  getProviderConnectionStatus,
  generateWithProvider,
  listProviderModels,
  runGuidedProviderDiagnostic,
  PROVIDER_CATALOG,
} from '../services/ai/providerRegistry';
import {
  detectBrowserCapabilities,
  copyTextSafely,
  sanitizeExternalUrl,
  countWordsFast,
} from '../utils/browserCapabilities';
import {
  collectBetaDiagnosticReport,
  serializeSanitizedDiagnosticReport,
  APP_BETA_VERSION,
} from '../utils/betaDiagnostics';
import { UsageTracker } from '../services/ai/usageTracker';
import { STARTER_PACKS, createRecordsFromStarterPack } from '../data/starterPacks';
import { runDeterministicContinuityScan } from '../components/modules/StoryIntelligenceTab';
import {
  formatManuscriptHtml,
  formatCharactersCsv,
  formatTimelineCsv,
  buildSingleProjectExportJson,
} from '../components/ExportModal';
import { buildDocxBytes, inspectStoreZipEntries } from '../utils/docxExport';
import { isAppleMobileDevice } from '../hooks/usePWA';
import { useDialogAccessibility, resolveFocusTrapTarget } from '../hooks/useDialogAccessibility';
import {
  Novel,
  StoryBible,
  Character,
  Chapter,
  CanonFact,
  PlotThread,
  TimelineEvent,
  AIProviderId,
} from '../types';

const geminiMockState = vi.hoisted(() => ({
  generateContent: vi.fn(),
  generateContentStream: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class MockGoogleGenAI {
    models = {
      generateContent: geminiMockState.generateContent,
      generateContentStream: geminiMockState.generateContentStream,
    };
  },
}));

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in store ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    get length() {
      return Object.keys(store).length;
    },
  };
})();
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, configurable: true });

async function deleteTestDatabase() {
  resetStorageStateForTests();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('ai_novel_studio_db');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

describe('Novel Agent — Real IndexedDB, Security, Isolation & Context Suite', () => {
  beforeEach(async () => {
    localStorage.clear();
    geminiMockState.generateContent.mockReset();
    geminiMockState.generateContentStream.mockReset();
    await deleteTestDatabase();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Persists projects, chapters, and Story Guides in real IndexedDB across simulated reload', async () => {
    await StorageService.ensureInitialized();

    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, 'proj-1', 'Winter Lantern', 'Mystery', 'English');
    bundle.chapters[0].content = 'The lantern flickered once at midnight.';
    bundle.chapters[0].wordCount = 6;
    await StorageService.createProjectBundle(bundle);

    // Simulate full browser reload by wiping in-memory cache without deleting IndexedDB
    resetStorageStateForTests();
    expect(StorageService.getNovels()).toHaveLength(0);

    const report = await StorageService.ensureInitialized();
    expect(report.migrated).toBe(true);
    const loadedNovels = StorageService.getNovels();
    expect(loadedNovels).toHaveLength(1);
    expect(loadedNovels[0].title).toBe('Winter Lantern');

    const loadedChapters = StorageService.getChapters('proj-1');
    expect(loadedChapters).toHaveLength(1);
    expect(loadedChapters[0].content).toBe('The lantern flickered once at midnight.');
  });

  it('2. Migrates legacy localStorage records into IndexedDB atomically without duplication', async () => {
    const legacyNovel: Novel = {
      id: 'legacy-1',
      title: 'Legacy Chronicle',
      genre: 'Historical',
      language: 'English',
      synopsis: 'Old data',
      targetWordCount: 50000,
      targetChapters: 12,
      tone: 'Calm',
      writingStyle: 'Classic',
      status: 'Drafting',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const legacyChapter: Chapter = {
      id: 'legacy-ch-1',
      novelId: 'legacy-1',
      chapterNumber: 1,
      title: 'Opening',
      objectives: 'Begin',
      scenePlanning: 'Harbor scene',
      content: 'Salt hung in the harbor air.',
      wordCount: 6,
      status: 'Drafting',
      revisions: [],
      updatedAt: 1000,
    };

    localStorage.setItem('novel_studio_novels', JSON.stringify([legacyNovel]));
    localStorage.setItem('novel_studio_chapters', JSON.stringify({ 'legacy-1': [legacyChapter] }));
    localStorage.setItem('novel_studio_active_id', 'legacy-1');

    const firstBoot = await StorageService.ensureInitialized();
    expect(firstBoot.migrated).toBe(true);
    expect(StorageService.getNovels()).toHaveLength(1);
    expect(StorageService.getNovels()[0].title).toBe('Legacy Chronicle');
    expect(StorageService.getChapters('legacy-1')[0].content).toBe('Salt hung in the harbor air.');

    // Legacy localStorage remains untouched until owner clears, and second boot must NOT duplicate
    expect(localStorage.getItem('novel_studio_novels')).toBeTruthy();

    resetStorageStateForTests();
    const secondBoot = await StorageService.ensureInitialized();
    expect(secondBoot.migrated).toBe(true);
    expect(StorageService.getNovels()).toHaveLength(1);
  });

  it('3. Recovers cleanly from corrupted legacy localStorage JSON without throwing', async () => {
    localStorage.setItem('novel_studio_novels', '{bad-json');
    const report = await StorageService.ensureInitialized();
    expect(report.migrated).toBe(true);
    expect(StorageService.getNovels()).toEqual([]);
  });

  it('4. Keeps API keys strictly in session RAM (never in localStorage, IndexedDB, exports, or errors)', async () => {
    await StorageService.ensureInitialized();
    const secretGemini = 'AIzaSyFakeSecretKey987654321000';
    const secretOpenAI = 'sk-proj-FakeOpenAISecretKey987654321';

    StorageService.setProviderApiKey('gemini', secretGemini);
    StorageService.setProviderApiKey('openai', secretOpenAI);

    expect(StorageService.getProviderApiKey('gemini')).toBe(secretGemini);
    expect(StorageService.getConnectedProviders()).toEqual(['gemini', 'openai']);

    // Verify localStorage has zero keys
    for (let i = 0; i < localStorage.length; i++) {
      const val = localStorage.getItem(localStorage.key(i)!) || '';
      expect(val).not.toContain(secretGemini);
      expect(val).not.toContain(secretOpenAI);
    }

    // Verify IndexedDB preferences store has zero keys
    const gState = StorageService.getGlobalAIState();
    await StorageService.saveGlobalAIState(gState);
    const exported = await StorageService.exportAllDataAsync();
    expect(exported).not.toContain(secretGemini);
    expect(exported).not.toContain(secretOpenAI);

    // Verify scrubApiKey redacts secrets from error strings
    const scrubbed = scrubApiKey(
      `Request failed with key ${secretGemini} and header ${secretOpenAI}`,
      secretGemini
    );
    expect(scrubbed).not.toContain(secretGemini);
    expect(scrubbed).not.toContain(secretOpenAI);

    // Simulate refresh -> clears session RAM keys
    resetStorageStateForTests();
    await StorageService.ensureInitialized();
    expect(StorageService.getProviderApiKey('gemini')).toBe('');
    expect(StorageService.getConnectedProviders()).toEqual([]);
  });

  it('5. Enforces strict multi-project isolation in storage and Smart Context Engine', async () => {
    await StorageService.ensureInitialized();

    const novelA: Novel = {
      id: 'alpha',
      title: 'Alpha Project',
      genre: 'Sci-Fi',
      language: 'English',
      synopsis: 'Orbital station mystery.',
      targetWordCount: 50000,
      targetChapters: 10,
      tone: 'Crisp',
      writingStyle: 'Direct',
      status: 'Drafting',
      createdAt: 1,
      updatedAt: 1,
    };
    const novelB: Novel = {
      id: 'beta',
      title: 'Beta Project',
      genre: 'Fantasy',
      language: 'English',
      synopsis: 'Secret dragon kingdom.',
      targetWordCount: 60000,
      targetChapters: 12,
      tone: 'Lyrical',
      writingStyle: 'Rich',
      status: 'Planning',
      createdAt: 2,
      updatedAt: 2,
    };
    await StorageService.saveNovels([novelA, novelB]);

    const guideA: StoryBible = {
      novelId: 'alpha',
      premise: 'Station Seven loses contact.',
      themes: ['Isolation'],
      setting: 'Low orbit',
      narrativePerspective: 'Third',
      storyRules: ['No FTL travel'],
      importantFacts: [],
      writingConstraints: [],
    };
    const guideB: StoryBible = {
      novelId: 'beta',
      premise: 'Dragons guard the silver mountain.',
      themes: ['Honor'],
      setting: 'Silver Mountain',
      narrativePerspective: 'First',
      storyRules: ['Dragonfire melts iron'],
      importantFacts: [],
      writingConstraints: [],
    };
    await StorageService.saveStoryBible(guideA);
    await StorageService.saveStoryBible(guideB);

    const charA: Character = {
      id: 'c-a',
      novelId: 'alpha',
      name: 'Nadia Okafor',
      role: 'Protagonist',
      age: '35',
      appearance: 'Flight suit',
      personality: 'Calm',
      motivation: 'Repair the antenna',
      background: '',
      relationships: '',
      arc: '',
      secrets: '',
      notes: '',
    };
    const charB: Character = {
      id: 'c-b',
      novelId: 'beta',
      name: 'Lord Ignis',
      role: 'Antagonist',
      age: '200',
      appearance: 'Gold armor',
      personality: 'Fierce',
      motivation: 'Rule the peak',
      background: '',
      relationships: '',
      arc: '',
      secrets: '',
      notes: '',
    };
    await StorageService.saveCharacters('alpha', [charA]);
    await StorageService.saveCharacters('beta', [charB]);

    const canonB: CanonFact = {
      id: 'f-b',
      projectId: 'beta',
      category: 'World Rule',
      statement: 'BETA_SECRET_DRAGON_FACT',
      locked: true,
      createdAt: 10,
    };

    // Pass mixed records from both projects into buildProjectContext for Project Alpha — verify Beta is stripped!
    const ctx = buildProjectContext({
      project: novelA,
      guide: guideA,
      characters: [charA, charB],
      canonFacts: [canonB],
      selection: {
        includeProjectMeta: true,
        includeStoryGuide: true,
        selectedCharacterIds: ['c-a', 'c-b'],
        includeChapterContent: false,
        includePreviousSummary: false,
        includeTimeline: false,
        includeWorld: false,
        includeResearch: false,
        includeCanonFacts: true,
        includeStyleProfile: false,
        selectedFileIds: [],
      },
    });

    expect(ctx.text).toContain('Alpha Project');
    expect(ctx.text).toContain('Nadia Okafor');
    expect(ctx.text).not.toContain('Lord Ignis');
    expect(ctx.text).not.toContain('BETA_SECRET_DRAGON_FACT');
    expect(ctx.text).not.toContain('Silver Mountain');

    // Also verify empty projects never inherit demo data
    expect(StorageService.getCharacters('fresh-empty-id')).toEqual([]);
    expect(StorageService.getStoryBible('fresh-empty-id').premise).toBe('');
  });

  it('6. Exports and transactionally restores backup JSON from IndexedDB', async () => {
    await StorageService.ensureInitialized();
    const pack = STARTER_PACKS.find((p) => p.id === 'mystery')!;
    const bundle = createRecordsFromStarterPack(pack, 'proj-m', 'Harbor Watch', 'Mystery', 'English');
    await StorageService.createProjectBundle(bundle);

    const backup = await StorageService.exportAllDataAsync();
    const parsed = JSON.parse(backup);
    expect(parsed.schemaVersion).toBe(3);
    expect(parsed.novels).toHaveLength(1);

    // Wipe DB and restore
    await deleteTestDatabase();
    await StorageService.ensureInitialized();
    expect(StorageService.getNovels()).toHaveLength(0);

    const ok = await StorageService.importAllData(backup);
    expect(ok).toBe(true);
    expect(StorageService.getNovels()).toHaveLength(1);
    expect(StorageService.getNovels()[0].title).toBe('Harbor Watch');
  });

  it('7. Builds Writer Mode manual prompt with chapter planning and prose context', () => {
    const novel: Novel = {
      id: 'novel-test',
      title: 'Test Novel',
      genre: 'Mystery',
      language: 'English',
      synopsis: 'Test synopsis',
      targetWordCount: 10000,
      targetChapters: 5,
      tone: 'Suspenseful',
      writingStyle: 'Noir',
      status: 'Drafting',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const chapter: Chapter = {
      id: 'ch-1',
      novelId: 'novel-test',
      chapterNumber: 1,
      title: 'The Rain',
      objectives: 'Introduce detective',
      scenePlanning: 'Scene 1: Office rain',
      content: 'It was raining in Seattle.',
      wordCount: 5,
      status: 'Drafting',
      revisions: [],
      updatedAt: Date.now(),
    };

    const promptText = AIService.buildManualPrompt({
      mode: 'writer',
      prompt: 'Continue the scene.',
      novel,
      currentChapter: chapter,
    });

    expect(promptText).toContain('The Rain');
    expect(promptText).toContain('It was raining in Seattle.');
    expect(promptText).toContain('Scene 1: Office rain');
  });

  it('8. Verifies PWA manifest and Service Worker AI-API caching exclusions and local icons', () => {
    const swPath = path.resolve(process.cwd(), 'public/sw.js');
    const manifestPath = path.resolve(process.cwd(), 'public/manifest.json');
    const sw = fs.readFileSync(swPath, 'utf-8');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));

    // Verify all external AI provider hosts are explicitly excluded from Service Worker caching
    [
      'generativelanguage.googleapis.com',
      'api.openai.com',
      'api.anthropic.com',
      'openrouter.ai',
      'api.groq.com',
      'api.mistral.ai',
      'api.deepseek.com',
    ].forEach((host) => {
      expect(sw).toContain(host);
    });

    // Verify no remote Unsplash icon dependency remains and all local icons exist
    expect(JSON.stringify(manifest)).not.toContain('unsplash.com');
    for (const icon of manifest.icons) {
      const iconFile = path.resolve(process.cwd(), 'public', icon.src.replace(/^\//, ''));
      expect(fs.existsSync(iconFile)).toBe(true);
    }
  });

  it('9. Runs deterministic Continuity Guardian scan and respects approved canon exceptions', () => {
    const chapters: Chapter[] = [
      {
        id: 'ch-1',
        novelId: 'p1',
        chapterNumber: 1,
        title: 'Arrival',
        objectives: '',
        scenePlanning: '',
        content: 'elena arrived at the tower. The sword was not silver at dusk.',
        wordCount: 12,
        status: 'Drafting',
        revisions: [],
        updatedAt: 1,
      },
      {
        id: 'ch-2',
        novelId: 'p1',
        chapterNumber: 2,
        title: 'Empty Next',
        objectives: '',
        scenePlanning: '',
        content: '',
        wordCount: 0,
        status: 'Outline',
        revisions: [],
        updatedAt: 2,
      },
    ];
    const characters: Character[] = [
      {
        id: 'char-1',
        novelId: 'p1',
        name: 'Elena',
        role: 'Protagonist',
        age: '28',
        appearance: '',
        personality: '',
        motivation: '',
        background: '',
        relationships: '',
        arc: '',
        secrets: '',
        notes: '',
        canonLocked: true,
        status: 'Deceased',
        firstAppearance: 'Ch. 3: Later',
      },
    ];
    const canonFacts: CanonFact[] = [
      {
        id: 'cf-1',
        projectId: 'p1',
        category: 'World Rule',
        statement: 'The blade is always forged of silver',
        locked: true,
        createdAt: 1,
      },
    ];
    const plotThreads: PlotThread[] = [
      {
        id: 'pt-1',
        projectId: 'p1',
        title: 'Who opened the north gate?',
        type: 'mystery',
        status: 'open',
        description: '',
      },
    ];

    const findings = runDeterministicContinuityScan({ chapters, characters, canonFacts, plotThreads });
    expect(findings.some((f) => f.category === 'Character Name Consistency' && f.severity === 'Confirmed Error')).toBe(true);
    expect(findings.some((f) => f.category === 'Character Status')).toBe(true);
    expect(findings.some((f) => f.id === 'find-canon-ch-1-cf-1')).toBe(true);
    expect(findings.some((f) => f.id === 'find-empty-ch-2')).toBe(true);
    expect(findings.some((f) => f.id === 'find-threads-open')).toBe(true);

    // Approving canon exception suppresses that canon conflict for ch-1
    const withException = runDeterministicContinuityScan({
      chapters,
      characters,
      canonFacts: [{ ...canonFacts[0], approvedExceptions: ['ch-1'] }],
      plotThreads,
    });
    expect(withException.some((f) => f.id === 'find-canon-ch-1-cf-1')).toBe(false);
  });

  it('10. Evaluates honest 3-tier provider connection statuses', () => {
    expect(
      getProviderConnectionStatus(
        'gemini',
        { providerId: 'gemini', defaultModel: 'gemini-2.5-flash', recentModels: [], connectionStatus: 'connected' },
        true
      )
    ).toBe('Verified Working');

    expect(
      getProviderConnectionStatus(
        'gemini',
        { providerId: 'gemini', defaultModel: 'gemini-2.5-flash', recentModels: [], connectionStatus: 'untested' },
        true
      )
    ).toBe('Configured, Not Tested');

    expect(
      getProviderConnectionStatus(
        'openai-compatible',
        { providerId: 'openai-compatible', baseUrl: '', defaultModel: '', recentModels: [] },
        false
      )
    ).toBe('Requires Compatible Endpoint');
  });

  it('11. Generates escaped HTML, CSV tables, and strictly isolated single-project JSON exports', async () => {
    await StorageService.ensureInitialized();
    StorageService.setProviderApiKey('gemini', 'AIzaSySecretNeverExport999999');

    const packA = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundleA = createRecordsFromStarterPack(packA, 'proj-export-a', 'Echo <One>', 'Drama', 'English');
    bundleA.chapters[0].content = 'First paragraph.\n\nSecond <script>bad()</script> line.';
    bundleA.characters = [
      {
        id: 'c1',
        novelId: 'proj-export-a',
        name: 'Kira "The Fox"',
        role: 'Protagonist',
        age: '30',
        appearance: '',
        personality: 'Sharp',
        motivation: 'Win',
        background: '',
        relationships: '',
        arc: '',
        secrets: '',
        notes: '',
      },
    ];
    bundleA.timeline = [
      {
        id: 't2',
        novelId: 'proj-export-a',
        actOrPhase: 'Act II',
        title: 'Climax',
        description: 'Storm hits',
        chronologyOrder: 2,
        charactersInvolved: ['Kira'],
      },
      {
        id: 't1',
        novelId: 'proj-export-a',
        actOrPhase: 'Act I',
        title: 'Inciting Beat',
        description: 'Letter arrives',
        chronologyOrder: 1,
        charactersInvolved: ['Kira'],
      },
    ] as TimelineEvent[];
    await StorageService.createProjectBundle(bundleA);

    const bundleB = createRecordsFromStarterPack(packA, 'proj-export-b', 'Secret Beta Book', 'Sci-Fi', 'English');
    await StorageService.createProjectBundle(bundleB);

    const html = formatManuscriptHtml(bundleA.novel, bundleA.chapters, bundleA.bible);
    expect(html).toContain('Echo &lt;One&gt;');
    expect(html).not.toContain('<script>bad()</script>');
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;');

    const charCsv = formatCharactersCsv(bundleA.characters);
    expect(charCsv).toContain('"Kira ""The Fox"""');

    const timeCsv = formatTimelineCsv(bundleA.timeline);
    expect(timeCsv.indexOf('Inciting Beat')).toBeLessThan(timeCsv.indexOf('Climax'));

    const singleJson = buildSingleProjectExportJson(bundleA.novel);
    expect(singleJson).toContain('Echo <One>');
    expect(singleJson).not.toContain('Secret Beta Book');
    expect(singleJson).not.toContain('AIzaSySecretNeverExport999999');
  });

  it('12. [MOCKED API] Validates auth headers, model discovery, requests, and streaming across all 9 AI providers', async () => {
    await StorageService.ensureInitialized();
    StorageService.setProviderApiKey('gemini', 'AIzaMockGeminiKey1234567890');
    StorageService.setProviderApiKey('anthropic', 'sk-ant-mock-123');
    const aiState = StorageService.getGlobalAIState();
    aiState.providers.gemini = { ...aiState.providers.gemini, connectionStatus: 'connected', defaultModel: 'gemini-2.5-flash' };
    aiState.providers.anthropic = { ...aiState.providers.anthropic, connectionStatus: 'connected', defaultModel: 'claude-sonnet-4-20250514' };
    const compatProvidersList: { id: AIProviderId; baseUrl?: string; apiKey: string; model: string }[] = [
      { id: 'openai', apiKey: 'sk-openai-mock', model: 'gpt-4o-mini' },
      { id: 'openrouter', apiKey: 'sk-or-mock', model: 'google/gemini-2.5-flash' },
      { id: 'groq', apiKey: 'gsk_mock', model: 'llama-3.3-70b-versatile' },
      { id: 'mistral', apiKey: 'mistral-mock', model: 'mistral-small-latest' },
      { id: 'deepseek', apiKey: 'ds-mock', model: 'deepseek-chat' },
      { id: 'openai-compatible', baseUrl: 'https://custom-gateway.test/v1', apiKey: 'gw-key', model: 'custom-llm' },
      { id: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' },
    ];
    for (const p of compatProvidersList) {
      if (p.apiKey) StorageService.setProviderApiKey(p.id, p.apiKey);
      aiState.providers[p.id] = { ...aiState.providers[p.id], defaultModel: p.model, connectionStatus: 'connected', baseUrl: p.baseUrl };
    }
    await StorageService.saveGlobalAIState(aiState);

    const makeSseResponse = (chunks: string[]) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const ch of chunks) {
            controller.enqueue(encoder.encode(ch));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    // 1. Gemini (Mocked @google/genai SDK + REST model discovery)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com/v1beta/models')) {
        expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
        expect(url).not.toContain('key=');
        expect((init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIzaMockGeminiKey1234567890');
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/embedding-001', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
            ],
          }),
          { status: 200 }
        );
      }

      if (url.includes('api.anthropic.com/v1/models')) {
        expect((init?.headers as Record<string, string>)['x-api-key']).toBe('sk-ant-mock-123');
        expect((init?.headers as Record<string, string>)['anthropic-dangerous-direct-browser-access']).toBe('true');
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' }] }), { status: 200 });
      }
      if (url.includes('api.anthropic.com/v1/messages')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.stream) {
          return makeSseResponse([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
            'data: {"type":"content_block_delta","delta":{"text":"Claude "}}\n\n',
            'data: {"type":"content_block_delta","delta":{"text":"stream"}}\n\n',
            'data: {"type":"message_delta","usage":{"output_tokens":8}}\n\n',
          ]);
        }
        return new Response(
          JSON.stringify({ content: [{ text: 'Claude reply' }], usage: { input_tokens: 10, output_tokens: 5 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'mock-model-1', context_length: 32768 }] }), { status: 200 });
      }
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.stream) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Streamed "}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"prose"}}],"usage":{"prompt_tokens":14,"completion_tokens":6,"total_tokens":20}}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: `OK from ${url}` } }],
            usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected mocked URL: ${url}`);
    });

    // Gemini non-streaming & streaming
    geminiMockState.generateContent.mockResolvedValueOnce({
      text: 'Gemini mocked prose',
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
    });
    geminiMockState.generateContentStream.mockImplementationOnce(async function* () {
      yield { text: 'Part 1 ' };
      yield { text: 'Part 2', usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 9, totalTokenCount: 24 } };
    });

    const geminiModels = await listProviderModels('gemini', 'AIzaMockGeminiKey1234567890');
    expect(geminiModels.map((m) => m.id)).toEqual(['gemini-2.5-flash']);

    const gemNonStream = await generateWithProvider({
      providerId: 'gemini',
      apiKey: 'AIzaMockGeminiKey1234567890',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Hello',
    });
    expect(gemNonStream.text).toBe('Gemini mocked prose');
    expect(gemNonStream.usage?.totalTokens).toBe(18);

    const gemTokens: string[] = [];
    const gemStream = await generateWithProvider({
      providerId: 'gemini',
      apiKey: 'AIzaMockGeminiKey1234567890',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Hello',
      onToken: (p) => gemTokens.push(p),
    });
    expect(gemStream.text).toBe('Part 1 Part 2');
    expect(gemTokens[gemTokens.length - 1]).toBe('Part 1 Part 2');

    // Anthropic
    const antModels = await listProviderModels('anthropic', 'sk-ant-mock-123');
    expect(antModels[0].id).toBe('claude-sonnet-4-20250514');
    const antStream = await generateWithProvider({
      providerId: 'anthropic',
      apiKey: 'sk-ant-mock-123',
      model: 'claude-sonnet-4-20250514',
      systemPrompt: 'Sys',
      userPrompt: 'Write',
      onToken: () => {},
    });
    expect(antStream.text).toBe('Claude stream');
    expect(antStream.usage).toEqual({ inputTokens: 12, outputTokens: 8, totalTokens: 20 });

    // Remaining 7 OpenAI-compatible providers
    const compatProviders: { id: AIProviderId; baseUrl?: string; apiKey: string; model: string }[] = [
      { id: 'openai', apiKey: 'sk-openai-mock', model: 'gpt-4o-mini' },
      { id: 'openrouter', apiKey: 'sk-or-mock', model: 'google/gemini-2.5-flash' },
      { id: 'groq', apiKey: 'gsk_mock', model: 'llama-3.3-70b-versatile' },
      { id: 'mistral', apiKey: 'mistral-mock', model: 'mistral-small-latest' },
      { id: 'deepseek', apiKey: 'ds-mock', model: 'deepseek-chat' },
      { id: 'openai-compatible', baseUrl: 'https://custom-gateway.test/v1', apiKey: 'gw-key', model: 'custom-llm' },
      { id: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' },
    ];

    for (const p of compatProviders) {
      const models = await listProviderModels(p.id, p.apiKey, p.baseUrl);
      expect(models[0].id).toBe('mock-model-1');
      const streamed = await generateWithProvider({
        providerId: p.id,
        apiKey: p.apiKey,
        baseUrl: p.baseUrl,
        model: p.model,
        systemPrompt: 'Sys',
        userPrompt: 'Draft scene',
        onToken: () => {},
      });
      expect(streamed.text).toBe('Streamed prose');
      expect(streamed.usage?.totalTokens).toBe(20);
    }

    expect(fetchSpy).toHaveBeenCalled();
  });

  it('13. [MOCKED API] Normalizes HTTP 429/404/CORS errors, aborts mid-stream cleanly, and scrubs keys from failures', async () => {
    await StorageService.ensureInitialized();
    const secret = 'sk-secret-do-not-leak-999999';
    StorageService.setProviderApiKey('openai', secret);
    StorageService.setProviderApiKey('groq', secret);
    StorageService.setProviderApiKey('deepseek', secret);
    StorageService.setProviderApiKey('openrouter', secret);
    const aiState = StorageService.getGlobalAIState();
    aiState.providers.openai = { ...aiState.providers.openai, connectionStatus: 'connected', defaultModel: 'gpt-4o-mini' };
    aiState.providers.groq = { ...aiState.providers.groq, connectionStatus: 'connected', defaultModel: 'bad-model-id' };
    aiState.providers.deepseek = { ...aiState.providers.deepseek, connectionStatus: 'connected', defaultModel: 'deepseek-chat' };
    aiState.providers.openrouter = { ...aiState.providers.openrouter, connectionStatus: 'connected', defaultModel: 'google/gemini-2.5-flash' };
    await StorageService.saveGlobalAIState(aiState);

    // Rate limit 429 echoing key
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: `Quota 429 exceeded for key ${secret}` } }), { status: 429 })
    );
    await expect(
      generateWithProvider({
        providerId: 'openai',
        apiKey: secret,
        model: 'gpt-4o-mini',
        systemPrompt: 'Sys',
        userPrompt: 'Hi',
      })
    ).rejects.toThrow(/Rate limit or quota reached/);

    // Unsupported model 404
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Model does not exist' } }), { status: 404 })
    );
    await expect(
      generateWithProvider({
        providerId: 'groq',
        apiKey: secret,
        model: 'bad-model-id',
        systemPrompt: 'Sys',
        userPrompt: 'Hi',
      })
    ).rejects.toThrow(/unavailable or unsupported/);

    // Network/CORS failure
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(
      generateWithProvider({
        providerId: 'deepseek',
        apiKey: secret,
        model: 'deepseek-chat',
        systemPrompt: 'Sys',
        userPrompt: 'Hi',
      })
    ).rejects.toThrow(/Network or browser CORS error/);

    // Mid-stream cancellation via AbortController
    const controller = new AbortController();
    const encoder = new TextEncoder();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"First chunk"}}]}\n\n'));
            controller.abort();
          },
        }),
        { status: 200 }
      )
    );
    await expect(
      generateWithProvider({
        providerId: 'openrouter',
        apiKey: secret,
        model: 'google/gemini-2.5-flash',
        systemPrompt: 'Sys',
        userPrompt: 'Stream',
        signal: controller.signal,
        onToken: () => {},
      })
    ).rejects.toThrow(/Request cancelled by user/);

    // Verify zero secrets entered UsageTracker error logs
    const logged = UsageTracker.getRecords();
    expect(logged.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(logged)).not.toContain(secret);
  });

  it('14. [REAL LOCAL / OFFLINE] Stress-tests 10 isolated projects, multi-chats, 55k-char chapter, reload, and backup restore', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const largeProse = Array.from({ length: 1100 }, (_, k) => `Sentence ${k + 1} of large chapter stress content.`).join(' ');
    expect(largeProse.length).toBeGreaterThan(50000);

    for (let i = 0; i < 10; i++) {
      const pid = `stress-proj-${i}`;
      const bundle = createRecordsFromStarterPack(blankPack, pid, `Book Title ${i}`, i % 2 === 0 ? 'Sci-Fi' : 'Mystery', 'English');
      bundle.novel.aiPreferences = {
        defaultProviderId: i % 2 === 0 ? 'gemini' : 'anthropic',
        defaultModel: i % 2 === 0 ? 'gemini-2.5-flash' : 'claude-sonnet-4-20250514',
      };
      bundle.bible.premise = `UNIQUE_PREMISE_${i}`;
      bundle.characters = [
        {
          id: `char-${i}-1`,
          novelId: pid,
          name: `Protagonist_${i}`,
          role: 'Protagonist',
          age: String(20 + i),
          appearance: '',
          personality: 'Resolute',
          motivation: `GOAL_TOKEN_${i}`,
          background: '',
          relationships: '',
          arc: '',
          secrets: `SECRET_TOKEN_${i}`,
          notes: '',
        },
      ];
      bundle.chapters[0].content = i === 4 ? largeProse : `Opening draft for book ${i}.`;
      bundle.chapters[0].wordCount = bundle.chapters[0].content.split(/\s+/).length;
      await StorageService.createProjectBundle(bundle);

      await StorageService.saveConversations(pid, [
        {
          id: `conv-${i}-a`,
          projectId: pid,
          title: `Plot Chat ${i}`,
          mode: 'planner',
          messages: [{ id: `m-${i}-1`, role: 'user', content: `Chat prompt for project ${i}`, timestamp: 100 + i }],
          createdAt: 100 + i,
          updatedAt: 100 + i,
        },
        {
          id: `conv-${i}-b`,
          projectId: pid,
          title: `Draft Chat ${i}`,
          mode: 'writer',
          messages: [],
          createdAt: 200 + i,
          updatedAt: 200 + i,
        },
      ]);
    }

    // Simulate full refresh
    resetStorageStateForTests();
    await StorageService.ensureInitialized();

    const loadedNovels = StorageService.getNovels();
    expect(loadedNovels).toHaveLength(10);
    expect(StorageService.getChapters('stress-proj-4')[0].content.length).toBeGreaterThan(50000);
    expect(StorageService.getConversations('stress-proj-7')).toHaveLength(2);
    expect(StorageService.getNovels().find((n) => n.id === 'stress-proj-3')?.aiPreferences?.defaultProviderId).toBe('anthropic');

    // Context isolation check for Project 4 against all other 9 projects
    const proj4 = loadedNovels.find((n) => n.id === 'stress-proj-4')!;
    const ctx4 = buildProjectContext({
      project: proj4,
      guide: StorageService.getStoryBible('stress-proj-4'),
      characters: StorageService.getCharacters('stress-proj-4'),
      chapters: StorageService.getChapters('stress-proj-4'),
      selection: {
        includeProjectMeta: true,
        includeStoryGuide: true,
        selectedCharacterIds: ['char-4-1'],
        chapterId: StorageService.getChapters('stress-proj-4')[0].id,
        includeChapterContent: true,
        includePreviousSummary: true,
        includeTimeline: false,
        includeWorld: false,
        includeResearch: false,
        includeCanonFacts: false,
        includeStyleProfile: false,
        selectedFileIds: [],
      },
    });
    expect(ctx4.text).toContain('UNIQUE_PREMISE_4');
    expect(ctx4.text).toContain('Protagonist_4');
    expect(ctx4.text).not.toContain('UNIQUE_PREMISE_5');
    expect(ctx4.text).not.toContain('Protagonist_0');
    expect(ctx4.text).not.toContain('SECRET_TOKEN_9');

    // Full backup export + wipe + restore round-trip
    const backup = await StorageService.exportAllDataAsync();
    await deleteTestDatabase();
    await StorageService.ensureInitialized();
    expect(StorageService.getNovels()).toHaveLength(0);
    expect(await StorageService.importAllData(backup)).toBe(true);
    expect(StorageService.getNovels()).toHaveLength(10);
    expect(StorageService.getChapters('stress-proj-4')[0].content.length).toBeGreaterThan(50000);
  });

  it('15. [REAL LOCAL / OFFLINE] Detects repeated paragraphs and timeline chronology conflicts in Continuity Guardian', () => {
    const repeatedPara =
      'The harbor clock struck twelve while cold mist crept across the cobblestone pier.';
    const findings = runDeterministicContinuityScan({
      chapters: [
        {
          id: 'c1',
          novelId: 'p1',
          chapterNumber: 1,
          title: 'One',
          objectives: '',
          scenePlanning: '',
          content: `${repeatedPara}\n\n${repeatedPara}`,
          wordCount: 26,
          status: 'Drafting',
          revisions: [],
          updatedAt: 1,
        },
        {
          id: 'c2',
          novelId: 'p1',
          chapterNumber: 2,
          title: 'Two',
          objectives: '',
          scenePlanning: '',
          content: repeatedPara,
          wordCount: 13,
          status: 'Drafting',
          revisions: [],
          updatedAt: 2,
        },
      ],
      characters: [
        {
          id: 'ch1',
          novelId: 'p1',
          name: 'Mira',
          role: 'Protagonist',
          age: '29',
          appearance: '',
          personality: '',
          motivation: '',
          background: '',
          relationships: '',
          arc: '',
          secrets: '',
          notes: '',
          status: 'Deceased',
        },
      ],
      canonFacts: [],
      plotThreads: [],
      timeline: [
        {
          id: 't1',
          novelId: 'p1',
          actOrPhase: 'Act I',
          title: 'Beat A',
          description: '',
          chronologyOrder: 1,
          charactersInvolved: ['Mira'],
        },
        {
          id: 't2',
          novelId: 'p1',
          actOrPhase: 'Act I',
          title: 'Beat B',
          description: '',
          chronologyOrder: 1,
          charactersInvolved: ['GhostPerson'],
        },
        {
          id: 't3',
          novelId: 'p1',
          actOrPhase: 'Act I',
          title: 'Broken Beat',
          description: '',
          chronologyOrder: 0,
          charactersInvolved: [],
        },
      ],
    });

    const repeats = findings.filter((f) => f.category === 'Repeated Paragraph');
    expect(repeats.length).toBe(2);
    expect(findings.some((f) => f.id === 'find-time-dup-1')).toBe(true);
    expect(findings.some((f) => f.id === 'find-time-order-t3')).toBe(true);
    expect(findings.some((f) => f.id.startsWith('find-time-char-missing-t2'))).toBe(true);
    expect(findings.some((f) => f.id.startsWith('find-time-char-deceased-t1'))).toBe(true);
  });

  it('16. [REAL LOCAL / OFFLINE] Builds valid zero-dependency OOXML .docx archive with XML escaping', () => {
    const bytes = buildDocxBytes('Echo & <Shadow>', 'Drama · English', [
      {
        heading: 'Chapter 1: Dusk',
        paragraphs: ['A lantern burned beside the <window> & gate.', 'Second paragraph.'],
      },
    ]);

    // PKZIP local file header signature 0x50 0x4b 0x03 0x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    const entries = inspectStoreZipEntries(bytes);
    const names = entries.map((e) => e.name);
    expect(names).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'word/_rels/document.xml.rels',
      'word/styles.xml',
      'word/document.xml',
    ]);

    const docXml = entries.find((e) => e.name === 'word/document.xml')!.content;
    expect(docXml).toContain('Echo &amp; &lt;Shadow&gt;');
    expect(docXml).toContain('Chapter 1: Dusk');
    expect(docXml).toContain('A lantern burned beside the &lt;window&gt; &amp; gate.');
  });

  it('17. [REAL LOCAL / OFFLINE] Persists UsageTracker records honestly without fabricating tokens or leaking keys', async () => {
    await StorageService.ensureInitialized();
    const secret = 'AIzaSyDoNotStoreInUsageLog999';

    // Record one with provider-reported usage, one without token metadata
    await UsageTracker.record({
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      projectId: 'p1',
      projectTitle: 'Novel One',
      task: 'writer',
      success: true,
      inputTokens: 120,
      outputTokens: 80,
      totalTokens: 200,
      latencyMs: 650,
    });

    await UsageTracker.record({
      providerId: 'ollama',
      model: 'llama3.2',
      projectId: 'p1',
      projectTitle: 'Novel One',
      task: 'editor',
      success: false,
      errorMessage: scrubApiKey(`Failed with ${secret}`, secret),
      latencyMs: 40,
    });

    // Simulate reload
    resetStorageStateForTests();
    await StorageService.ensureInitialized();

    const loaded = UsageTracker.getRecords();
    expect(loaded).toHaveLength(2);
    const ollamaRec = loaded.find((r) => r.providerId === 'ollama')!;
    expect(ollamaRec.inputTokens).toBeUndefined();
    expect(ollamaRec.outputTokens).toBeUndefined();
    expect(ollamaRec.totalTokens).toBeUndefined();
    expect(ollamaRec.errorMessage).not.toContain(secret);
  });

  it('18. [MOCKED API] Executes 4-step guided live provider diagnostic cleanly without leaking API keys', async () => {
    await StorageService.ensureInitialized();
    const secret = 'sk-proj-GuidedDiagnosticSecret987654';

    // Case A: Missing API key stops at Step 1
    const missingRes = await runGuidedProviderDiagnostic({
      providerId: 'openai',
      apiKey: '',
      model: 'gpt-4o-mini',
    });
    expect(missingRes.overallSuccess).toBe(false);
    expect(missingRes.steps).toHaveLength(1);
    expect(missingRes.steps[0].id).toBe('credentials');
    expect(missingRes.steps[0].status).toBe('failed');

    // Case B: Discovery fails (skipped fallback), Completion succeeds, Streaming succeeds
    const encoder = new TextEncoder();
    vi.spyOn(globalThis, 'fetch')
      // Step 2: /models returns 403 -> gracefully marked skipped
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: `Denied ${secret}` } }), { status: 403 }))
      // Step 3: Completion handshake succeeds
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
          { status: 200 }
        )
      )
      // Step 4: Streaming check succeeds
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'));
              c.enqueue(encoder.encode('data: [DONE]\n\n'));
              c.close();
            },
          }),
          { status: 200 }
        )
      );

    const passedRes = await runGuidedProviderDiagnostic({
      providerId: 'openai',
      apiKey: secret,
      model: 'gpt-4o-mini',
    });
    expect(passedRes.overallSuccess).toBe(true);
    expect(passedRes.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
      'credentials:passed',
      'discovery:skipped',
      'completion:passed',
      'streaming:passed',
    ]);
    expect(JSON.stringify(passedRes)).not.toContain(secret);
    expect(JSON.stringify(UsageTracker.getRecords())).not.toContain(secret);
  });

  it('19. [REAL LOCAL / OFFLINE] Imports single-project JSON archives alongside existing projects without overwriting data', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;

    const existing = createRecordsFromStarterPack(blankPack, 'proj-keep', 'Existing Novel', 'Fantasy', 'English');
    existing.chapters[0].content = 'Existing prose stays untouched.';
    await StorageService.createProjectBundle(existing);

    // Create single-project archive from an isolated project whose ID collides ('proj-keep'), then wipe and restore alongside Existing Novel
    const toImport = createRecordsFromStarterPack(blankPack, 'proj-keep', 'Imported Mystery', 'Mystery', 'English');
    toImport.chapters[0].content = 'Imported manuscript draft.';
    await StorageService.createProjectBundle(toImport);
    const singleArchiveJson = buildSingleProjectExportJson(toImport.novel);

    await deleteTestDatabase();
    await StorageService.ensureInitialized();
    expect(StorageService.getNovels()).toHaveLength(0);

    // Re-create Existing Novel cleanly under 'proj-keep' and import colliding archive
    await StorageService.createProjectBundle(existing);
    const importResult = await StorageService.importSingleProject(singleArchiveJson);
    expect(importResult.ok).toBe(true);
    expect(importResult.projectId).not.toBe('proj-keep');
    expect(importResult.title).toContain('(Imported)');

    resetStorageStateForTests();
    await StorageService.ensureInitialized();

    const novelsAfterReload = StorageService.getNovels();
    expect(novelsAfterReload).toHaveLength(2);
    expect(StorageService.getChapters('proj-keep')[0].content).toBe('Existing prose stays untouched.');
    expect(StorageService.getChapters(importResult.projectId!)[0].content).toBe('Imported manuscript draft.');
  });

  it('20. [REAL LOCAL / OFFLINE] Exports valid multilingual Hindi/Devanagari + English DOCX & HTML manuscripts', () => {
    const hindiText = 'चाँदनी रात में पुराने पुस्तकालय की घड़ी ने बारह बजाए।';
    const bytes = buildDocxBytes('अधूरी कहानी / Echoes', 'Fiction · Hindi & English', [
      { heading: 'Chapter 1: शुरुआत', paragraphs: [hindiText, 'English paragraph follows cleanly.'] },
      { heading: 'Chapter 2: Dawn', paragraphs: ['Second chapter prose.'] },
    ]);

    const entries = inspectStoreZipEntries(bytes);
    const stylesXml = entries.find((e) => e.name === 'word/styles.xml')!.content;
    const docXml = entries.find((e) => e.name === 'word/document.xml')!.content;

    expect(stylesXml).toContain('w:cs="Noto Sans Devanagari"');
    expect(docXml).toContain(hindiText);
    expect(docXml).toContain('<w:br w:type="page"/>');

    const novel: Novel = {
      id: 'multi-lang',
      title: 'अधूरी कहानी',
      genre: 'Drama',
      language: 'Hindi',
      synopsis: 'एक रहस्यमयी उपन्यास।',
      targetWordCount: 50000,
      targetChapters: 10,
      tone: 'Reflective',
      writingStyle: 'Literary',
      status: 'Drafting',
      createdAt: 1,
      updatedAt: 1,
    };
    const html = formatManuscriptHtml(novel, [
      {
        id: 'ch-hi',
        novelId: 'multi-lang',
        chapterNumber: 1,
        title: 'अध्याय 1',
        objectives: '',
        scenePlanning: '',
        content: hindiText,
        wordCount: 9,
        status: 'Drafting',
        revisions: [],
        updatedAt: 1,
      },
    ]);
    expect(html).toContain('Noto Serif Devanagari');
    expect(html).toContain(hindiText);
  });

  it('21. [REAL LOCAL / OFFLINE] Prevents Continuity Guardian substring false positives and honors dismissed findings', () => {
    const chapters: Chapter[] = [
      {
        id: 'c-wp',
        novelId: 'p-wp',
        chapterNumber: 1,
        title: 'Word Boundary',
        objectives: '',
        scenePlanning: '',
        content: 'My heart beat faster at the start of notable events. Then art spoke quietly.',
        wordCount: 15,
        status: 'Drafting',
        revisions: [],
        updatedAt: 1,
      },
    ];
    const characters: Character[] = [
      {
        id: 'ch-art',
        novelId: 'p-wp',
        name: 'Art',
        role: 'Protagonist',
        age: '30',
        appearance: '',
        personality: '',
        motivation: '',
        background: '',
        relationships: '',
        arc: '',
        secrets: '',
        notes: '',
        canonLocked: true,
        status: 'Active',
      },
    ];
    const canonFacts: CanonFact[] = [
      {
        id: 'cf-notable',
        projectId: 'p-wp',
        category: 'World Rule',
        statement: 'Magic events require silver.',
        locked: true,
        createdAt: 1,
      },
    ];

    // "art" standalone IS mismatched vs locked "Art" -> flagged once; "heart"/"start" ignored; "notable" ignored for "not events"
    const initial = runDeterministicContinuityScan({
      chapters,
      characters,
      canonFacts,
      plotThreads: [],
    });
    expect(initial.some((f) => f.id === 'find-cap-c-wp-ch-art')).toBe(true);
    expect(initial.some((f) => f.id === 'find-canon-c-wp-cf-notable')).toBe(false);

    // Dismissing finding removes it from subsequent scans
    const afterDismiss = runDeterministicContinuityScan({
      chapters,
      characters,
      canonFacts,
      plotThreads: [],
      dismissedIds: ['find-cap-c-wp-ch-art'],
    });
    expect(afterDismiss.some((f) => f.id === 'find-cap-c-wp-ch-art')).toBe(false);

    // Changing prose to only contain "heart" and "start" produces zero "Art" capitalization warnings
    const noStandaloneArt = runDeterministicContinuityScan({
      chapters: [{ ...chapters[0], content: 'Her heart raced at the start.' }],
      characters,
      canonFacts,
      plotThreads: [],
    });
    expect(noStandaloneArt.some((f) => f.id === 'find-cap-c-wp-ch-art')).toBe(false);
  });

  it('22. [MOCKED API / SOURCE CHECK] Dynamically imports @google/genai and lazy-loads heavy modals and views', async () => {
    const registrySrc = fs.readFileSync(path.resolve('src/services/ai/providerRegistry.ts'), 'utf-8');
    expect(registrySrc).not.toMatch(/^import\s+\{\s*GoogleGenAI\s*\}\s+from\s+['"]@google\/genai['"]/m);
    expect(registrySrc).toContain("await import('@google/genai')");

    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
    const studioShellSrc = fs.readFileSync(path.resolve('src/components/studio/NovelStudioShell.tsx'), 'utf-8');
    expect(appSrc).toMatch(/const\s+NovelStudioShell\s*=\s*lazy\(/);
    expect(appSrc).toMatch(/const\s+AIConnectionsModal\s*=\s*lazy\(/);
    for (const lazyComp of [
      'ExportModal',
      'NewProjectModal',
      'ChaptersTab',
      'CharactersTab',
      'AIChatWorkspace',
      'RightInspectorPanel',
    ]) {
      expect(studioShellSrc).toMatch(new RegExp(`const\\s+${lazyComp}\\s*=\\s*lazy\\(`));
    }

    await StorageService.ensureInitialized();
    StorageService.setProviderApiKey('gemini', 'AIzaSyFakeDynamicKeyTest1234567890');
    const aiState = StorageService.getGlobalAIState();
    aiState.providers.gemini = { ...aiState.providers.gemini, connectionStatus: 'connected', defaultModel: 'gemini-2.5-flash' };
    await StorageService.saveGlobalAIState(aiState);
    geminiMockState.generateContent.mockResolvedValueOnce({ text: 'Dynamic OK' });
    const res = await generateWithProvider({
      providerId: 'gemini',
      apiKey: 'AIzaSyFakeDynamicKeyTest1234567890',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Ping',
    });
    expect(res.text).toBe('Dynamic OK');
  });

  it('23. [SOURCE CHECK] Eliminates native confirm/alert/window.open dialogs across all module tabs and sidebars', () => {
    const confirmDeleteTabs = [
      'src/components/modules/CharactersTab.tsx',
      'src/components/modules/WorldTab.tsx',
      'src/components/modules/ResearchTab.tsx',
      'src/components/modules/TimelineTab.tsx',
      'src/components/modules/ChaptersTab.tsx',
      'src/components/DashboardTab.tsx',
    ];
    for (const rel of [...confirmDeleteTabs, 'src/components/LeftSidebar.tsx']) {
      const src = fs.readFileSync(path.resolve(rel), 'utf-8');
      expect(src).not.toMatch(/\bconfirm\s*\(|\balert\s*\(|window\.(confirm|alert|open)\s*\(/);
      expect(src).toMatch(/pendingDelete/);
      expect(src).toMatch(/Cancel/);
    }
    for (const rel of confirmDeleteTabs) {
      const src = fs.readFileSync(path.resolve(rel), 'utf-8');
      expect(src).toMatch(/Confirm Delete/);
    }
  });

  it('24. [REAL LOCAL / OFFLINE] Formats QuotaExceededError clearly, tracks lastBackupAt, and preserves data on bad import', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, 'proj-safe', 'Safe Book', 'Mystery', 'English');
    bundle.chapters[0].content = 'Preserved manuscript text.';
    await StorageService.createProjectBundle(bundle);

    expect(StorageService.getLastBackupDate()).toBeNull();
    const backup = await StorageService.exportAllDataAsync();
    expect(StorageService.getLastBackupDate()).toBeTypeOf('number');
    expect(backup).toContain('Safe Book');

    // Attempt corrupted workspace restore -> returns false and preserves existing IndexedDB data
    expect(await StorageService.importAllData('{not valid json')).toBe(false);
    expect(await StorageService.importAllData('{"unexpected":true}')).toBe(false);
    expect(StorageService.getNovels()).toHaveLength(1);
    expect(StorageService.getChapters('proj-safe')[0].content).toBe('Preserved manuscript text.');

    // Verify QuotaExceededError formatting strips internal stack noise
    const quotaErr = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    expect(formatStorageError(quotaErr)).toMatch(/Browser storage is full \(Quota Exceeded\)/);
  });

  it('25. [MOCKED API] Scrubs multi-provider key formats and formats user-friendly 401/404/429/503 errors', () => {
    const samples = [
      'AIzaSyDummyGeminiKeyValue1234567890',
      'sk-ant-api03-DummyAnthropicKey1234567890',
      'sk-proj-DummyOpenAIKeyValue1234567890',
      'gsk_DummyGroqKeyValue1234567890',
    ];
    for (const key of samples) {
      const cleaned = scrubApiKey(`Upstream failed using Bearer ${key} at /src/secret.ts:12`, key);
      expect(cleaned).not.toContain(key);
    }

    expect(normalizeProviderError(new Error('HTTP 401: Invalid key sk-proj-1234567890123456'), 'openai')).toMatch(
      /Invalid or unauthorized API key/
    );
    expect(normalizeProviderError(new Error('HTTP 404: model not found'), 'groq')).toMatch(
      /selected model is unavailable/
    );
    expect(normalizeProviderError(new Error('HTTP 429: rate limit exceeded'), 'anthropic')).toMatch(
      /Rate limit or quota reached/
    );
    expect(normalizeProviderError(new Error('HTTP 503: service unavailable'), 'mistral')).toMatch(
      /temporarily unavailable or overloaded/
    );
  });

  it('26. [REAL LOCAL / OFFLINE] Builds sanitized local Beta Diagnostic report with zero API keys or manuscript prose', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, 'proj-diag', 'Diagnostic Novel', 'Sci-Fi', 'English');
    bundle.chapters[0].content = 'CONFIDENTIAL_PROSE_MUST_NOT_APPEAR_IN_DIAGNOSTICS';
    await StorageService.createProjectBundle(bundle);

    const secretKey = 'AIzaSyDiagnosticSecretKeyValue99999';
    StorageService.setProviderApiKey('gemini', secretKey);
    await StorageService.exportAllDataAsync();

    const report = await collectBetaDiagnosticReport();
    expect(report.appVersion).toBe(APP_BETA_VERSION);
    expect(report.storage.initialized).toBe(true);
    expect(report.storage.projectCount).toBe(1);
    expect(report.storage.lastBackupAt).toBeTruthy();
    expect(report.providers.find((p) => p.providerId === 'gemini')?.sessionKeyPresent).toBe(true);

    const exportedJson = serializeSanitizedDiagnosticReport(report, [secretKey]);
    expect(exportedJson).not.toContain(secretKey);
    expect(exportedJson).not.toContain('CONFIDENTIAL_PROSE_MUST_NOT_APPEAR_IN_DIAGNOSTICS');
  });

  it('27. [REAL LOCAL / OFFLINE] Preserves projectFiles across single-project export, collision remapping, and reload', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;

    const existing = createRecordsFromStarterPack(blankPack, 'proj-files-keep', 'Keep Book', 'Drama', 'English');
    await StorageService.createProjectBundle(existing);
    await StorageService.saveProjectFiles('proj-files-keep', [
      {
        id: 'file-keep-1',
        projectId: 'proj-files-keep',
        name: 'keep_notes.txt',
        mimeType: 'text/plain',
        content: 'Existing reference file must stay intact.',
        size: 42,
        createdAt: 100,
      },
    ]);

    // Build colliding single-project archive containing its own projectFiles
    const other = createRecordsFromStarterPack(blankPack, 'proj-files-keep', 'Import With Files', 'Sci-Fi', 'English');
    await StorageService.createProjectBundle(other);
    await StorageService.saveProjectFiles('proj-files-keep', [
      {
        id: 'file-imp-1',
        projectId: 'proj-files-keep',
        name: 'lore_appendix.md',
        mimeType: 'text/markdown',
        content: 'Imported project reference document.',
        size: 35,
        createdAt: 200,
      },
    ]);
    const singleArchiveJson = buildSingleProjectExportJson(other.novel);
    expect(JSON.parse(singleArchiveJson).projectFiles).toHaveLength(1);

    // Wipe and restore Keep Book + Keep File, then import colliding archive
    await deleteTestDatabase();
    await StorageService.ensureInitialized();
    await StorageService.createProjectBundle(existing);
    await StorageService.saveProjectFiles('proj-files-keep', [
      {
        id: 'file-keep-1',
        projectId: 'proj-files-keep',
        name: 'keep_notes.txt',
        mimeType: 'text/plain',
        content: 'Existing reference file must stay intact.',
        size: 42,
        createdAt: 100,
      },
    ]);

    const res = await StorageService.importSingleProject(singleArchiveJson);
    expect(res.ok).toBe(true);
    expect(res.projectId).toBeTruthy();
    expect(res.projectId).not.toBe('proj-files-keep');

    resetStorageStateForTests();
    await StorageService.ensureInitialized();

    const keptFiles = StorageService.getProjectFiles('proj-files-keep');
    const importedFiles = StorageService.getProjectFiles(res.projectId!);
    expect(keptFiles).toHaveLength(1);
    expect(keptFiles[0].content).toBe('Existing reference file must stay intact.');
    expect(importedFiles).toHaveLength(1);
    expect(importedFiles[0].projectId).toBe(res.projectId);
    expect(importedFiles[0].name).toBe('lore_appendix.md');
    expect(importedFiles[0].content).toBe('Imported project reference document.');
  });

  it('28. [REAL LOCAL / OFFLINE] Leaves memoryCache and IndexedDB unchanged when importSingleProject aborts or hits quota, and uses collision-safe IDs', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const existing = createRecordsFromStarterPack(blankPack, 'proj-tx-base', 'Tx Base Novel', 'Mystery', 'English');
    existing.chapters[0].content = 'Untouched chapter prose.';
    await StorageService.createProjectBundle(existing);
    await StorageService.saveProjectFiles('proj-tx-base', [
      {
        id: 'f-tx-1',
        projectId: 'proj-tx-base',
        name: 'base.txt',
        mimeType: 'text/plain',
        content: 'Untouched file.',
        size: 15,
        createdAt: 10,
      },
    ]);

    const validSingleArchive = JSON.stringify({
      schemaVersion: 3,
      exportType: 'single-project',
      project: { ...existing.novel, id: 'proj-new-import', title: 'Should Rollback' },
      storyBible: { ...existing.bible, novelId: 'proj-new-import' },
      chapters: [{ ...existing.chapters[0], id: 'ch-rollback', novelId: 'proj-new-import', content: 'Aborted draft' }],
      projectFiles: [{ id: 'f-rollback', projectId: 'proj-new-import', name: 'r.txt', mimeType: 'text/plain', content: 'x', size: 1, createdAt: 1 }],
    });

    // Simulate QuotaExceededError during IndexedDB write transaction
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      const fakeStore = { put: vi.fn() };
      const fakeTx: Record<string, unknown> = {
        objectStore: () => fakeStore,
        error: new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
        oncomplete: null,
        onerror: null,
        onabort: null,
      };
      setTimeout(() => {
        if (typeof fakeTx.onerror === 'function') {
          (fakeTx.onerror as () => void)();
        }
      }, 0);
      return fakeTx as unknown as IDBTransaction;
    });

    const failed = await StorageService.importSingleProject(validSingleArchive);
    txSpy.mockRestore();

    expect(failed.ok).toBe(false);
    expect(StorageService.getLastStorageError()).toMatch(/Quota Exceeded/);
    // Critical: memoryCache must NOT have mutated before transaction completion
    expect(StorageService.getNovels()).toHaveLength(1);
    expect(StorageService.getNovels()[0].id).toBe('proj-tx-base');
    expect(StorageService.getActiveNovelId()).toBe('proj-tx-base');
    expect(StorageService.getChapters('proj-tx-base')[0].content).toBe('Untouched chapter prose.');
    expect(StorageService.getChapters('proj-new-import')).toHaveLength(0);
    expect(StorageService.getProjectFiles('proj-new-import')).toHaveLength(0);

    // Collision-safe ID generator produces unique IDs even in tight synchronous calls
    const used = new Set<string>(['proj-tx-base']);
    const generated = Array.from({ length: 20 }, () => {
      const id = generateCollisionSafeProjectId(used);
      used.add(id);
      return id;
    });
    expect(new Set(generated).size).toBe(20);
  });

  it('29. [REAL LOCAL / OFFLINE] Rejects null projects, bad nested store types, missing IDs, wrong schema versions, and ownership mismatches on import', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const keeper = createRecordsFromStarterPack(blankPack, 'proj-valid', 'Keeper Novel', 'Fiction', 'English');
    keeper.chapters[0].content = 'Must survive malformed imports.';
    await StorageService.createProjectBundle(keeper);

    const badFullPayloads = [
      JSON.stringify({ schemaVersion: 3, novels: [null] }),
      JSON.stringify({ schemaVersion: 3, novels: [{ id: 'p1', title: '' }] }),
      JSON.stringify({ schemaVersion: 99, novels: [{ id: 'p1', title: 'Bad Schema' }] }),
      JSON.stringify({ schemaVersion: '3', novels: [{ id: 'p1', title: 'String Schema' }] }),
      JSON.stringify({
        schemaVersion: 3,
        novels: [{ id: 'p1', title: 'Nested Bad' }],
        chapters: { p1: 'not-an-array' },
      }),
      JSON.stringify({
        schemaVersion: 3,
        novels: [{ id: 'p1', title: 'Ownership Bad' }],
        chapters: { p1: [{ id: 'c1', novelId: 'wrong-owner', title: 'Ch 1' }] },
      }),
      JSON.stringify({
        schemaVersion: 3,
        novels: [{ id: 'p1', title: 'Dup A' }, { id: 'p1', title: 'Dup B' }],
      }),
    ];

    for (const payload of badFullPayloads) {
      expect(await StorageService.importAllData(payload)).toBe(false);
      expect(StorageService.getLastStorageError()).toBeTruthy();
    }

    const badSinglePayloads = [
      JSON.stringify({ schemaVersion: 3, exportType: 'wrong-type', project: { id: 'p2', title: 'X' } }),
      JSON.stringify({ schemaVersion: 42, exportType: 'single-project', project: { id: 'p2', title: 'X' } }),
      JSON.stringify({ schemaVersion: 3, exportType: 'single-project', project: null }),
      JSON.stringify({ schemaVersion: 3, exportType: 'single-project', project: { title: 'Missing ID' } }),
      JSON.stringify({
        schemaVersion: 3,
        exportType: 'single-project',
        project: { id: 'p2', title: 'Bad Files' },
        projectFiles: { not: 'an-array' },
      }),
      JSON.stringify({
        schemaVersion: 3,
        exportType: 'single-project',
        project: { id: 'p2', title: 'Bad Bible' },
        storyBible: { novelId: 'mismatch-id' },
      }),
      JSON.stringify({
        schemaVersion: 3,
        exportType: 'single-project',
        project: { id: 'p2', title: 'Dup Chapters' },
        chapters: [
          { id: 'c-dup', novelId: 'p2', title: 'A' },
          { id: 'c-dup', novelId: 'p2', title: 'B' },
        ],
      }),
    ];

    for (const payload of badSinglePayloads) {
      const res = await StorageService.importSingleProject(payload);
      expect(res.ok).toBe(false);
      expect(res.error).toBeTruthy();
    }

    expect(StorageService.getNovels()).toHaveLength(1);
    expect(StorageService.getNovels()[0].id).toBe('proj-valid');
    expect(StorageService.getChapters('proj-valid')[0].content).toBe('Must survive malformed imports.');
  });

  it('30. [MOCKED API] Sends Gemini discovery key via x-goog-api-key header, scrubs URL-encoded keys, and keeps secrets out of diagnostics & usage logs', async () => {
    await StorageService.ensureInitialized();
    const specialKey = 'AIzaSyHeaderSecret+Test/Key=99887766';
    const encodedKey = encodeURIComponent(specialKey);
    StorageService.setProviderApiKey('gemini', specialKey);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (input, init) => {
      const url = String(input);
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
      expect(url).not.toContain('key=');
      expect(url).not.toContain(specialKey);
      expect(url).not.toContain(encodedKey);
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe(specialKey);
      return new Response(
        JSON.stringify({
          error: {
            message: `Rejected request to https://generativelanguage.googleapis.com/v1beta/models?key=${encodedKey} with x-goog-api-key: ${specialKey}`,
          },
        }),
        { status: 400 }
      );
    });

    let caughtMessage = '';
    try {
      await listProviderModels('gemini', specialKey);
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(caughtMessage).not.toContain(specialKey);
    expect(caughtMessage).not.toContain(encodedKey);

    const scrubbedUrl = scrubApiKey(
      `Failed fetching https://example.test/models?key=${encodedKey}&x=1 using x-goog-api-key=${specialKey}`,
      specialKey
    );
    expect(scrubbedUrl).not.toContain(specialKey);
    expect(scrubbedUrl).not.toContain(encodedKey);

    const diagReport = await collectBetaDiagnosticReport();
    const diagJson = serializeSanitizedDiagnosticReport(diagReport, [specialKey]);
    expect(diagJson).not.toContain(specialKey);
    expect(diagJson).not.toContain(encodedKey);
    expect(JSON.stringify(UsageTracker.getRecords())).not.toContain(specialKey);
    expect(JSON.stringify(UsageTracker.getRecords())).not.toContain(encodedKey);
  });

  it('31. [MOCKED API] Supports Gemini AbortController before first chunk, mid-wait between chunks, and during non-streaming calls with cleanup', async () => {
    await StorageService.ensureInitialized();
    const key = 'AIzaSyAbortControllerGeminiTest123456';
    StorageService.setProviderApiKey('gemini', key);
    const aiState = StorageService.getGlobalAIState();
    aiState.providers.gemini = { ...aiState.providers.gemini, connectionStatus: 'connected', defaultModel: 'gemini-2.5-flash' };
    await StorageService.saveGlobalAIState(aiState);

    // A. Pre-aborted signal never invokes SDK
    const preAborted = new AbortController();
    preAborted.abort();
    geminiMockState.generateContent.mockClear();
    await expect(
      generateWithProvider({
        providerId: 'gemini',
        apiKey: key,
        model: 'gemini-2.5-flash',
        systemPrompt: 'Sys',
        userPrompt: 'Skip me',
        signal: preAborted.signal,
      })
    ).rejects.toThrow(/Request cancelled by user/);
    expect(geminiMockState.generateContent).not.toHaveBeenCalled();

    // B. Abort while blocked waiting for the FIRST stream chunk -> invokes iterator.return() and cleans up
    const firstChunkAbort = new AbortController();
    const firstChunkReturnSpy = vi.fn(async () => ({ value: undefined, done: true as const }));
    geminiMockState.generateContentStream.mockImplementationOnce(async (opts: { config?: { abortSignal?: AbortSignal } }) => {
      expect(opts.config?.abortSignal).toBe(firstChunkAbort.signal);
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<{ text: string }>>(() => {}),
            return: firstChunkReturnSpy,
          };
        },
      };
    });
    const firstPending = generateWithProvider({
      providerId: 'gemini',
      apiKey: key,
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Stream stall 1',
      signal: firstChunkAbort.signal,
      onToken: () => {},
    });
    setTimeout(() => firstChunkAbort.abort(), 5);
    await expect(firstPending).rejects.toThrow(/Request cancelled by user/);
    expect(firstChunkReturnSpy).toHaveBeenCalled();

    // C. Abort while waiting for a SUBSEQUENT chunk after chunk 1 arrived
    const midStreamAbort = new AbortController();
    const midStreamReturnSpy = vi.fn(async () => ({ value: undefined, done: true as const }));
    let pullCount = 0;
    geminiMockState.generateContentStream.mockImplementationOnce(async () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            pullCount += 1;
            if (pullCount === 1) {
              return Promise.resolve({ value: { text: 'Opening chunk ' }, done: false });
            }
            return new Promise<IteratorResult<{ text: string }>>(() => {});
          },
          return: midStreamReturnSpy,
        };
      },
    }));
    const seenTokens: string[] = [];
    const midPending = generateWithProvider({
      providerId: 'gemini',
      apiKey: key,
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Stream stall 2',
      signal: midStreamAbort.signal,
      onToken: (t) => {
        seenTokens.push(t);
        midStreamAbort.abort();
      },
    });
    await expect(midPending).rejects.toThrow(/Request cancelled by user/);
    expect(seenTokens).toEqual(['Opening chunk ']);
    expect(midStreamReturnSpy).toHaveBeenCalled();

    // D. Non-streaming in-flight cancellation passes config.abortSignal and rejects immediately on abort
    const nonStreamAbort = new AbortController();
    geminiMockState.generateContent.mockImplementationOnce((opts: { config?: { abortSignal?: AbortSignal } }) => {
      expect(opts.config?.abortSignal).toBe(nonStreamAbort.signal);
      return new Promise(() => {});
    });
    const nonStreamPending = generateWithProvider({
      providerId: 'gemini',
      apiKey: key,
      model: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      userPrompt: 'Non-stream hang',
      signal: nonStreamAbort.signal,
    });
    setTimeout(() => nonStreamAbort.abort(), 5);
    await expect(nonStreamPending).rejects.toThrow(/Request cancelled by user/);
  });

  it('32. [SOURCE CHECK] Enforces build-hashed PWA cache versions, selective precache exclusions, and safe update cleanup', () => {
    const viteCfg = fs.readFileSync(path.resolve('vite.config.ts'), 'utf-8');
    expect(viteCfg).toContain("return 'gemini-sdk'");
    expect(viteCfg).toContain('/assets/gemini-sdk-');
    expect(viteCfg).toContain('/assets/AIConnectionsModal-');
    expect(viteCfg).toContain('/assets/ModelComparisonTab-');
    expect(viteCfg).toContain('shouldPrecacheAsset');
    expect(viteCfg).toContain('novel-agent-v4-');

    const swSrc = fs.readFileSync(path.resolve('public/sw.js'), 'utf-8');
    expect(swSrc).toContain('/* __CACHE_NAME__ */');
    expect(swSrc).toContain('/* __PRECACHE_ASSETS__ */');
    // skipWaiting runs strictly after cache.addAll resolves so failed updates leave existing offline cache intact
    expect(swSrc).toMatch(/cache\.addAll\(ASSETS_TO_CACHE\)\)\s*\/\/.*\n\s*\.then\(\(\)\s*=>\s*self\.skipWaiting\(\)\)/);
    expect(swSrc).toContain("cacheName.startsWith('novel-agent-') || cacheName.startsWith('ai-novel-studio-')");
  });

  it('33. [SOURCE CHECK] Keeps metadata.json, .env.example, and package.json strictly consistent with client-only BYOK', () => {
    const metadataRaw = fs.readFileSync(path.resolve('metadata.json'), 'utf-8');
    const metadata = JSON.parse(metadataRaw);
    expect(metadata.majorCapabilities || []).not.toContain('MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API');

    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf-8');
    expect(envExample).not.toMatch(/^GEMINI_API_KEY=/m);
    expect(envExample).not.toMatch(/^APP_URL=/m);

    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf-8'));
    expect(pkg.dependencies?.express).toBeUndefined();
    expect(pkg.dependencies?.dotenv).toBeUndefined();
    expect(pkg.devDependencies?.['@types/express']).toBeUndefined();
  });

  it('34. [REAL LOCAL / OFFLINE] Detects modern iPadOS (MacIntel + touch) and iOS devices while omitting non-mobile desktop browsers', () => {
    // Classic iPhone & iPad UA
    expect(isAppleMobileDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 'iPhone', 5)).toBe(true);
    expect(isAppleMobileDevice('Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)', 'iPad', 5)).toBe(true);

    // Modern iPadOS 13+ reporting Macintosh UA + MacIntel platform + >1 touch points
    expect(
      isAppleMobileDevice(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        'MacIntel',
        5
      )
    ).toBe(true);

    // Desktop macOS, Windows, Linux, Android should return false for iOS A2HS modal
    expect(
      isAppleMobileDevice(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        'MacIntel',
        0
      )
    ).toBe(false);
    expect(isAppleMobileDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0', 'Win32', 0)).toBe(false);
    expect(isAppleMobileDevice('Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0', 'Linux x86_64', 0)).toBe(false);
    expect(isAppleMobileDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0', 'Linux armv8l', 5)).toBe(false);
  });

  it('35. [SOURCE CHECK] Enforces universal web-standard layout (100dvh, ARIA dialogs, Escape handling, IME guard), zero native OS wrappers, and Compatibility Matrix coverage', () => {
    const assistantShellSrc = fs.readFileSync(path.resolve('src/components/assistant/StandaloneAssistantShell.tsx'), 'utf-8');
    const studioShellSrc = fs.readFileSync(path.resolve('src/components/studio/NovelStudioShell.tsx'), 'utf-8');
    expect(assistantShellSrc).toContain('supports-[height:100dvh]:h-[100dvh]');
    expect(studioShellSrc).toContain('supports-[height:100dvh]:h-[100dvh]');
    expect(studioShellSrc).toContain('role="dialog"');
    expect(studioShellSrc).toContain('aria-modal="true"');
    expect(studioShellSrc).toContain("if (e.key !== 'Escape') return;");

    const chatSrc = fs.readFileSync(path.resolve('src/components/AIChatWorkspace.tsx'), 'utf-8');
    expect(chatSrc).toContain('!e.nativeEvent.isComposing');
    expect(chatSrc).toContain('min-h-0');

    const cssSrc = fs.readFileSync(path.resolve('src/index.css'), 'utf-8');
    expect(cssSrc).toContain(':focus-visible');
    expect(cssSrc).toContain('@supports (-webkit-touch-callout: none)');

    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf-8'));
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const depName of Object.keys(allDeps)) {
      expect(depName).not.toMatch(/^@capacitor\/|^cordova-|^electron$|^react-native$/);
    }

    const matrix = fs.readFileSync(path.resolve('COMPATIBILITY_MATRIX.md'), 'utf-8');
    for (const target of [
      'Windows',
      'macOS',
      'Linux',
      'ChromeOS',
      'Android',
      'iPhone',
      'iPad',
      'Google Chrome',
      'Microsoft Edge',
      'Mozilla Firefox',
      'Apple Safari',
      'Pending',
    ]) {
      expect(matrix).toContain(target);
    }
  });

  it('36. [REAL LOCAL / OFFLINE] Probes navigator.storage persistence gracefully across supporting and unsupported environments', async () => {
    await StorageService.ensureInitialized();

    const originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    try {
      // Unsupported storage manager (e.g., older/restricted environment)
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: undefined,
      });
      expect(await StorageService.getStoragePersistenceStatus()).toBe('unsupported');
      expect(await StorageService.requestPersistentStorage()).toBe('unsupported');
      const reportUnsupported = await collectBetaDiagnosticReport();
      expect(reportUnsupported.storage.persistence).toBe('unsupported');

      // Best-effort -> Granted transition
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: {
          persisted: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
          persist: vi.fn().mockResolvedValueOnce(true),
          estimate: vi.fn().mockResolvedValue({ usage: 1024, quota: 1024 * 1024 }),
        },
      });
      expect(await StorageService.getStoragePersistenceStatus()).toBe('best-effort');
      expect(await StorageService.requestPersistentStorage()).toBe('granted');
      const reportGranted = await collectBetaDiagnosticReport();
      expect(reportGranted.storage.persistence).toBe('granted');
    } finally {
      if (originalStorageDescriptor) {
        Object.defineProperty(navigator, 'storage', originalStorageDescriptor);
      } else {
        Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
      }
    }
  });

  it('37. [REAL LOCAL / OFFLINE] Wraps Tab/Shift+Tab focus inside dialog boundaries and restores focus in hook cleanup', () => {
    const container = { id: 'dialog' };
    const first = { id: 'first-btn' };
    const mid = { id: 'mid-input' };
    const last = { id: 'last-btn' };
    const outside = { id: 'outside-btn' };
    const focusables = [first, mid, last];

    // Shift+Tab from first wraps to last; Shift+Tab from container wraps to last
    expect(resolveFocusTrapTarget(focusables, first, container, true)).toBe(last);
    expect(resolveFocusTrapTarget(focusables, container, container, true)).toBe(last);

    // Tab from last wraps to first; Tab/Shift+Tab in middle lets browser advance naturally (returns null)
    expect(resolveFocusTrapTarget(focusables, last, container, false)).toBe(first);
    expect(resolveFocusTrapTarget(focusables, mid, container, false)).toBeNull();
    expect(resolveFocusTrapTarget(focusables, mid, container, true)).toBeNull();

    // Outside focus pulls back into dialog on Tab (first) or Shift+Tab (last)
    expect(resolveFocusTrapTarget(focusables, outside, container, false)).toBe(first);
    expect(resolveFocusTrapTarget(focusables, outside, container, true)).toBe(last);

    // Empty dialog keeps focus on container
    expect(resolveFocusTrapTarget([], null, container, false)).toBe(container);

    // Confirm hook cleans up & restores previouslyFocused element
    expect(typeof useDialogAccessibility).toBe('function');
    const hookSrc = fs.readFileSync(path.resolve('src/hooks/useDialogAccessibility.ts'), 'utf-8');
    expect(hookSrc).toContain('previouslyFocused.focus()');
    expect(hookSrc).toContain("if (e.key === 'Escape' && onEscape)");
  });

  it('38. [SOURCE CHECK] Enforces focus-trap hook wiring, ARIA tablists, keyboard list items, and IME composition guards across modules', () => {
    const modalFiles = [
      'src/components/studio/NovelStudioShell.tsx',
      'src/components/assistant/StandaloneAssistantShell.tsx',
      'src/components/NewProjectModal.tsx',
      'src/components/AIConnectionsModal.tsx',
      'src/components/ExportModal.tsx',
      'src/components/PWAInstallButton.tsx',
      'src/components/AIChatWorkspace.tsx',
    ];
    for (const file of modalFiles) {
      const src = fs.readFileSync(path.resolve(file), 'utf-8');
      expect(src).toContain('useDialogAccessibility');
    }

    const tablistFiles = ['src/components/RightInspectorPanel.tsx', 'src/components/AIConnectionsModal.tsx'];
    for (const file of tablistFiles) {
      const src = fs.readFileSync(path.resolve(file), 'utf-8');
      expect(src).toContain('role="tablist"');
      expect(src).toContain('role="tab"');
      expect(src).toContain('aria-selected=');
    }

    const keyboardCardFiles = [
      'src/components/LeftSidebar.tsx',
      'src/components/modules/ChaptersTab.tsx',
      'src/components/modules/CharactersTab.tsx',
      'src/components/modules/WorldTab.tsx',
      'src/components/modules/ResearchTab.tsx',
      'src/components/modules/TimelineTab.tsx',
    ];
    for (const file of keyboardCardFiles) {
      const src = fs.readFileSync(path.resolve(file), 'utf-8');
      expect(src).toContain('role="button"');
      expect(src).toContain('tabIndex={0}');
      expect(src).toContain("e.key === 'Enter' || e.key === ' '");
    }

    const imeGuardFiles = [
      'src/components/AIChatWorkspace.tsx',
      'src/components/LeftSidebar.tsx',
      'src/components/modules/StoryBibleTab.tsx',
      'src/components/modules/TimelineTab.tsx',
    ];
    for (const file of imeGuardFiles) {
      const src = fs.readFileSync(path.resolve(file), 'utf-8');
      expect(src).toContain('!e.nativeEvent.isComposing');
    }
  });

  it('39. [REAL LOCAL / OFFLINE] Sanitizes external citation URLs against javascript/data XSS and enforces safe rel attributes', () => {
    expect(sanitizeExternalUrl('https://example.com/archive?page=2')).toBe('https://example.com/archive?page=2');
    expect(sanitizeExternalUrl('  http://localhost:8080/ref  ')).toBe('http://localhost:8080/ref');
    expect(sanitizeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeExternalUrl('JAVASCRIPT:confirm(document.cookie)')).toBeNull();
    expect(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeExternalUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeExternalUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeExternalUrl('not a url')).toBeNull();
    expect(sanitizeExternalUrl('   ')).toBeNull();

    const researchSrc = fs.readFileSync(path.resolve('src/components/modules/ResearchTab.tsx'), 'utf-8');
    expect(researchSrc).toContain('sanitizeExternalUrl');
    expect(researchSrc).toContain('rel="noopener noreferrer"');

    const connectionsSrc = fs.readFileSync(path.resolve('src/components/AIConnectionsModal.tsx'), 'utf-8');
    expect(connectionsSrc).not.toContain('rel="noreferrer"');
    expect(connectionsSrc).toContain('rel="noopener noreferrer"');
  });

  it('40. [REAL LOCAL / OFFLINE] Counts English/Hindi/100k+ words fast, detects capabilities, and handles clipboard fallbacks safely', async () => {
    const samples = [
      '',
      '   \n\t  ',
      'One two  three\nfour\tfive.',
      'सूरज ढल रहा था और अरावली की पहाड़ियों पर छाया फैल रही थी।',
      'Chapter prose word '.repeat(6000), // 18,000 words (~114k chars)
    ];
    for (const s of samples) {
      const expected = s.trim() ? s.trim().split(/\s+/).length : 0;
      expect(countWordsFast(s)).toBe(expected);
    }

    const caps = detectBrowserCapabilities();
    expect(caps.indexedDB).toBe(true);
    expect(caps.abortController).toBe(true);
    expect(typeof caps.clipboardAsync).toBe('boolean');
    expect(typeof caps.persistentStorageApi).toBe('boolean');

    // Clipboard fallback should return false gracefully in non-DOM test runtime without throwing
    const originalNavClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) },
      });
      await expect(copyTextSafely('Test draft text')).resolves.toBe(false);
    } finally {
      if (originalNavClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalNavClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      }
    }
  });

  it('41. [REAL LOCAL / OFFLINE] Preserves memoryCache unchanged when createProjectBundle or deleteProject transaction aborts', async () => {
    await StorageService.ensureInitialized();
    const now = Date.now();
    await StorageService.createProjectBundle({
      novel: {
        id: 'proj-base-41',
        title: 'Base Novel',
        genre: 'Drama',
        language: 'English',
        synopsis: '',
        targetWordCount: 20000,
        targetChapters: 10,
        tone: 'Warm',
        writingStyle: 'Literary',
        status: 'Drafting',
        createdAt: now,
        updatedAt: now,
      },
      bible: {
        novelId: 'proj-base-41',
        premise: 'P',
        themes: ['Memory'],
        setting: 'City',
        narrativePerspective: 'First person',
        storyRules: [],
        importantFacts: [],
        writingConstraints: [],
      },
      characters: [],
      world: [],
      research: [],
      timeline: [],
      chapters: [],
    });

    const novelsBefore = StorageService.getNovels();
    const activeBefore = StorageService.getActiveNovelId();
    expect(novelsBefore.length).toBe(1);
    expect(activeBefore).toBe('proj-base-41');

    // Force IDB transaction failure by rejecting db.transaction
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => {
      throw new DOMException('Simulated quota reached', 'QuotaExceededError');
    });

    try {
      await expect(
        StorageService.createProjectBundle({
          novel: {
            id: 'proj-should-rollback',
            title: 'Should Not Persist',
            genre: 'Mystery',
            language: 'English',
            synopsis: '',
            targetWordCount: 10000,
            targetChapters: 5,
            tone: 'Dark',
            writingStyle: 'Crisp',
            status: 'Drafting',
            createdAt: now,
            updatedAt: now,
          },
          bible: {
            novelId: 'proj-should-rollback',
            premise: '',
            themes: [],
            setting: '',
            narrativePerspective: 'Third person limited',
            storyRules: [],
            importantFacts: [],
            writingConstraints: [],
          },
          characters: [],
          world: [],
          research: [],
          timeline: [],
          chapters: [],
        })
      ).rejects.toThrow(/quota/i);

      expect(StorageService.getNovels().map((n) => n.id)).toEqual(novelsBefore.map((n) => n.id));
      expect(StorageService.getActiveNovelId()).toBe(activeBefore);

      await expect(StorageService.deleteProject(activeBefore)).rejects.toThrow(/quota/i);
      expect(StorageService.getNovels().map((n) => n.id)).toEqual(novelsBefore.map((n) => n.id));
      expect(StorageService.getActiveNovelId()).toBe(activeBefore);
    } finally {
      txSpy.mockRestore();
    }
  });

  it('42. [REAL LOCAL / OFFLINE] Duplicates projects atomically with collision-safe IDs and all intelligence/reference slices', async () => {
    await StorageService.ensureInitialized();
    const now = Date.now();
    const sourceId = 'proj-src-42';
    await StorageService.createProjectBundle({
      novel: {
        id: sourceId,
        title: 'Original Source Novel',
        genre: 'Fantasy',
        language: 'English',
        synopsis: '',
        targetWordCount: 50000,
        targetChapters: 12,
        tone: 'Epic',
        writingStyle: 'Cinematic',
        status: 'Drafting',
        createdAt: now,
        updatedAt: now,
      },
      bible: {
        novelId: sourceId,
        premise: 'P',
        themes: ['Courage'],
        setting: 'Harbor',
        narrativePerspective: 'Third person limited',
        storyRules: [],
        importantFacts: [],
        writingConstraints: [],
      },
      characters: [],
      world: [],
      research: [],
      timeline: [],
      chapters: [],
    });

    await StorageService.saveCanonFacts(sourceId, [
      {
        id: 'f-dup-1',
        projectId: sourceId,
        category: 'World Rule',
        statement: 'Moonlight Pact: no steel after dusk',
        locked: true,
        createdAt: now,
      },
    ]);
    await StorageService.savePlotThreads(sourceId, [
      {
        id: 'pt-dup-1',
        projectId: sourceId,
        title: 'Missing Letter',
        type: 'mystery',
        status: 'open',
        description: 'Found in desk',
      },
    ]);
    await StorageService.saveProjectFiles(sourceId, [
      {
        id: 'pf-dup-1',
        projectId: sourceId,
        name: 'map-notes.txt',
        mimeType: 'text/plain',
        size: 18,
        content: 'Harbor gate north',
        createdAt: now,
      },
    ]);

    const copy = await StorageService.duplicateProject(sourceId);
    expect(copy).not.toBeNull();
    expect(copy!.id).not.toBe(sourceId);
    expect(StorageService.getCanonFacts(copy!.id).map((f) => f.statement)).toEqual(['Moonlight Pact: no steel after dusk']);
    expect(StorageService.getCanonFacts(copy!.id)[0].projectId).toBe(copy!.id);
    expect(StorageService.getPlotThreads(copy!.id).map((p) => p.title)).toEqual(['Missing Letter']);
    expect(StorageService.getProjectFiles(copy!.id).map((pf) => pf.name)).toEqual(['map-notes.txt']);
    expect(StorageService.getProjectFiles(copy!.id)[0].projectId).toBe(copy!.id);
  });

  it('43. [REAL LOCAL / OFFLINE] Distinguishes request timeouts from user aborts and reports accurate Gemini REST auth header metadata', () => {
    const abortErr = new DOMException('Aborted', 'AbortError');
    expect(normalizeProviderError(abortErr, 'openai', '', false)).toBe('Request cancelled by user.');
    expect(normalizeProviderError(abortErr, 'openai', '', true)).toMatch(/Request timed out waiting for OpenAI/);
    expect(PROVIDER_CATALOG.gemini.authFormat).toContain('x-goog-api-key');
  });

  it('44. [SOURCE CHECK] Enforces SW navigation network-first fallback, http(s) scheme guard, and reduced-motion accessibility CSS', () => {
    const swSrc = fs.readFileSync(path.resolve('public/sw.js'), 'utf-8');
    expect(swSrc).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'");
    expect(swSrc).toContain("event.request.mode === 'navigate'");
    expect(swSrc).toContain("caches.match('/index.html')");

    const cssSrc = fs.readFileSync(path.resolve('src/index.css'), 'utf-8');
    expect(cssSrc).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('45. [REAL LOCAL / OFFLINE] Enforces Local Bridge RAM-only tokens, project isolation, read-only scope, and pre-write approval queue', async () => {
    await StorageService.ensureInitialized();
    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const projAllowed = createRecordsFromStarterPack(blankPack, 'proj-allowed', 'Allowed Novel', 'Drama', 'English');
    const projSecret = createRecordsFromStarterPack(blankPack, 'proj-secret', 'Hidden Novel', 'Mystery', 'English');
    await StorageService.createProjectBundle(projAllowed);
    await StorageService.createProjectBundle(projSecret);

    LocalBridgeService.revokeAllSessions();
    LocalBridgeService.saveConfig({ enabled: true, requireExplicitApprovalForWrite: true, defaultScope: 'read-only' });

    // Create read-only session scoped strictly to proj-allowed
    const roSession = LocalBridgeService.createSession('Test Client RO', 'read-only', ['proj-allowed']);
    expect(roSession.token).toContain('mcp_token_');
    // Plaintext token MUST NEVER exist in localStorage
    expect(localStorage.getItem('novel_agent_mcp_sessions') || '').not.toContain(roSession.token);
    expect(localStorage.getItem('ai_novel_studio_mcp_sessions') || '').not.toContain(roSession.token);

    // Attempt write tool with read-only session -> denied
    const writeAttempt = await LocalBridgeService.handleRemoteRequest(roSession.token, {
      toolName: 'create_chapter',
      arguments: { projectId: 'proj-allowed', title: 'Test Ch' },
    });
    expect(writeAttempt.success).toBe(false);
    expect(writeAttempt.error).toContain('Access denied: Session scope is read-only');

    // Attempt reading unauthorized project -> denied
    const unauthorizedRead = await LocalBridgeService.handleRemoteRequest(roSession.token, {
      toolName: 'get_project_overview',
      arguments: { projectId: 'proj-secret' },
    });
    expect(unauthorizedRead.success).toBe(false);
    expect(unauthorizedRead.error).toContain('outside authorized session scope');

    // list_projects filters out unauthorized projects
    const filteredList = await LocalBridgeService.handleRemoteRequest(roSession.token, {
      toolName: 'list_projects',
      arguments: {},
    });
    expect(filteredList.success).toBe(true);
    expect((filteredList.data as Array<{ id: string }>).map((p) => p.id)).toEqual(['proj-allowed']);

    // Create read-write session and verify pre-write approval DOES NOT mutate IndexedDB until approved
    const rwSession = LocalBridgeService.createSession('Test Client RW', 'read-write', ['proj-allowed']);
    const validToken = rwSession.token;
    const chaptersBefore = StorageService.getChapters('proj-allowed').length;

    const pendingWrite = await LocalBridgeService.handleRemoteRequest(validToken, {
      toolName: 'create_chapter',
      arguments: { projectId: 'proj-allowed', title: 'Gated Chapter', content: 'Draft text' },
    });
    expect(pendingWrite.success).toBe(false);
    expect(pendingWrite.requiresApproval).toBe(true);
    expect(pendingWrite.approvalId).toBeTruthy();
    expect(StorageService.getChapters('proj-allowed')).toHaveLength(chaptersBefore);

    // Approve & execute queued write -> now mutates IndexedDB
    const approvedRes = await LocalBridgeService.approveWriteRequest(pendingWrite.approvalId!);
    expect(approvedRes.success).toBe(true);
    expect(StorageService.getChapters('proj-allowed')).toHaveLength(chaptersBefore + 1);

    // Revoke session and verify rejection
    LocalBridgeService.revokeSession(rwSession.sessionId);
    const revokedAttempt = await LocalBridgeService.handleRemoteRequest(validToken, {
      toolName: 'list_projects',
      arguments: {},
    });
    expect(revokedAttempt.success).toBe(false);
    expect(revokedAttempt.error).toContain('Unauthorized or expired MCP session token');
  });

  it('46. [MOCKED FETCH] Marks A2AAdapter experimental and performs full MCP initialize -> tools/list -> tools/call without persisting bearer keys', async () => {
    MCPClientService.clearAllSessionCredentialsForTests();
    const localCard = A2AAdapter.getLocalAgentCard();
    expect(localCard.agentId).toBe('novel-agent-v1');
    expect(localCard.experimental).toBe(true);
    expect(localCard.status).toBe('experimental-discovery-only');
    expect(localCard.limitations.length).toBeGreaterThan(0);

    const negotiation = A2AAdapter.negotiateCapability(localCard);
    expect(negotiation.compatible).toBe(true);
    expect(negotiation.experimental).toBe(true);
    expect(negotiation.sharedProtocols).toContain('mcp-streamable-http');

    const bearerSecret = 'sk-ext-session-only-secret-456';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      // 1. initialize
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'Mock External MCP', version: '1.0.0' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-abc-1' } }
        )
      )
      // 2. notifications/initialized
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      // 3. tools/list
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: { tools: [{ name: 'external_research_tool', description: 'Search historical archives' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      // 4. resources/list
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: { resources: [{ uri: 'archive://history', name: 'Historical Archive' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      // 5. tools/call
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            result: { content: [{ type: 'text', text: 'Found 3 matching records.' }], queryResult: 'Found 3 matching records.' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const conn = await MCPClientService.testAndConnect('https://external-mcp.test/rpc', 'Test Archive MCP', bearerSecret);
    expect(conn.status).toBe('connected');
    expect(conn.sessionId).toBe('sess-abc-1');
    expect(conn.protocolVersion).toBe('2025-03-26');
    expect(conn.hasSessionCredential).toBe(true);
    expect(conn.tools).toHaveLength(1);
    expect(conn.resources).toHaveLength(1);
    expect(localStorage.getItem('novel_agent_external_mcp_connectors') || '').not.toContain(bearerSecret);
    expect(localStorage.getItem('ai_novel_studio_external_mcp_connectors') || '').not.toContain(bearerSecret);

    const toolRes = await MCPClientService.executeExternalTool(conn.id, 'external_research_tool', { query: 'dynasty' });
    expect(toolRes.queryResult).toBe('Found 3 matching records.');
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    MCPClientService.disconnect(conn.id);
    expect(MCPClientService.getConnectors()).toHaveLength(0);
    expect(MCPClientService.getSessionCredential(conn.id)).toBeUndefined();
  });

  it('47. [REAL HTTP + SSE WORKER] Runs full OAuth 2.1 PKCE + Streamable HTTP MCP flow over real Node HTTP server', async () => {
    resetWorkerMemoryStateForTests();
    MCPClientService.clearAllSessionCredentialsForTests();

    const storedChapters = [
      {
        id: 'ch-remote-1',
        novelId: 'remote-proj-1',
        chapterNumber: 1,
        title: 'Moonlit Crossing',
        content: 'Initial remote manuscript text.',
        wordCount: 4,
        updatedAt: 1000,
      },
    ];
    const storageProvider: RemoteStorageProvider = {
      async listProjects() {
        return [
          { id: 'remote-proj-1', title: 'Remote Chronicles', genre: 'Fantasy', updatedAt: 1000 },
          { id: 'remote-proj-2', title: 'Private Second Book', genre: 'Mystery', updatedAt: 1000 },
        ];
      },
      async getProject(_u, pid) {
        return pid === 'remote-proj-1'
          ? { id: 'remote-proj-1', title: 'Remote Chronicles', genre: 'Fantasy', updatedAt: 1000 }
          : null;
      },
      async listChapters(_u, pid) {
        return pid === 'remote-proj-1' ? storedChapters : [];
      },
      async getChapter(_u, pid, cid) {
        return pid === 'remote-proj-1' ? storedChapters.find((c) => c.id === cid) || null : null;
      },
      async upsertChapter(_u, _pid, ch) {
        const idx = storedChapters.findIndex((c) => c.id === ch.id);
        if (idx >= 0) storedChapters[idx] = ch;
        else storedChapters.push(ch);
        return ch;
      },
    };

    const server = http.createServer(async (req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as any).port}`;
      const fullUrl = new URL(req.url || '/', origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyBuf = Buffer.concat(chunks);
      const webReq = new Request(fullUrl.toString(), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? undefined : bodyBuf,
      });
      const webRes = await mcpWorker.fetch(webReq, {
        STORAGE_PROVIDER: storageProvider,
        ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true',
        ENABLE_REMOTE_WRITES: 'true',
        VERIFY_ID_TOKEN: async (tok) => (tok === 'fb-owner-1' ? { uid: 'author-1' } : null),
      });
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const respBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(respBuf);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Verify well-known metadata endpoints
      const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      expect(prmRes.status).toBe(200);
      const prm = await prmRes.json();
      expect(prm.resource).toBe(`${baseUrl}/mcp`);

      // 2. Real OAuth 2.1 PKCE (S256) authorize (Firebase Bearer verified) + token exchange
      const codeVerifier = 'a_valid_rfc7636_pkce_code_verifier_string_with_43_plus_chars_12345';
      const codeChallenge = await computeS256CodeChallenge(codeVerifier);
      const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer fb-owner-1',
        },
        body: JSON.stringify({
          client_id: 'chatgpt-client',
          redirect_uri: 'https://chatgpt.com/connector/oauth/callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          write_consent_granted: true,
          authorized_projects: ['remote-proj-1'],
        }),
      });
      expect(authRes.status).toBe(200);
      const { code } = await authRes.json();
      expect(code).toMatch(/^auth_code_/);

      const tokRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          code_verifier: codeVerifier,
          client_id: 'chatgpt-client',
          redirect_uri: 'https://chatgpt.com/connector/oauth/callback',
        }),
      });
      expect(tokRes.status).toBe(200);
      const tokJson = await tokRes.json();
      expect(tokJson.access_token).toMatch(/^mcp_at_/);

      // 3. Connect MCPClientService directly against the real local HTTP Worker
      const conn = await MCPClientService.testAndConnect(`${baseUrl}/mcp`, 'Live Worker MCP', tokJson.access_token);
      expect(conn.status).toBe('connected');
      expect(conn.sessionId).toMatch(/^mcp_sess_/);
      expect(conn.tools.map((t) => t.name)).toContain('list_projects');
      expect(conn.resources.map((r) => r.uri)).toEqual(['novel://remote-proj-1/overview']);

      // 4. Execute read tool + read resource over real HTTP
      const listProjectsRes = await MCPClientService.executeExternalTool(conn.id, 'list_projects', {});
      expect((listProjectsRes.structuredContent as any).projects.map((p: any) => p.id)).toEqual(['remote-proj-1']);

      const readRes = await MCPClientService.readExternalResource(conn.id, 'novel://remote-proj-1/overview');
      expect(readRes.contents[0].text).toContain('Remote Chronicles');

      // 5. Execute Streamable SSE tool call requiring out-of-band authenticated owner approval
      const sseProposalRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokJson.access_token}`,
          'Mcp-Session-Id': conn.sessionId!,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 98,
          method: 'tools/call',
          params: {
            name: 'update_chapter',
            arguments: { projectId: 'remote-proj-1', chapterId: 'ch-remote-1', content: 'Approved SSE update', approved: true },
          },
        }),
      });
      expect(sseProposalRes.headers.get('content-type')).toContain('text/event-stream');
      const proposalText = await sseProposalRes.text();
      expect(proposalText).toContain('requiresApproval');
      expect(storedChapters[0].content).toBe('Initial remote manuscript text.');
      const proposalData = JSON.parse(proposalText.split('data: ')[1].trim());
      const approvalId = proposalData.result.approvalId;

      // Owner approves out-of-band using verified Firebase Bearer token
      const approveRes = await fetch(`${baseUrl}/api/approvals/${approvalId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer fb-owner-1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expectedContentHash: proposalData.result.contentHash }),
      });
      expect(approveRes.status).toBe(200);

      // Replay with verified approvalId -> commits update over SSE
      const sseCommitRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokJson.access_token}`,
          'Mcp-Session-Id': conn.sessionId!,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'update_chapter',
            arguments: { projectId: 'remote-proj-1', chapterId: 'ch-remote-1', content: 'Approved SSE update', approvalId },
          },
        }),
      });
      expect(sseCommitRes.headers.get('content-type')).toContain('text/event-stream');
      const sseBody = await sseCommitRes.text();
      expect(sseBody).toContain('event: message');
      expect(sseBody).toContain('Approved SSE update');
      expect(storedChapters[0].content).toBe('Approved SSE update');
    } finally {
      server.close();
    }
  });

  it('48. [REAL WORKER LOGIC] Rejects invalid PKCE verifiers, replayed codes, revoked tokens, unauthorized projects, and unapproved writes', async () => {
    resetWorkerMemoryStateForTests();
    const origin = 'https://mcp.example.test';
    const verifier = 'secure_pkce_verifier_value_at_least_43_characters_long_987654';
    const challenge = await computeS256CodeChallenge(verifier);
    const workerTestEnv = {
      ALLOW_IN_MEMORY_KV_FOR_TESTS: 'true',
      ENABLE_REMOTE_WRITES: 'true',
      VERIFY_ID_TOKEN: async (tok: string) => (tok === 'fb-u1-token' ? { uid: 'u1' } : null),
    };

    // A. Authorize read-only token scoped to proj-only-1
    const authRes = await mcpWorker.fetch(
      new Request(`${origin}/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer fb-u1-token',
        },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read',
          authorized_projects: ['proj-only-1'],
        }),
      }),
      workerTestEnv
    );
    const { code } = await authRes.json();

    // Wrong verifier rejected
    const badPkce = await mcpWorker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          code_verifier: 'wrong_verifier_string_that_is_over_43_chars_long_123456',
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
        }),
      }),
      workerTestEnv
    );
    expect(badPkce.status).toBe(400);

    // Auth code replay rejected (single-use code was consumed above)
    const replay = await mcpWorker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
        }),
      }),
      workerTestEnv
    );
    expect(replay.status).toBe(400);

    // B. Issue read-write token, enforce missing Mcp-Session-Id & unapproved write & unbound storage
    const rwAuth = await mcpWorker.fetch(
      new Request(`${origin}/oauth/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer fb-u1-token',
        },
        body: JSON.stringify({
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          scope: 'mcp:read mcp:write',
          write_consent_granted: true,
          authorized_projects: ['proj-1'],
        }),
      }),
      workerTestEnv
    );
    const { code: rwCode } = await rwAuth.json();
    const rwTokRes = await mcpWorker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: rwCode,
          code_verifier: verifier,
          client_id: 'c1',
          redirect_uri: 'https://app.test/cb',
        }),
      }),
      workerTestEnv
    );
    const { access_token } = await rwTokRes.json();

    // Missing bearer returns 401 with WWW-Authenticate
    const noAuth = await mcpWorker.fetch(new Request(`${origin}/mcp`, { method: 'POST' }), workerTestEnv);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('WWW-Authenticate')).toContain('oauth-protected-resource');

    // Initialize session
    const initRes = await mcpWorker.fetch(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      workerTestEnv
    );
    const sid = initRes.headers.get('Mcp-Session-Id')!;
    expect(sid).toMatch(/^mcp_sess_/);

    // Calling without BYOS storage returns explicit NO_REMOTE_STORAGE_BOUND error
    const noStoreRes = await mcpWorker.fetch(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } }),
      }),
      workerTestEnv
    );
    const noStoreJson = await noStoreRes.json();
    expect(noStoreJson.result.isError).toBe(true);
    expect(noStoreJson.result.content[0].text).toContain('NO_REMOTE_STORAGE_BOUND');

    // Unauthorized project denied even with storage attached
    let mutated = false;
    const mockStore: RemoteStorageProvider = {
      async listProjects() {
        return [{ id: 'proj-1', title: 'One' }, { id: 'proj-2', title: 'Two' }];
      },
      async getProject() {
        return { id: 'proj-1', title: 'One' };
      },
      async listChapters() {
        return [];
      },
      async getChapter() {
        return { id: 'c1', novelId: 'proj-1', chapterNumber: 1, title: 'Ch1', content: 'Old', wordCount: 1, updatedAt: 1 };
      },
      async upsertChapter(_u, _p, ch) {
        mutated = true;
        return ch;
      },
    };

    const crossProject = await mcpWorker.fetch(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_chapters', arguments: { projectId: 'proj-2' } } }),
      }),
      { ...workerTestEnv, STORAGE_PROVIDER: mockStore }
    );
    const crossJson = await crossProject.json();
    expect(crossJson.error.code).toBe(-32003);

    // Unapproved write returns requiresApproval and does NOT mutate (even if client claims approved: true)
    const unapprovedWrite = await mcpWorker.fetch(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'update_chapter', arguments: { projectId: 'proj-1', chapterId: 'c1', content: 'New', approved: true } },
        }),
      }),
      { ...workerTestEnv, STORAGE_PROVIDER: mockStore }
    );
    const unapprovedJson = await unapprovedWrite.json();
    expect(unapprovedJson.result.requiresApproval).toBe(true);
    expect(mutated).toBe(false);

    // Revoke token -> subsequent request fails with 401
    await mcpWorker.fetch(
      new Request(`${origin}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: access_token }),
      }),
      workerTestEnv
    );
    const afterRevoke = await mcpWorker.fetch(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${access_token}`, 'Mcp-Session-Id': sid, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
      }),
      workerTestEnv
    );
    expect(afterRevoke.status).toBe(401);
  });

  it('49. [REAL LOCAL / OFFLINE] RemoteMCPServerService enforces PKCE S256, token refresh rotation, revocation, expiry, and pre-write approval', async () => {
    await StorageService.ensureInitialized();
    RemoteMCPServerService.resetForTests();

    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    await StorageService.createProjectBundle(createRecordsFromStarterPack(blankPack, 'rmcp-p1', 'Novel One', 'Drama', 'English'));
    await StorageService.createProjectBundle(createRecordsFromStarterPack(blankPack, 'rmcp-p2', 'Novel Two', 'Mystery', 'English'));

    const verifier = 'remote_mcp_pkce_verifier_secret_value_longer_than_43_chars';
    const challenge = await computeS256CodeChallenge(verifier);
    const code = RemoteMCPServerService.initiateAuth('client-a', challenge, 'https://client.test/cb', 'read-write', {
      userId: 'user-1',
      authorizedProjects: ['rmcp-p1'],
    });

    const tokens = await RemoteMCPServerService.exchangeToken(code, verifier, 'client-a', 'https://client.test/cb');
    expect(tokens).not.toBeNull();

    // Token rotation invalidates previous refresh token
    const rotated = RemoteMCPServerService.refreshAccessToken(tokens!.refreshToken);
    expect(rotated).not.toBeNull();
    expect(RemoteMCPServerService.validateAccessToken(tokens!.accessToken)).toBeNull();
    expect(RemoteMCPServerService.validateAccessToken(rotated!.accessToken)).not.toBeNull();

    // Project isolation blocks rmcp-p2
    const denied = await RemoteMCPServerService.handleRemoteStreamRequest(rotated!.accessToken, {
      toolName: 'get_project_overview',
      arguments: { projectId: 'rmcp-p2' },
    });
    expect(denied.success).toBe(false);

    // Pre-write approval required -> approve -> executes
    const reqArgs = { toolName: 'create_chapter' as const, arguments: { projectId: 'rmcp-p1', title: 'Ch R', content: 'Text' } };
    const gate = await RemoteMCPServerService.handleRemoteStreamRequest(rotated!.accessToken, reqArgs);
    expect(gate.requiresApproval).toBe(true);
    expect(RemoteMCPServerService.approvePendingRemoteWrite(gate.approvalId!, 'user-1')).toBe(true);

    const exec = await RemoteMCPServerService.handleRemoteStreamRequest(rotated!.accessToken, {
      ...reqArgs,
      approvalId: gate.approvalId,
    });
    expect(exec.success).toBe(true);

    // Revocation invalidates access token
    expect(RemoteMCPServerService.revokeToken(rotated!.accessToken)).toBe(true);
    expect(RemoteMCPServerService.validateAccessToken(rotated!.accessToken)).toBeNull();
  });

  it('50. [MOCKED FETCH] MCPClientService rejects JSON-RPC error responses on initialize, parses SSE, and enforces AbortController timeouts', async () => {
    MCPClientService.clearAllSessionCredentialsForTests();

    // A. JSON-RPC -32002 error must NOT mark server connected
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'Server not initialized' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const errConn = await MCPClientService.testAndConnect('https://bad-init.test/mcp', 'Bad Init Server');
    expect(errConn.status).toBe('error');
    expect(errConn.error).toContain('Server not initialized');

    // B. SSE text/event-stream response parsing
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sse-sess-1' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(
        new Response('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"sse_tool","description":"SSE OK"}]}}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      )
      .mockResolvedValueOnce(
        new Response('event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"resources":[]}}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      );
    const sseConn = await MCPClientService.testAndConnect('https://sse.test/mcp', 'SSE Server');
    expect(sseConn.status).toBe('connected');
    expect(sseConn.tools[0].name).toBe('sse_tool');

    // C. AbortController timeout on hung server
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );
    const timeoutConn = await MCPClientService.testAndConnect('https://hung.test/mcp', 'Hung Server', undefined, {
      timeoutMs: 25,
    });
    expect(timeoutConn.status).toBe('error');
    expect(timeoutConn.error).toContain('timed out');
  });

  it('51. [MOCKED GOOGLE DRIVE API] GoogleDriveAdapter performs real Drive v3 create/update/read/list/delete and handles 401 token expiry cleanly', async () => {
    setGoogleDriveAccessTokenForTests('ya29.mock-drive-token-123');
    const adapter = new GoogleDriveAdapter();
    let storedPayload = '';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer ya29.mock-drive-token-123');

      if (url.includes('/drive/v3/files?q=') && url.includes('ai-novel-project-gd-1.json')) {
        return new Response(JSON.stringify({ files: storedPayload ? [{ id: 'drive-file-1', name: 'ai-novel-project-gd-1.json' }] : [] }), { status: 200 });
      }
      if (url.includes('/drive/v3/files?q=') && url.includes('vnd.google-apps.folder')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (url.endsWith('/drive/v3/files?fields=id') && method === 'POST') {
        return new Response(JSON.stringify({ id: 'drive-folder-1' }), { status: 200 });
      }
      if (url.includes('/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
        const body = String(init?.body || '');
        const parts = body.split('Content-Type: application/json; charset=UTF-8\r\n\r\n');
        storedPayload = parts[2].split('\r\n--')[0];
        return new Response(JSON.stringify({ id: 'drive-file-1' }), { status: 200 });
      }
      if (url.includes('/upload/drive/v3/files/drive-file-1?uploadType=media') && method === 'PATCH') {
        storedPayload = String(init?.body || '');
        return new Response(JSON.stringify({ id: 'drive-file-1' }), { status: 200 });
      }
      if (url.includes('/drive/v3/files?q=') && url.includes('orderBy=modifiedTime')) {
        return new Response(JSON.stringify({ files: [{ id: 'drive-file-1', name: 'ai-novel-project-gd-1.json', modifiedTime: '2026-12-19T00:00:00Z' }] }), { status: 200 });
      }
      if (url.endsWith('/drive/v3/files/drive-file-1?alt=media')) {
        return new Response(storedPayload, { status: 200 });
      }
      if (url.endsWith('/drive/v3/files/drive-file-1') && method === 'DELETE') {
        storedPayload = '';
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected mocked Drive URL: ${method} ${url}`);
    });

    const blankPack = STARTER_PACKS.find((p) => p.id === 'blank')!;
    const bundle = createRecordsFromStarterPack(blankPack, 'gd-1', 'Drive Synced Novel', 'Sci-Fi', 'English');
    bundle.chapters[0].content = 'Synced prose line 1.';

    const created = await adapter.writeProjectBundle({
      schemaVersion: 3,
      format: 'ai-novel-studio-byos-v1',
      updatedAt: 1000,
      novel: bundle.novel,
      storyBible: bundle.bible,
      chapters: bundle.chapters,
    });
    expect(created.fileId).toBe('drive-file-1');

    const summaries = await adapter.listDriveProjectFiles();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].title).toBe('Drive Synced Novel');

    await adapter.saveChapters('gd-1', [{ ...bundle.chapters[0], content: 'Updated prose line 2.' }]);
    const readBack = await adapter.readProjectBundle('gd-1');
    expect(readBack?.chapters[0].content).toBe('Updated prose line 2.');

    expect(await adapter.deleteProjectFile('gd-1')).toBe(true);
    expect(fetchSpy).toHaveBeenCalled();

    // 401 clears RAM OAuth token and raises actionable error
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    await expect(adapter.listDriveProjectFiles()).rejects.toThrow(/expired or revoked/i);
    expect(getGoogleDriveAccessToken()).toBeNull();
  });

  it('52. [REAL LOCAL / OFFLINE] Enforces least-privilege drive.file scope and RAM-only OAuth token cleanup on disconnect', async () => {
    expect(GOOGLE_DRIVE_BYOS_SCOPES).toEqual(['https://www.googleapis.com/auth/drive.file']);

    const secretDriveToken = 'ya29.ephemeral-ram-only-drive-secret';
    setGoogleDriveAccessTokenForTests(secretDriveToken);
    expect(getGoogleDriveAccessToken()).toBe(secretDriveToken);

    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!) || '').not.toContain(secretDriveToken);
    }

    const revokeSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 200 }));
    await disconnectGoogleDriveBYOS();
    expect(revokeSpy).toHaveBeenCalledWith(
      expect.stringContaining('https://oauth2.googleapis.com/revoke'),
      expect.objectContaining({ method: 'POST' })
    );
    expect(getGoogleDriveAccessToken()).toBeNull();
  });
});




