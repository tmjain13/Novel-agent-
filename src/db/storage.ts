import {
  Novel,
  StoryBible,
  Character,
  WorldBuildingItem,
  ResearchItem,
  TimelineEvent,
  Chapter,
  AISettings,
  AIProviderId,
  Conversation,
  CanonFact,
  PlotThread,
  StyleProfile,
  ProjectFile,
  WriterRole,
  GlobalAIState,
  ProviderConfig,
} from '../types';
import { DEFAULT_WRITER_ROLES } from '../data/starterPacks';
import { UsageTracker } from '../services/ai/usageTracker';

const LEGACY_STORAGE_KEYS = {
  NOVELS: 'novel_studio_novels',
  STORY_BIBLES: 'novel_studio_bibles',
  CHARACTERS: 'novel_studio_characters',
  WORLD: 'novel_studio_world',
  RESEARCH: 'novel_studio_research',
  TIMELINE: 'novel_studio_timeline',
  CHAPTERS: 'novel_studio_chapters',
  ACTIVE_NOVEL_ID: 'novel_studio_active_id',
};

// Session-only in-memory storage for API keys (NEVER persisted to localStorage, sessionStorage, IndexedDB, or exports)
const sessionApiKeys: Partial<Record<AIProviderId, string>> = {};

export const DEFAULT_PROVIDER_CONFIGS: Record<AIProviderId, ProviderConfig> = {
  gemini: {
    providerId: 'gemini',
    defaultModel: 'gemini-2.5-flash',
    recentModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    connectionStatus: 'untested',
  },
  openai: {
    providerId: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    recentModels: ['gpt-4o-mini', 'gpt-4o'],
    connectionStatus: 'untested',
  },
  anthropic: {
    providerId: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    recentModels: ['claude-sonnet-4-20250514'],
    connectionStatus: 'untested',
  },
  openrouter: {
    providerId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    recentModels: ['google/gemini-2.5-flash'],
    connectionStatus: 'untested',
  },
  groq: {
    providerId: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    recentModels: ['llama-3.3-70b-versatile'],
    connectionStatus: 'untested',
  },
  mistral: {
    providerId: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    recentModels: ['mistral-small-latest'],
    connectionStatus: 'untested',
  },
  deepseek: {
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    recentModels: ['deepseek-chat'],
    connectionStatus: 'untested',
  },
  'openai-compatible': {
    providerId: 'openai-compatible',
    baseUrl: '',
    defaultModel: '',
    recentModels: [],
    connectionStatus: 'untested',
  },
  ollama: {
    providerId: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    recentModels: ['llama3.2'],
    connectionStatus: 'untested',
  },
};

function createDefaultGlobalAIState(): GlobalAIState {
  return {
    defaultProviderId: 'gemini',
    providers: JSON.parse(JSON.stringify(DEFAULT_PROVIDER_CONFIGS)),
    taskRouting: {},
    temperature: 0.7,
  };
}

export function createEmptyStoryGuide(novelId: string): StoryBible {
  return {
    novelId,
    premise: '',
    genre: '',
    subgenre: '',
    themes: [],
    setting: '',
    narrativePerspective: '',
    conflicts: '',
    mysteries: '',
    unresolvedThreads: '',
    glossary: '',
    storyRules: [],
    importantFacts: [],
    writingConstraints: [],
    customSections: [],
  };
}

const DB_NAME = 'ai_novel_studio_db';
const DB_VERSION = 3;

const ALL_STORES = [
  'novels',
  'storyBibles',
  'characters',
  'world',
  'research',
  'timeline',
  'chapters',
  'conversations',
  'canonFacts',
  'plotThreads',
  'styleProfiles',
  'projectFiles',
  'writerRoles',
  'preferences',
  'meta',
] as const;

let dbInstance: IDBDatabase | null = null;
let initPromise: Promise<boolean> | null = null;
let lastStorageError: string | null = null;

interface MemoryCache {
  novels: Novel[];
  storyBibles: Record<string, StoryBible>;
  characters: Record<string, Character[]>;
  world: Record<string, WorldBuildingItem[]>;
  research: Record<string, ResearchItem[]>;
  timeline: Record<string, TimelineEvent[]>;
  chapters: Record<string, Chapter[]>;
  conversations: Record<string, Conversation[]>;
  canonFacts: Record<string, CanonFact[]>;
  plotThreads: Record<string, PlotThread[]>;
  styleProfiles: Record<string, StyleProfile>;
  projectFiles: Record<string, ProjectFile[]>;
  writerRoles: WriterRole[];
  aiState: GlobalAIState;
  activeNovelId: string;
  lastBackupAt: number | null;
}

export function formatStorageError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  const raw = err instanceof Error ? err.message : String(err || '');
  if (
    name === 'QuotaExceededError' ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.code === 22) ||
    /quota|exceeded.*storage|storage.*full/i.test(raw)
  ) {
    return 'Browser storage is full (Quota Exceeded). Export a JSON backup now, then free browser space or delete unused attachments/projects.';
  }
  if (/indexeddb.*not available|securityerror|idb.*blocked/i.test(raw)) {
    return 'Local IndexedDB storage is unavailable or restricted in this browser session. Export backups regularly.';
  }
  if (/blocked by another open tab/i.test(raw)) {
    return 'Storage upgrade is paused by another open tab. Close duplicate tabs of this app and reload.';
  }
  const clean = raw.replace(/\s+at\s+.*$/gm, '').trim();
  return clean || 'Local storage operation failed. Please export a backup copy to stay safe.';
}

function createEmptyCache(): MemoryCache {
  return {
    novels: [],
    storyBibles: {},
    characters: {},
    world: {},
    research: {},
    timeline: {},
    chapters: {},
    conversations: {},
    canonFacts: {},
    plotThreads: {},
    styleProfiles: {},
    projectFiles: {},
    writerRoles: [...DEFAULT_WRITER_ROLES],
    aiState: createDefaultGlobalAIState(),
    activeNovelId: '',
    lastBackupAt: null,
  };
}

let memoryCache: MemoryCache = createEmptyCache();
let isInitialized = false;

const storeWriteQueues = new Map<string, Promise<void>>();

function enqueueStoreWrite<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = storeWriteQueues.get(queueKey) ?? Promise.resolve();
  const result = prev.then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  storeWriteQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (storeWriteQueues.get(queueKey) === tail) {
      storeWriteQueues.delete(queueKey);
    }
  });
  return result;
}

export const resetStorageStateForTests = () => {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore
    }
  }
  dbInstance = null;
  initPromise = null;
  isInitialized = false;
  lastStorageError = null;
  storeWriteQueues.clear();
  memoryCache = createEmptyCache();
  UsageTracker.resetForTests();
  (Object.keys(sessionApiKeys) as AIProviderId[]).forEach((k) => {
    delete sessionApiKeys[k];
  });
};

export const initIndexedDB = (): Promise<IDBDatabase> => {
  return new Promise((resolve, reject) => {
    if (dbInstance) {
      resolve(dbInstance);
      return;
    }
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this environment.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => {
      lastStorageError = request.error?.message || 'Failed to open IndexedDB.';
      reject(request.error || new Error(lastStorageError));
    };
    request.onblocked = () => {
      lastStorageError = 'Database upgrade is blocked by another open tab. Please close other tabs and reload.';
      reject(new Error(lastStorageError));
    };
    request.onsuccess = () => {
      dbInstance = request.result;
      dbInstance.onversionchange = () => {
        dbInstance?.close();
        dbInstance = null;
      };
      resolve(dbInstance);
    };
    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      ALL_STORES.forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      });
    };
  });
};

function getStoreValue<T>(tx: IDBTransaction, storeName: string, key: string): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function safeParseLocalStorage<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface MigrationReport {
  migrated: boolean;
  fromSource: 'indexeddb-existing' | 'localstorage-legacy' | 'fresh';
  novelCount: number;
  error?: string;
}

// Safe migration from legacy localStorage & v1/v2 IndexedDB into v3 IndexedDB
export const migrateLocalStorageToIndexedDB = async (): Promise<MigrationReport> => {
  try {
    const db = await initIndexedDB();

    // Read existing IndexedDB state first so we NEVER overwrite existing IndexedDB records
    const readTx = db.transaction([...ALL_STORES], 'readonly');
    const [
      migratedV3,
      existingNovels,
      existingBibles,
      existingChars,
      existingWorld,
      existingResearch,
      existingTimeline,
      existingChapters,
      existingConversations,
      existingCanon,
      existingThreads,
      existingStyles,
      existingFiles,
      existingRoles,
      existingAiState,
      existingActiveId,
      existingLastBackupAt,
    ] = await Promise.all([
      getStoreValue<boolean>(readTx, 'meta', 'migrated_v3'),
      getStoreValue<Novel[]>(readTx, 'novels', 'all'),
      getStoreValue<Record<string, StoryBible>>(readTx, 'storyBibles', 'all'),
      getStoreValue<Record<string, Character[]>>(readTx, 'characters', 'all'),
      getStoreValue<Record<string, WorldBuildingItem[]>>(readTx, 'world', 'all'),
      getStoreValue<Record<string, ResearchItem[]>>(readTx, 'research', 'all'),
      getStoreValue<Record<string, TimelineEvent[]>>(readTx, 'timeline', 'all'),
      getStoreValue<Record<string, Chapter[]>>(readTx, 'chapters', 'all'),
      getStoreValue<Record<string, Conversation[]>>(readTx, 'conversations', 'all'),
      getStoreValue<Record<string, CanonFact[]>>(readTx, 'canonFacts', 'all'),
      getStoreValue<Record<string, PlotThread[]>>(readTx, 'plotThreads', 'all'),
      getStoreValue<Record<string, StyleProfile>>(readTx, 'styleProfiles', 'all'),
      getStoreValue<Record<string, ProjectFile[]>>(readTx, 'projectFiles', 'all'),
      getStoreValue<WriterRole[]>(readTx, 'writerRoles', 'all'),
      getStoreValue<GlobalAIState>(readTx, 'preferences', 'aiState'),
      getStoreValue<string>(readTx, 'meta', 'activeNovelId'),
      getStoreValue<number>(readTx, 'meta', 'lastBackupAt'),
    ]);

    if (migratedV3) {
      memoryCache = {
        novels: Array.isArray(existingNovels) ? existingNovels : [],
        storyBibles: existingBibles || {},
        characters: existingChars || {},
        world: existingWorld || {},
        research: existingResearch || {},
        timeline: existingTimeline || {},
        chapters: existingChapters || {},
        conversations: existingConversations || {},
        canonFacts: existingCanon || {},
        plotThreads: existingThreads || {},
        styleProfiles: existingStyles || {},
        projectFiles: existingFiles || {},
        writerRoles: Array.isArray(existingRoles) && existingRoles.length > 0 ? existingRoles : [...DEFAULT_WRITER_ROLES],
        aiState: existingAiState
          ? {
              ...createDefaultGlobalAIState(),
              ...existingAiState,
              providers: { ...createDefaultGlobalAIState().providers, ...(existingAiState.providers || {}) },
            }
          : createDefaultGlobalAIState(),
        activeNovelId: existingActiveId || (existingNovels?.[0]?.id ?? ''),
        lastBackupAt: typeof existingLastBackupAt === 'number' ? existingLastBackupAt : null,
      };
      isInitialized = true;
      return {
        migrated: true,
        fromSource: 'indexeddb-existing',
        novelCount: memoryCache.novels.length,
      };
    }

    // Check legacy localStorage only for stores that are missing in IndexedDB
    const lsNovels = safeParseLocalStorage<Novel[] | null>(LEGACY_STORAGE_KEYS.NOVELS, null);
    const hasExistingIdbNovels = Array.isArray(existingNovels) && existingNovels.length > 0;
    const hasLegacyLsNovels = Array.isArray(lsNovels) && lsNovels.length > 0;

    const novelsToStore = hasExistingIdbNovels ? existingNovels : (lsNovels || []);
    const biblesToStore = existingBibles || safeParseLocalStorage<Record<string, StoryBible>>(LEGACY_STORAGE_KEYS.STORY_BIBLES, {});
    const charsToStore = existingChars || safeParseLocalStorage<Record<string, Character[]>>(LEGACY_STORAGE_KEYS.CHARACTERS, {});
    const worldToStore = existingWorld || safeParseLocalStorage<Record<string, WorldBuildingItem[]>>(LEGACY_STORAGE_KEYS.WORLD, {});
    const researchToStore = existingResearch || safeParseLocalStorage<Record<string, ResearchItem[]>>(LEGACY_STORAGE_KEYS.RESEARCH, {});
    const timelineToStore = existingTimeline || safeParseLocalStorage<Record<string, TimelineEvent[]>>(LEGACY_STORAGE_KEYS.TIMELINE, {});
    const chaptersToStore = existingChapters || safeParseLocalStorage<Record<string, Chapter[]>>(LEGACY_STORAGE_KEYS.CHAPTERS, {});
    const activeIdToStore =
      existingActiveId ||
      (typeof localStorage !== 'undefined' ? localStorage.getItem(LEGACY_STORAGE_KEYS.ACTIVE_NOVEL_ID) : null) ||
      novelsToStore[0]?.id ||
      '';

    // Validate integrity before writing
    if (!Array.isArray(novelsToStore)) {
      throw new Error('Integrity check failed: novels record is not an array.');
    }

    const writeTx = db.transaction([...ALL_STORES], 'readwrite');
    writeTx.objectStore('novels').put(novelsToStore, 'all');
    writeTx.objectStore('storyBibles').put(biblesToStore, 'all');
    writeTx.objectStore('characters').put(charsToStore, 'all');
    writeTx.objectStore('world').put(worldToStore, 'all');
    writeTx.objectStore('research').put(researchToStore, 'all');
    writeTx.objectStore('timeline').put(timelineToStore, 'all');
    writeTx.objectStore('chapters').put(chaptersToStore, 'all');
    writeTx.objectStore('conversations').put(existingConversations || {}, 'all');
    writeTx.objectStore('canonFacts').put(existingCanon || {}, 'all');
    writeTx.objectStore('plotThreads').put(existingThreads || {}, 'all');
    writeTx.objectStore('styleProfiles').put(existingStyles || {}, 'all');
    writeTx.objectStore('projectFiles').put(existingFiles || {}, 'all');
    writeTx.objectStore('writerRoles').put(existingRoles || DEFAULT_WRITER_ROLES, 'all');
    writeTx.objectStore('preferences').put(existingAiState || createDefaultGlobalAIState(), 'aiState');
    writeTx.objectStore('meta').put(activeIdToStore, 'activeNovelId');

    //Wait for all puts, then mark migrated_v3 ONLY inside the same atomic transaction
    writeTx.objectStore('meta').put(true, 'migrated_v3');
    writeTx.objectStore('meta').put(Date.now(), 'migrated_v3_at');

    await new Promise<void>((resolve, reject) => {
      writeTx.oncomplete = () => resolve();
      writeTx.onerror = () => reject(writeTx.error || new Error('Migration transaction error'));
      writeTx.onabort = () => reject(writeTx.error || new Error('Migration transaction aborted'));
    });

    // Verify migrated count by reading back from IndexedDB
    const verifyTx = db.transaction('novels', 'readonly');
    const verifiedNovels = await getStoreValue<Novel[]>(verifyTx, 'novels', 'all');
    if (!Array.isArray(verifiedNovels) || verifiedNovels.length !== novelsToStore.length) {
      throw new Error('Post-migration integrity verification count mismatch.');
    }

    memoryCache = {
      novels: novelsToStore,
      storyBibles: biblesToStore,
      characters: charsToStore,
      world: worldToStore,
      research: researchToStore,
      timeline: timelineToStore,
      chapters: chaptersToStore,
      conversations: existingConversations || {},
      canonFacts: existingCanon || {},
      plotThreads: existingThreads || {},
      styleProfiles: existingStyles || {},
      projectFiles: existingFiles || {},
      writerRoles: Array.isArray(existingRoles) && existingRoles.length > 0 ? existingRoles : [...DEFAULT_WRITER_ROLES],
      aiState: existingAiState || createDefaultGlobalAIState(),
      activeNovelId: activeIdToStore,
      lastBackupAt: typeof existingLastBackupAt === 'number' ? existingLastBackupAt : null,
    };

    isInitialized = true;
    const fromSource = hasExistingIdbNovels
      ? 'indexeddb-existing'
      : hasLegacyLsNovels
      ? 'localstorage-legacy'
      : 'fresh';

    return {
      migrated: true,
      fromSource,
      novelCount: novelsToStore.length,
    };
  } catch (err) {
    const message = formatStorageError(err);
    lastStorageError = message;
    isInitialized = true;
    return {
      migrated: false,
      fromSource: 'fresh',
      novelCount: memoryCache.novels.length,
      error: message,
    };
  }
};

async function persistStore(storeName: (typeof ALL_STORES)[number], data: unknown, key: string = 'all'): Promise<void> {
  try {
    const db = await initIndexedDB();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(data, key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Failed writing to ${storeName}`));
      tx.onabort = () => reject(tx.error || new Error(`Aborted writing to ${storeName}`));
    });
    lastStorageError = null;
  } catch (err) {
    const msg = formatStorageError(err);
    lastStorageError = msg;
    throw new Error(msg);
  }
}

export const StorageService = {
  async ensureInitialized(): Promise<MigrationReport> {
    if (isInitialized) {
      return {
        migrated: true,
        fromSource: 'indexeddb-existing',
        novelCount: memoryCache.novels.length,
      };
    }
    if (!initPromise) {
      initPromise = migrateLocalStorageToIndexedDB().then(async (res) => {
        await UsageTracker.load();
        return res.migrated;
      });
    }
    await initPromise;
    await UsageTracker.load();
    return {
      migrated: !lastStorageError,
      fromSource: 'indexeddb-existing',
      novelCount: memoryCache.novels.length,
      error: lastStorageError || undefined,
    };
  },

  getLastStorageError(): string | null {
    return lastStorageError;
  },

  isStorageInitialized(): boolean {
    return isInitialized;
  },

  getLastBackupDate(): number | null {
    return memoryCache.lastBackupAt;
  },

  async recordBackupExport(): Promise<void> {
    const now = Date.now();
    memoryCache.lastBackupAt = now;
    try {
      await persistStore('meta', now, 'lastBackupAt');
    } catch {
      // Keep non-fatal if read-only/unavailable
    }
  },

  async getStoragePersistenceStatus(): Promise<'granted' | 'best-effort' | 'unsupported'> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.persisted !== 'function'
    ) {
      return 'unsupported';
    }
    try {
      const persisted = await navigator.storage.persisted();
      return persisted ? 'granted' : 'best-effort';
    } catch {
      return 'unsupported';
    }
  },

  async requestPersistentStorage(): Promise<'granted' | 'denied' | 'unsupported'> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.persist !== 'function'
    ) {
      return 'unsupported';
    }
    try {
      const granted = await navigator.storage.persist();
      return granted ? 'granted' : 'denied';
    } catch {
      return 'unsupported';
    }
  },

  // --- Projects (Novels) ---
  getNovels(): Novel[] {
    return memoryCache.novels;
  },

  async saveNovels(novels: Novel[]): Promise<void> {
    return enqueueStoreWrite('novels', async () => {
      await persistStore('novels', novels, 'all');
      memoryCache.novels = novels;
    });
  },

  getActiveNovelId(): string {
    return memoryCache.activeNovelId;
  },

  async setActiveNovelId(id: string): Promise<void> {
    return enqueueStoreWrite('meta:activeNovelId', async () => {
      await persistStore('meta', id, 'activeNovelId');
      memoryCache.activeNovelId = id;
    });
  },

  async createProjectBundle(bundle: {
    novel: Novel;
    bible: StoryBible;
    characters: Character[];
    world: WorldBuildingItem[];
    research: ResearchItem[];
    timeline: TimelineEvent[];
    chapters: Chapter[];
    canonFacts?: CanonFact[];
    plotThreads?: PlotThread[];
    styleProfile?: StyleProfile;
    projectFiles?: ProjectFile[];
    conversations?: Conversation[];
  }): Promise<void> {
    const {
      novel,
      bible,
      characters,
      world,
      research,
      timeline,
      chapters,
      canonFacts = [],
      plotThreads = [],
      styleProfile,
      projectFiles = [],
      conversations = [],
    } = bundle;

    const nextCache: MemoryCache = {
      ...memoryCache,
      novels: [novel, ...memoryCache.novels],
      storyBibles: { ...memoryCache.storyBibles, [novel.id]: bible },
      characters: { ...memoryCache.characters, [novel.id]: characters },
      world: { ...memoryCache.world, [novel.id]: world },
      research: { ...memoryCache.research, [novel.id]: research },
      timeline: { ...memoryCache.timeline, [novel.id]: timeline },
      chapters: { ...memoryCache.chapters, [novel.id]: chapters },
      conversations: { ...memoryCache.conversations, [novel.id]: conversations },
      canonFacts: { ...memoryCache.canonFacts, [novel.id]: canonFacts },
      plotThreads: { ...memoryCache.plotThreads, [novel.id]: plotThreads },
      styleProfiles: styleProfile
        ? { ...memoryCache.styleProfiles, [novel.id]: styleProfile }
        : memoryCache.styleProfiles,
      projectFiles: { ...memoryCache.projectFiles, [novel.id]: projectFiles },
      activeNovelId: novel.id,
    };

    try {
      const db = await initIndexedDB();
      const stores = [
        'novels',
        'storyBibles',
        'characters',
        'world',
        'research',
        'timeline',
        'chapters',
        'conversations',
        'canonFacts',
        'plotThreads',
        ...(styleProfile ? ['styleProfiles'] : []),
        'projectFiles',
        'meta',
      ] as (typeof ALL_STORES)[number][];

      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('novels').put(nextCache.novels, 'all');
      tx.objectStore('storyBibles').put(nextCache.storyBibles, 'all');
      tx.objectStore('characters').put(nextCache.characters, 'all');
      tx.objectStore('world').put(nextCache.world, 'all');
      tx.objectStore('research').put(nextCache.research, 'all');
      tx.objectStore('timeline').put(nextCache.timeline, 'all');
      tx.objectStore('chapters').put(nextCache.chapters, 'all');
      tx.objectStore('conversations').put(nextCache.conversations, 'all');
      tx.objectStore('canonFacts').put(nextCache.canonFacts, 'all');
      tx.objectStore('plotThreads').put(nextCache.plotThreads, 'all');
      if (styleProfile) {
        tx.objectStore('styleProfiles').put(nextCache.styleProfiles, 'all');
      }
      tx.objectStore('projectFiles').put(nextCache.projectFiles, 'all');
      tx.objectStore('meta').put(novel.id, 'activeNovelId');

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Project creation transaction error'));
        tx.onabort = () => reject(tx.error || new Error('Project creation transaction aborted'));
      });

      memoryCache = nextCache;
      lastStorageError = null;
    } catch (err) {
      const msg = formatStorageError(err);
      lastStorageError = msg;
      throw new Error(msg);
    }
  },

  async upsertProjectBundle(bundle: {
    novel: Novel;
    bible: StoryBible;
    characters?: Character[];
    world?: WorldBuildingItem[];
    research?: ResearchItem[];
    timeline?: TimelineEvent[];
    chapters?: Chapter[];
    canonFacts?: CanonFact[];
    plotThreads?: PlotThread[];
    styleProfile?: StyleProfile;
    projectFiles?: ProjectFile[];
    conversations?: Conversation[];
  }): Promise<void> {
    await this.ensureInitialized();
    const id = bundle.novel.id;
    const exists = memoryCache.novels.some((n) => n.id === id);
    if (!exists) {
      await this.createProjectBundle({
        novel: bundle.novel,
        bible: bundle.bible,
        characters: bundle.characters || [],
        world: bundle.world || [],
        research: bundle.research || [],
        timeline: bundle.timeline || [],
        chapters: bundle.chapters || [],
        canonFacts: bundle.canonFacts || [],
        plotThreads: bundle.plotThreads || [],
        styleProfile: bundle.styleProfile,
        projectFiles: bundle.projectFiles || [],
        conversations: bundle.conversations || [],
      });
      return;
    }

    const nextCache: MemoryCache = {
      ...memoryCache,
      novels: memoryCache.novels.map((n) => (n.id === id ? bundle.novel : n)),
      storyBibles: { ...memoryCache.storyBibles, [id]: { ...bundle.bible, novelId: id } },
      characters: {
        ...memoryCache.characters,
        [id]: bundle.characters ?? memoryCache.characters[id] ?? [],
      },
      world: {
        ...memoryCache.world,
        [id]: bundle.world ?? memoryCache.world[id] ?? [],
      },
      research: {
        ...memoryCache.research,
        [id]: bundle.research ?? memoryCache.research[id] ?? [],
      },
      timeline: {
        ...memoryCache.timeline,
        [id]: bundle.timeline ?? memoryCache.timeline[id] ?? [],
      },
      chapters: {
        ...memoryCache.chapters,
        [id]: bundle.chapters ?? memoryCache.chapters[id] ?? [],
      },
      conversations: {
        ...memoryCache.conversations,
        [id]: bundle.conversations ?? memoryCache.conversations[id] ?? [],
      },
      canonFacts: {
        ...memoryCache.canonFacts,
        [id]: bundle.canonFacts ?? memoryCache.canonFacts[id] ?? [],
      },
      plotThreads: {
        ...memoryCache.plotThreads,
        [id]: bundle.plotThreads ?? memoryCache.plotThreads[id] ?? [],
      },
      styleProfiles: bundle.styleProfile
        ? { ...memoryCache.styleProfiles, [id]: { ...bundle.styleProfile, projectId: id } }
        : memoryCache.styleProfiles,
      projectFiles: {
        ...memoryCache.projectFiles,
        [id]: bundle.projectFiles ?? memoryCache.projectFiles[id] ?? [],
      },
    };

    try {
      const db = await initIndexedDB();
      const stores = [
        'novels',
        'storyBibles',
        'characters',
        'world',
        'research',
        'timeline',
        'chapters',
        'conversations',
        'canonFacts',
        'plotThreads',
        ...(bundle.styleProfile ? ['styleProfiles'] : []),
        'projectFiles',
      ] as (typeof ALL_STORES)[number][];

      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('novels').put(nextCache.novels, 'all');
      tx.objectStore('storyBibles').put(nextCache.storyBibles, 'all');
      tx.objectStore('characters').put(nextCache.characters, 'all');
      tx.objectStore('world').put(nextCache.world, 'all');
      tx.objectStore('research').put(nextCache.research, 'all');
      tx.objectStore('timeline').put(nextCache.timeline, 'all');
      tx.objectStore('chapters').put(nextCache.chapters, 'all');
      tx.objectStore('conversations').put(nextCache.conversations, 'all');
      tx.objectStore('canonFacts').put(nextCache.canonFacts, 'all');
      tx.objectStore('plotThreads').put(nextCache.plotThreads, 'all');
      if (bundle.styleProfile) {
        tx.objectStore('styleProfiles').put(nextCache.styleProfiles, 'all');
      }
      tx.objectStore('projectFiles').put(nextCache.projectFiles, 'all');

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Project sync transaction error'));
        tx.onabort = () => reject(tx.error || new Error('Project sync transaction aborted'));
      });

      memoryCache = nextCache;
      lastStorageError = null;
    } catch (err) {
      const msg = formatStorageError(err);
      lastStorageError = msg;
      throw new Error(msg);
    }
  },

  async duplicateProject(sourceId: string): Promise<Novel | null> {
    const src = memoryCache.novels.find((n) => n.id === sourceId);
    if (!src) return null;

    const now = Date.now();
    const existingIds = new Set(memoryCache.novels.map((n) => n.id));
    const newId = generateCollisionSafeProjectId(existingIds);
    const clonedNovel: Novel = {
      ...JSON.parse(JSON.stringify(src)),
      id: newId,
      title: `${src.title} (Copy)`,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };

    const bible = this.getStoryBible(sourceId);
    const clonedBible: StoryBible = { ...JSON.parse(JSON.stringify(bible)), novelId: newId };
    const clonedChars: Character[] = this.getCharacters(sourceId).map((c, idx) => ({
      ...JSON.parse(JSON.stringify(c)),
      id: `char-${now}-${idx}`,
      novelId: newId,
    }));
    const clonedWorld: WorldBuildingItem[] = this.getWorld(sourceId).map((w, idx) => ({
      ...JSON.parse(JSON.stringify(w)),
      id: `world-${now}-${idx}`,
      novelId: newId,
    }));
    const clonedResearch: ResearchItem[] = this.getResearch(sourceId).map((r, idx) => ({
      ...JSON.parse(JSON.stringify(r)),
      id: `res-${now}-${idx}`,
      novelId: newId,
    }));
    const clonedTimeline: TimelineEvent[] = this.getTimeline(sourceId).map((t, idx) => ({
      ...JSON.parse(JSON.stringify(t)),
      id: `time-${now}-${idx}`,
      novelId: newId,
    }));
    const clonedChapters: Chapter[] = this.getChapters(sourceId).map((ch, idx) => ({
      ...JSON.parse(JSON.stringify(ch)),
      id: `chap-${now}-${idx}`,
      novelId: newId,
    }));
    const clonedCanonFacts: CanonFact[] = this.getCanonFacts(sourceId).map((f, idx) => ({
      ...JSON.parse(JSON.stringify(f)),
      id: `fact-${now}-${idx}`,
      projectId: newId,
    }));
    const clonedPlotThreads: PlotThread[] = this.getPlotThreads(sourceId).map((pt, idx) => ({
      ...JSON.parse(JSON.stringify(pt)),
      id: `thread-${now}-${idx}`,
      projectId: newId,
    }));
    const clonedStyle: StyleProfile = {
      ...JSON.parse(JSON.stringify(this.getStyleProfile(sourceId))),
      projectId: newId,
    };
    const clonedFiles: ProjectFile[] = this.getProjectFiles(sourceId).map((pf, idx) => ({
      ...JSON.parse(JSON.stringify(pf)),
      id: `file-${now}-${idx}`,
      projectId: newId,
    }));

    await this.createProjectBundle({
      novel: clonedNovel,
      bible: clonedBible,
      characters: clonedChars,
      world: clonedWorld,
      research: clonedResearch,
      timeline: clonedTimeline,
      chapters: clonedChapters,
      canonFacts: clonedCanonFacts,
      plotThreads: clonedPlotThreads,
      styleProfile: clonedStyle,
      projectFiles: clonedFiles,
    });

    return clonedNovel;
  },

  async deleteProject(projectId: string): Promise<void> {
    const omitProject = <T>(record: Record<string, T>): Record<string, T> => {
      const next = { ...record };
      delete next[projectId];
      return next;
    };

    const nextNovels = memoryCache.novels.filter((n) => n.id !== projectId);
    const nextCache: MemoryCache = {
      ...memoryCache,
      novels: nextNovels,
      storyBibles: omitProject(memoryCache.storyBibles),
      characters: omitProject(memoryCache.characters),
      world: omitProject(memoryCache.world),
      research: omitProject(memoryCache.research),
      timeline: omitProject(memoryCache.timeline),
      chapters: omitProject(memoryCache.chapters),
      conversations: omitProject(memoryCache.conversations),
      canonFacts: omitProject(memoryCache.canonFacts),
      plotThreads: omitProject(memoryCache.plotThreads),
      styleProfiles: omitProject(memoryCache.styleProfiles),
      projectFiles: omitProject(memoryCache.projectFiles),
      activeNovelId:
        memoryCache.activeNovelId === projectId
          ? nextNovels[0]?.id || ''
          : memoryCache.activeNovelId,
    };

    try {
      const db = await initIndexedDB();
      const tx = db.transaction(
        [
          'novels',
          'storyBibles',
          'characters',
          'world',
          'research',
          'timeline',
          'chapters',
          'conversations',
          'canonFacts',
          'plotThreads',
          'styleProfiles',
          'projectFiles',
          'meta',
        ],
        'readwrite'
      );
      tx.objectStore('novels').put(nextCache.novels, 'all');
      tx.objectStore('storyBibles').put(nextCache.storyBibles, 'all');
      tx.objectStore('characters').put(nextCache.characters, 'all');
      tx.objectStore('world').put(nextCache.world, 'all');
      tx.objectStore('research').put(nextCache.research, 'all');
      tx.objectStore('timeline').put(nextCache.timeline, 'all');
      tx.objectStore('chapters').put(nextCache.chapters, 'all');
      tx.objectStore('conversations').put(nextCache.conversations, 'all');
      tx.objectStore('canonFacts').put(nextCache.canonFacts, 'all');
      tx.objectStore('plotThreads').put(nextCache.plotThreads, 'all');
      tx.objectStore('styleProfiles').put(nextCache.styleProfiles, 'all');
      tx.objectStore('projectFiles').put(nextCache.projectFiles, 'all');
      tx.objectStore('meta').put(nextCache.activeNovelId, 'activeNovelId');

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Project deletion transaction error'));
        tx.onabort = () => reject(tx.error || new Error('Project deletion transaction aborted'));
      });

      memoryCache = nextCache;
      lastStorageError = null;
    } catch (err) {
      const msg = formatStorageError(err);
      lastStorageError = msg;
      throw new Error(msg);
    }
  },

  // --- Story Guide (formerly Story Bible) ---
  getStoryBible(novelId: string): StoryBible {
    if (!memoryCache.storyBibles[novelId]) {
      return createEmptyStoryGuide(novelId);
    }
    return memoryCache.storyBibles[novelId];
  },

  async saveStoryBible(bible: StoryBible): Promise<void> {
    return enqueueStoreWrite('storyBibles', async () => {
      const nextBibles = { ...memoryCache.storyBibles, [bible.novelId]: bible };
      await persistStore('storyBibles', nextBibles, 'all');
      memoryCache.storyBibles = nextBibles;
    });
  },

  // --- Characters ---
  getCharacters(novelId: string): Character[] {
    return memoryCache.characters[novelId] || [];
  },

  async saveCharacters(novelId: string, chars: Character[]): Promise<void> {
    return enqueueStoreWrite('characters', async () => {
      const nextCharacters = { ...memoryCache.characters, [novelId]: chars };
      await persistStore('characters', nextCharacters, 'all');
      memoryCache.characters = nextCharacters;
    });
  },

  // --- World Building ---
  getWorld(novelId: string): WorldBuildingItem[] {
    return memoryCache.world[novelId] || [];
  },

  async saveWorld(novelId: string, items: WorldBuildingItem[]): Promise<void> {
    return enqueueStoreWrite('world', async () => {
      const nextWorld = { ...memoryCache.world, [novelId]: items };
      await persistStore('world', nextWorld, 'all');
      memoryCache.world = nextWorld;
    });
  },

  // --- Research ---
  getResearch(novelId: string): ResearchItem[] {
    return memoryCache.research[novelId] || [];
  },

  async saveResearch(novelId: string, items: ResearchItem[]): Promise<void> {
    return enqueueStoreWrite('research', async () => {
      const nextResearch = { ...memoryCache.research, [novelId]: items };
      await persistStore('research', nextResearch, 'all');
      memoryCache.research = nextResearch;
    });
  },

  // --- Timeline ---
  getTimeline(novelId: string): TimelineEvent[] {
    return memoryCache.timeline[novelId] || [];
  },

  async saveTimeline(novelId: string, events: TimelineEvent[]): Promise<void> {
    return enqueueStoreWrite('timeline', async () => {
      const nextTimeline = { ...memoryCache.timeline, [novelId]: events };
      await persistStore('timeline', nextTimeline, 'all');
      memoryCache.timeline = nextTimeline;
    });
  },

  // --- Chapters ---
  getChapters(novelId: string): Chapter[] {
    return memoryCache.chapters[novelId] || [];
  },

  async saveChapters(novelId: string, chapters: Chapter[]): Promise<void> {
    return enqueueStoreWrite('chapters', async () => {
      const nextChapters = { ...memoryCache.chapters, [novelId]: chapters };
      await persistStore('chapters', nextChapters, 'all');
      memoryCache.chapters = nextChapters;
    });
  },

  // --- Project-Isolated AI Conversations ---
  getConversations(projectId: string): Conversation[] {
    return memoryCache.conversations[projectId] || [];
  },

  async saveConversations(projectId: string, conversations: Conversation[]): Promise<void> {
    return enqueueStoreWrite('conversations', async () => {
      const nextConversations = { ...memoryCache.conversations, [projectId]: conversations };
      await persistStore('conversations', nextConversations, 'all');
      memoryCache.conversations = nextConversations;
    });
  },

  // --- Story Intelligence: Canon Facts ---
  getCanonFacts(projectId: string): CanonFact[] {
    return memoryCache.canonFacts[projectId] || [];
  },

  async saveCanonFacts(projectId: string, facts: CanonFact[]): Promise<void> {
    return enqueueStoreWrite('canonFacts', async () => {
      const nextCanonFacts = { ...memoryCache.canonFacts, [projectId]: facts };
      await persistStore('canonFacts', nextCanonFacts, 'all');
      memoryCache.canonFacts = nextCanonFacts;
    });
  },

  // --- Story Intelligence: Plot Threads ---
  getPlotThreads(projectId: string): PlotThread[] {
    return memoryCache.plotThreads[projectId] || [];
  },

  async savePlotThreads(projectId: string, threads: PlotThread[]): Promise<void> {
    return enqueueStoreWrite('plotThreads', async () => {
      const nextPlotThreads = { ...memoryCache.plotThreads, [projectId]: threads };
      await persistStore('plotThreads', nextPlotThreads, 'all');
      memoryCache.plotThreads = nextPlotThreads;
    });
  },

  // --- Story Intelligence: Style Profile ---
  getStyleProfile(projectId: string): StyleProfile {
    return (
      memoryCache.styleProfiles[projectId] || {
        projectId,
        sampleExcerpt: '',
        sentenceLength: '',
        vocabulary: '',
        narrativeVoice: '',
        dialogueStyle: '',
        tone: '',
        descriptionDensity: '',
        pacing: '',
        customNotes: '',
      }
    );
  },

  async saveStyleProfile(profile: StyleProfile): Promise<void> {
    return enqueueStoreWrite('styleProfiles', async () => {
      const nextStyleProfiles = { ...memoryCache.styleProfiles, [profile.projectId]: profile };
      await persistStore('styleProfiles', nextStyleProfiles, 'all');
      memoryCache.styleProfiles = nextStyleProfiles;
    });
  },

  // --- Project Files ---
  getProjectFiles(projectId: string): ProjectFile[] {
    return memoryCache.projectFiles[projectId] || [];
  },

  async saveProjectFiles(projectId: string, files: ProjectFile[]): Promise<void> {
    return enqueueStoreWrite('projectFiles', async () => {
      const nextFiles = { ...memoryCache.projectFiles, [projectId]: files };
      await persistStore('projectFiles', nextFiles, 'all');
      memoryCache.projectFiles = nextFiles;
    });
  },

  // --- Writers' Room Roles ---
  getWriterRoles(): WriterRole[] {
    return memoryCache.writerRoles;
  },

  async saveWriterRoles(roles: WriterRole[]): Promise<void> {
    return enqueueStoreWrite('writerRoles', async () => {
      await persistStore('writerRoles', roles, 'all');
      memoryCache.writerRoles = roles;
    });
  },

  // --- Session-Only API Keys & Non-Secret Provider Preferences ---
  setProviderApiKey(providerId: AIProviderId, apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      delete sessionApiKeys[providerId];
    } else {
      sessionApiKeys[providerId] = trimmed;
    }
  },

  getProviderApiKey(providerId: AIProviderId): string {
    return sessionApiKeys[providerId] || '';
  },

  clearProviderApiKey(providerId: AIProviderId): void {
    delete sessionApiKeys[providerId];
  },

  clearAllApiKeys(): void {
    (Object.keys(sessionApiKeys) as AIProviderId[]).forEach((k) => {
      delete sessionApiKeys[k];
    });
  },

  getConnectedProviders(): AIProviderId[] {
    return (Object.keys(sessionApiKeys) as AIProviderId[]).filter((k) => Boolean(sessionApiKeys[k]));
  },

  getGlobalAIState(): GlobalAIState {
    return memoryCache.aiState;
  },

  async saveGlobalAIState(state: GlobalAIState): Promise<void> {
    return enqueueStoreWrite('preferences:aiState', async () => {
      // Strip any accidental apiKey properties before saving preferences to IndexedDB
      const sanitized: GlobalAIState = JSON.parse(
        JSON.stringify(state, (key, value) => (key.toLowerCase().includes('apikey') ? undefined : value))
      );
      await persistStore('preferences', sanitized, 'aiState');
      memoryCache.aiState = sanitized;
    });
  },

  // Legacy AISettings compatibility (strictly session-memory for apiKey)
  getAISettings(): AISettings {
    return {
      provider: 'gemini',
      apiKey: sessionApiKeys.gemini || '',
      modelName: memoryCache.aiState.providers.gemini?.defaultModel || 'gemini-2.5-flash',
      temperature: memoryCache.aiState.temperature ?? 0.7,
    };
  },

  saveAISettings(settings: AISettings): void {
    this.setProviderApiKey('gemini', settings.apiKey || '');
    const updatedState = {
      ...memoryCache.aiState,
      temperature: settings.temperature ?? 0.7,
      providers: {
        ...memoryCache.aiState.providers,
        gemini: {
          ...memoryCache.aiState.providers.gemini,
          defaultModel: settings.modelName || 'gemini-2.5-flash',
        },
      },
    };
    this.saveGlobalAIState(updatedState).catch(() => {});
  },

  // --- Backup & Restore (reads directly from IndexedDB/cache, NEVER includes API keys) ---
  async exportAllDataAsync(): Promise<string> {
    await this.ensureInitialized();
    const payload = {
      schemaVersion: 3,
      novels: memoryCache.novels,
      storyBibles: memoryCache.storyBibles,
      characters: memoryCache.characters,
      world: memoryCache.world,
      research: memoryCache.research,
      timeline: memoryCache.timeline,
      chapters: memoryCache.chapters,
      conversations: memoryCache.conversations,
      canonFacts: memoryCache.canonFacts,
      plotThreads: memoryCache.plotThreads,
      styleProfiles: memoryCache.styleProfiles,
      projectFiles: memoryCache.projectFiles,
      writerRoles: memoryCache.writerRoles,
      exportedAt: new Date().toISOString(),
    };
    await this.recordBackupExport();
    // Defense-in-depth: strip any key-like fields
    return JSON.stringify(
      payload,
      (key, value) => (key.toLowerCase() === 'apikey' || key.toLowerCase() === 'api_key' ? undefined : value),
      2
    );
  },

  exportAllData(): string {
    const payload = {
      schemaVersion: 3,
      novels: memoryCache.novels,
      storyBibles: memoryCache.storyBibles,
      characters: memoryCache.characters,
      world: memoryCache.world,
      research: memoryCache.research,
      timeline: memoryCache.timeline,
      chapters: memoryCache.chapters,
      conversations: memoryCache.conversations,
      canonFacts: memoryCache.canonFacts,
      plotThreads: memoryCache.plotThreads,
      styleProfiles: memoryCache.styleProfiles,
      projectFiles: memoryCache.projectFiles,
      writerRoles: memoryCache.writerRoles,
      exportedAt: new Date().toISOString(),
    };
    return JSON.stringify(
      payload,
      (key, value) => (key.toLowerCase() === 'apikey' || key.toLowerCase() === 'api_key' ? undefined : value),
      2
    );
  },

  async importAllData(jsonString: string): Promise<boolean> {
    try {
      let data: unknown;
      try {
        data = JSON.parse(jsonString);
      } catch {
        lastStorageError = 'Invalid backup: malformed JSON syntax.';
        return false;
      }

      const validationError = validateFullBackupPayload(data);
      if (validationError) {
        lastStorageError = validationError;
        return false;
      }

      const parsed = data as Record<string, unknown>;
      const novels = parsed.novels as Novel[];

      const nextCache: MemoryCache = {
        ...memoryCache,
        novels,
        storyBibles: isPlainObject(parsed.storyBibles) ? (parsed.storyBibles as Record<string, StoryBible>) : {},
        characters: isPlainObject(parsed.characters) ? (parsed.characters as Record<string, Character[]>) : {},
        world: isPlainObject(parsed.world) ? (parsed.world as Record<string, WorldBuildingItem[]>) : {},
        research: isPlainObject(parsed.research) ? (parsed.research as Record<string, ResearchItem[]>) : {},
        timeline: isPlainObject(parsed.timeline) ? (parsed.timeline as Record<string, TimelineEvent[]>) : {},
        chapters: isPlainObject(parsed.chapters) ? (parsed.chapters as Record<string, Chapter[]>) : {},
        conversations: isPlainObject(parsed.conversations) ? (parsed.conversations as Record<string, Conversation[]>) : {},
        canonFacts: isPlainObject(parsed.canonFacts) ? (parsed.canonFacts as Record<string, CanonFact[]>) : {},
        plotThreads: isPlainObject(parsed.plotThreads) ? (parsed.plotThreads as Record<string, PlotThread[]>) : {},
        styleProfiles: isPlainObject(parsed.styleProfiles) ? (parsed.styleProfiles as Record<string, StyleProfile>) : {},
        projectFiles: isPlainObject(parsed.projectFiles) ? (parsed.projectFiles as Record<string, ProjectFile[]>) : {},
        writerRoles: Array.isArray(parsed.writerRoles) ? (parsed.writerRoles as WriterRole[]) : memoryCache.writerRoles,
        activeNovelId: novels[0]?.id || '',
      };

      const db = await initIndexedDB();
      const tx = db.transaction(
        [
          'novels',
          'storyBibles',
          'characters',
          'world',
          'research',
          'timeline',
          'chapters',
          'conversations',
          'canonFacts',
          'plotThreads',
          'styleProfiles',
          'projectFiles',
          'writerRoles',
          'meta',
        ],
        'readwrite'
      );

      tx.objectStore('novels').put(nextCache.novels, 'all');
      tx.objectStore('storyBibles').put(nextCache.storyBibles, 'all');
      tx.objectStore('characters').put(nextCache.characters, 'all');
      tx.objectStore('world').put(nextCache.world, 'all');
      tx.objectStore('research').put(nextCache.research, 'all');
      tx.objectStore('timeline').put(nextCache.timeline, 'all');
      tx.objectStore('chapters').put(nextCache.chapters, 'all');
      tx.objectStore('conversations').put(nextCache.conversations, 'all');
      tx.objectStore('canonFacts').put(nextCache.canonFacts, 'all');
      tx.objectStore('plotThreads').put(nextCache.plotThreads, 'all');
      tx.objectStore('styleProfiles').put(nextCache.styleProfiles, 'all');
      tx.objectStore('projectFiles').put(nextCache.projectFiles, 'all');
      tx.objectStore('writerRoles').put(nextCache.writerRoles, 'all');
      tx.objectStore('meta').put(nextCache.activeNovelId, 'activeNovelId');

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Import transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('Import transaction aborted'));
      });

      memoryCache = nextCache;
      lastStorageError = null;
      return true;
    } catch (err) {
      lastStorageError = formatStorageError(err);
      return false;
    }
  },

  async importSingleProject(
    jsonString: string
  ): Promise<{ ok: boolean; projectId?: string; title?: string; error?: string }> {
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(jsonString);
      } catch {
        const msg = 'Invalid project archive: malformed JSON syntax.';
        lastStorageError = msg;
        return { ok: false, error: msg };
      }

      const validationError = validateSingleProjectPayload(raw);
      if (validationError) {
        lastStorageError = validationError;
        return { ok: false, error: validationError };
      }

      const data = raw as Record<string, unknown>;
      await this.ensureInitialized();

      const srcProject = data.project as Novel;
      const existingIds = new Set(memoryCache.novels.map((n) => n.id));
      const existing = existingIds.has(srcProject.id);
      const targetId = existing ? generateCollisionSafeProjectId(existingIds) : srcProject.id;

      const clonedProject: Novel = {
        ...JSON.parse(JSON.stringify(srcProject)),
        id: targetId,
        title: existing ? `${srcProject.title} (Imported)` : srcProject.title,
        updatedAt: Date.now(),
      };

      const remapList = <T extends { novelId?: string; projectId?: string }>(
        arr: unknown,
        field: 'novelId' | 'projectId'
      ): T[] =>
        Array.isArray(arr)
          ? arr.map((item) => ({ ...(JSON.parse(JSON.stringify(item)) as T), [field]: targetId }))
          : [];

      const nextStyleProfiles: Record<string, StyleProfile> = { ...memoryCache.styleProfiles };
      if (isPlainObject(data.styleProfile)) {
        nextStyleProfiles[targetId] = {
          ...(JSON.parse(JSON.stringify(data.styleProfile)) as StyleProfile),
          projectId: targetId,
        };
      }

      const nextStoryBible: StoryBible = isPlainObject(data.storyBible)
        ? { ...(JSON.parse(JSON.stringify(data.storyBible)) as StoryBible), novelId: targetId }
        : createEmptyStoryGuide(targetId);

      // Construct an isolated nextCache so memoryCache stays untouched if IndexedDB write fails/aborts
      const nextCache: MemoryCache = {
        ...memoryCache,
        novels: [clonedProject, ...memoryCache.novels],
        storyBibles: { ...memoryCache.storyBibles, [targetId]: nextStoryBible },
        characters: { ...memoryCache.characters, [targetId]: remapList<Character>(data.characters, 'novelId') },
        chapters: { ...memoryCache.chapters, [targetId]: remapList<Chapter>(data.chapters, 'novelId') },
        world: { ...memoryCache.world, [targetId]: remapList<WorldBuildingItem>(data.world, 'novelId') },
        timeline: { ...memoryCache.timeline, [targetId]: remapList<TimelineEvent>(data.timeline, 'novelId') },
        research: { ...memoryCache.research, [targetId]: remapList<ResearchItem>(data.research, 'novelId') },
        canonFacts: { ...memoryCache.canonFacts, [targetId]: remapList<CanonFact>(data.canonFacts, 'projectId') },
        plotThreads: { ...memoryCache.plotThreads, [targetId]: remapList<PlotThread>(data.plotThreads, 'projectId') },
        conversations: {
          ...memoryCache.conversations,
          [targetId]: remapList<Conversation>(data.conversations, 'projectId'),
        },
        styleProfiles: nextStyleProfiles,
        projectFiles: {
          ...memoryCache.projectFiles,
          [targetId]: remapList<ProjectFile>(data.projectFiles, 'projectId'),
        },
        activeNovelId: targetId,
      };

      const db = await initIndexedDB();
      const tx = db.transaction(
        [
          'novels',
          'storyBibles',
          'characters',
          'world',
          'research',
          'timeline',
          'chapters',
          'conversations',
          'canonFacts',
          'plotThreads',
          'styleProfiles',
          'projectFiles',
          'meta',
        ],
        'readwrite'
      );
      tx.objectStore('novels').put(nextCache.novels, 'all');
      tx.objectStore('storyBibles').put(nextCache.storyBibles, 'all');
      tx.objectStore('characters').put(nextCache.characters, 'all');
      tx.objectStore('world').put(nextCache.world, 'all');
      tx.objectStore('research').put(nextCache.research, 'all');
      tx.objectStore('timeline').put(nextCache.timeline, 'all');
      tx.objectStore('chapters').put(nextCache.chapters, 'all');
      tx.objectStore('conversations').put(nextCache.conversations, 'all');
      tx.objectStore('canonFacts').put(nextCache.canonFacts, 'all');
      tx.objectStore('plotThreads').put(nextCache.plotThreads, 'all');
      tx.objectStore('styleProfiles').put(nextCache.styleProfiles, 'all');
      tx.objectStore('projectFiles').put(nextCache.projectFiles, 'all');
      tx.objectStore('meta').put(targetId, 'activeNovelId');

      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Single project import transaction error'));
        tx.onabort = () => reject(tx.error || new Error('Single project import aborted'));
      });

      // Commit to memoryCache ONLY after IndexedDB transaction succeeds
      memoryCache = nextCache;
      lastStorageError = null;
      return { ok: true, projectId: targetId, title: clonedProject.title };
    } catch (err) {
      const msg = formatStorageError(err);
      lastStorageError = msg;
      return { ok: false, error: msg };
    }
  },
};

const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2, 3]);
let fallbackIdCounter = 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function generateCollisionSafeProjectId(existingIds: Set<string>): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    const uuidPart =
      typeof globalThis !== 'undefined' &&
      globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().slice(0, 12)
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    fallbackIdCounter += 1;
    const candidate = `novel-${uuidPart}-${fallbackIdCounter.toString(36)}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `novel-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function validateSchemaVersion(data: Record<string, unknown>): string | null {
  if (data.schemaVersion === undefined) return null;
  if (
    typeof data.schemaVersion !== 'number' ||
    !Number.isInteger(data.schemaVersion) ||
    !SUPPORTED_SCHEMA_VERSIONS.has(data.schemaVersion)
  ) {
    return `Invalid backup: unsupported schema version "${String(data.schemaVersion)}".`;
  }
  return null;
}

function validateNovelRecord(raw: unknown, label = 'project'): string | null {
  if (!isPlainObject(raw)) {
    return `Invalid backup: ${label} must be an object.`;
  }
  if (!isNonEmptyString(raw.id)) {
    return `Invalid backup: ${label} is missing a valid string ID.`;
  }
  if (!isNonEmptyString(raw.title)) {
    return `Invalid backup: ${label} "${raw.id}" is missing a valid title.`;
  }
  if (raw.createdAt !== undefined && (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt))) {
    return `Invalid backup: ${label} "${raw.id}" has an invalid createdAt timestamp.`;
  }
  if (raw.updatedAt !== undefined && (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt))) {
    return `Invalid backup: ${label} "${raw.id}" has an invalid updatedAt timestamp.`;
  }
  if (raw.writingPreferences !== undefined && !isPlainObject(raw.writingPreferences)) {
    return `Invalid backup: ${label} "${raw.id}" has invalid writingPreferences.`;
  }
  if (raw.aiPreferences !== undefined && !isPlainObject(raw.aiPreferences)) {
    return `Invalid backup: ${label} "${raw.id}" has invalid aiPreferences.`;
  }
  return null;
}

function validateRecordArray(
  raw: unknown,
  label: string,
  expectedOwnerId?: string,
  ownerField?: 'novelId' | 'projectId'
): string | null {
  if (!Array.isArray(raw)) {
    return `Invalid backup: "${label}" must be an array.`;
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      return `Invalid backup: "${label}[${i}]" must be an object.`;
    }
    if (!isNonEmptyString(item.id)) {
      return `Invalid backup: "${label}[${i}]" is missing a valid string ID.`;
    }
    if (seenIds.has(item.id)) {
      return `Invalid backup: duplicate ID "${item.id}" in "${label}".`;
    }
    seenIds.add(item.id);
    if (expectedOwnerId && ownerField && item[ownerField] !== undefined && item[ownerField] !== expectedOwnerId) {
      return `Invalid backup: ownership mismatch in "${label}[${i}]" (${ownerField}="${String(item[ownerField])}" !== "${expectedOwnerId}").`;
    }
  }
  return null;
}

function validateStoreMapOfArrays(
  raw: unknown,
  storeName: string,
  ownerField: 'novelId' | 'projectId',
  validProjectIds: Set<string>
): string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) {
    return `Invalid backup: store "${storeName}" must be an object map.`;
  }
  for (const [pid, list] of Object.entries(raw)) {
    if (!isNonEmptyString(pid)) {
      return `Invalid backup: empty project key in "${storeName}".`;
    }
    const err = validateRecordArray(list, `${storeName}.${pid}`, pid, ownerField);
    if (err) return err;
    if (Array.isArray(list) && list.length > 0 && !validProjectIds.has(pid)) {
      return `Invalid backup: orphaned records in "${storeName}.${pid}" for unknown project ID.`;
    }
  }
  return null;
}

function validateStoreMapOfObjects(
  raw: unknown,
  storeName: string,
  ownerField: 'novelId' | 'projectId',
  validProjectIds: Set<string>
): string | null {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) {
    return `Invalid backup: store "${storeName}" must be an object map.`;
  }
  for (const [pid, entry] of Object.entries(raw)) {
    if (!isNonEmptyString(pid)) {
      return `Invalid backup: empty project key in "${storeName}".`;
    }
    if (!isPlainObject(entry)) {
      return `Invalid backup: "${storeName}.${pid}" must be an object.`;
    }
    if (entry[ownerField] !== undefined && entry[ownerField] !== pid) {
      return `Invalid backup: ownership mismatch in "${storeName}.${pid}".`;
    }
    if (!validProjectIds.has(pid)) {
      return `Invalid backup: orphaned entry in "${storeName}.${pid}" for unknown project ID.`;
    }
  }
  return null;
}

function validateFullBackupPayload(data: unknown): string | null {
  if (!isPlainObject(data)) {
    return 'Invalid backup: root payload must be a JSON object.';
  }
  const versionErr = validateSchemaVersion(data);
  if (versionErr) return versionErr;

  if (!Array.isArray(data.novels)) {
    return 'Invalid backup: "novels" must be an array.';
  }
  const projectIds = new Set<string>();
  for (let i = 0; i < data.novels.length; i++) {
    const err = validateNovelRecord(data.novels[i], `novels[${i}]`);
    if (err) return err;
    const pid = (data.novels[i] as Record<string, unknown>).id as string;
    if (projectIds.has(pid)) {
      return `Invalid backup: duplicate project ID "${pid}" in novels.`;
    }
    projectIds.add(pid);
  }

  const objectMapStores: Array<['storyBibles' | 'styleProfiles', 'novelId' | 'projectId']> = [
    ['storyBibles', 'novelId'],
    ['styleProfiles', 'projectId'],
  ];
  for (const [store, ownerField] of objectMapStores) {
    const err = validateStoreMapOfObjects(data[store], store, ownerField, projectIds);
    if (err) return err;
  }

  const arrayMapStores: Array<
    [
      'characters' | 'world' | 'research' | 'timeline' | 'chapters' | 'conversations' | 'canonFacts' | 'plotThreads' | 'projectFiles',
      'novelId' | 'projectId'
    ]
  > = [
    ['characters', 'novelId'],
    ['world', 'novelId'],
    ['research', 'novelId'],
    ['timeline', 'novelId'],
    ['chapters', 'novelId'],
    ['conversations', 'projectId'],
    ['canonFacts', 'projectId'],
    ['plotThreads', 'projectId'],
    ['projectFiles', 'projectId'],
  ];
  for (const [store, ownerField] of arrayMapStores) {
    const err = validateStoreMapOfArrays(data[store], store, ownerField, projectIds);
    if (err) return err;
  }

  if (data.writerRoles !== undefined) {
    const roleErr = validateRecordArray(data.writerRoles, 'writerRoles');
    if (roleErr) return roleErr;
  }

  return null;
}

function validateSingleProjectPayload(data: unknown): string | null {
  if (!isPlainObject(data)) {
    return 'Invalid project archive: root payload must be a JSON object.';
  }
  if (data.exportType !== 'single-project') {
    return 'Invalid project archive: missing or unsupported exportType.';
  }
  const versionErr = validateSchemaVersion(data);
  if (versionErr) return versionErr;

  const projectErr = validateNovelRecord(data.project, 'project');
  if (projectErr) return projectErr;

  const projectId = (data.project as Record<string, unknown>).id as string;

  if (data.storyBible !== undefined) {
    if (!isPlainObject(data.storyBible)) {
      return 'Invalid project archive: "storyBible" must be an object.';
    }
    if (data.storyBible.novelId !== undefined && data.storyBible.novelId !== projectId) {
      return 'Invalid project archive: "storyBible.novelId" does not match project.id.';
    }
  }

  if (data.styleProfile !== undefined) {
    if (!isPlainObject(data.styleProfile)) {
      return 'Invalid project archive: "styleProfile" must be an object.';
    }
    if (data.styleProfile.projectId !== undefined && data.styleProfile.projectId !== projectId) {
      return 'Invalid project archive: "styleProfile.projectId" does not match project.id.';
    }
  }

  const arrayFields: Array<[string, 'novelId' | 'projectId']> = [
    ['characters', 'novelId'],
    ['chapters', 'novelId'],
    ['world', 'novelId'],
    ['timeline', 'novelId'],
    ['research', 'novelId'],
    ['canonFacts', 'projectId'],
    ['plotThreads', 'projectId'],
    ['conversations', 'projectId'],
    ['projectFiles', 'projectId'],
  ];
  for (const [field, ownerField] of arrayFields) {
    if (data[field] !== undefined) {
      const err = validateRecordArray(data[field], field, projectId, ownerField);
      if (err) return err;
    }
  }

  return null;
}
