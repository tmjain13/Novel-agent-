import { AIUsageRecord } from '../../types';
import { initIndexedDB } from '../../db/storage';

const MAX_USAGE_RECORDS = 250;
let memoryUsageLog: AIUsageRecord[] = [];
let loadedFromDb = false;

export const UsageTracker = {
  async load(): Promise<AIUsageRecord[]> {
    if (loadedFromDb) return memoryUsageLog;
    try {
      const db = await initIndexedDB();
      const tx = db.transaction('meta', 'readonly');
      const req = tx.objectStore('meta').get('aiUsageLog');
      const stored = await new Promise<AIUsageRecord[] | null>((resolve) => {
        req.onsuccess = () => resolve((req.result as AIUsageRecord[]) ?? null);
        req.onerror = () => resolve(null);
      });
      if (Array.isArray(stored)) {
        memoryUsageLog = stored;
      }
      loadedFromDb = true;
    } catch {
      // ignore in environments without IndexedDB
    }
    return memoryUsageLog;
  },

  getRecords(): AIUsageRecord[] {
    return memoryUsageLog;
  },

  async record(entry: Omit<AIUsageRecord, 'id' | 'timestamp'>): Promise<AIUsageRecord> {
    const item: AIUsageRecord = {
      ...entry,
      id: `usage-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
    };
    memoryUsageLog = [item, ...memoryUsageLog].slice(0, MAX_USAGE_RECORDS);
    try {
      const db = await initIndexedDB();
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(memoryUsageLog, 'aiUsageLog');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // non-fatal if storage unavailable
    }
    return item;
  },

  async clear(): Promise<void> {
    memoryUsageLog = [];
    loadedFromDb = true;
    try {
      const db = await initIndexedDB();
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put([], 'aiUsageLog');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore
    }
  },

  resetForTests(): void {
    memoryUsageLog = [];
    loadedFromDb = false;
  },
};
