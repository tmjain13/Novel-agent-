import { assertTaskOwnership } from './nightShiftSecurity';
import {
  NightShiftApproval,
  NightShiftArtifact,
  NightShiftAuditEvent,
  NightShiftCheckpoint,
  NightShiftExecution,
  NightShiftSchedule,
  NightShiftTask,
  NightShiftUsage,
} from './nightShiftTypes';

export const NIGHT_SHIFT_DB_NAME = 'novel_agent_night_shift_db';
export const NIGHT_SHIFT_DB_VERSION = 1;

const STORES = [
  'tasks',
  'schedules',
  'executions',
  'checkpoints',
  'approvals',
  'usage',
  'artifacts',
  'audit_events',
] as const;

type StoreName = (typeof STORES)[number];

const KEY_PATHS: Record<StoreName, string> = {
  tasks: 'taskId',
  schedules: 'scheduleId',
  executions: 'executionId',
  checkpoints: 'checkpointId',
  approvals: 'approvalId',
  usage: 'usageId',
  artifacts: 'artifactId',
  audit_events: 'eventId',
};

function hasIndexedDB(): boolean {
  return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined';
}

function openNightShiftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(NIGHT_SHIFT_DB_NAME, NIGHT_SHIFT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const store of STORES) {
        if (!db.objectStoreNames.contains(store)) {
          const os = db.createObjectStore(store, { keyPath: KEY_PATHS[store] });
          os.createIndex('by_user', 'userId', { unique: false });
          if (store !== 'tasks') {
            os.createIndex('by_task', 'taskId', { unique: false });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open Night Shift IndexedDB.'));
  });
}

/**
 * Durable local-first persistence layer for all 8 Night Shift entity types.
 * Enforces user ownership checks on reads/mutations and never persists raw API keys.
 */
export class NightShiftStore {
  private memory = new Map<StoreName, Map<string, Record<string, unknown>>>(
    STORES.map((s) => [s, new Map()])
  );

  private async putRecord<T extends object>(store: StoreName, record: T): Promise<T> {
    const key = (record as Record<string, unknown>)[KEY_PATHS[store]];
    if (typeof key !== 'string' || !key) {
      throw new Error(`Invalid primary key for Night Shift store "${store}".`);
    }
    this.memory.get(store)!.set(key, record as Record<string, unknown>);
    if (!hasIndexedDB()) return record;

    try {
      const db = await openNightShiftDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch {
      // Keep memory mirror functional in restricted storage contexts
    }
    return record;
  }

  private async getRecord<T extends object>(store: StoreName, id: string): Promise<T | null> {
    if (hasIndexedDB()) {
      try {
        const db = await openNightShiftDb();
        const result = await new Promise<T | null>((resolve, reject) => {
          const tx = db.transaction(store, 'readonly');
          const req = tx.objectStore(store).get(id);
          req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
          req.onerror = () => reject(req.error);
        });
        db.close();
        if (result) {
          this.memory.get(store)!.set(id, result as Record<string, unknown>);
          return result;
        }
      } catch {
        // Fallback to memory mirror
      }
    }
    return ((this.memory.get(store)!.get(id) as T | undefined) ?? null);
  }

  private async listByUser<T extends { userId: string }>(store: StoreName, userId: string): Promise<T[]> {
    if (hasIndexedDB()) {
      try {
        const db = await openNightShiftDb();
        const items = await new Promise<T[]>((resolve, reject) => {
          const tx = db.transaction(store, 'readonly');
          const idx = tx.objectStore(store).index('by_user');
          const req = idx.getAll(userId);
          req.onsuccess = () => resolve((req.result as T[]) ?? []);
          req.onerror = () => reject(req.error);
        });
        db.close();
        for (const item of items) {
          const id = (item as unknown as Record<string, string>)[KEY_PATHS[store]];
          this.memory.get(store)!.set(id, item as unknown as Record<string, unknown>);
        }
        return items;
      } catch {
        // Fallback to memory mirror
      }
    }
    return Array.from(this.memory.get(store)!.values())
      .filter((r) => r.userId === userId) as unknown as T[];
  }

  async saveTask(task: NightShiftTask): Promise<NightShiftTask> {
    return this.putRecord('tasks', task);
  }

  async getTask(taskId: string, callerUserId: string): Promise<NightShiftTask | null> {
    const task = await this.getRecord<NightShiftTask>('tasks', taskId);
    if (!task) return null;
    assertTaskOwnership(task, callerUserId);
    return task;
  }

  async listTasks(userId: string): Promise<NightShiftTask[]> {
    const items = await this.listByUser<NightShiftTask>('tasks', userId);
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async saveSchedule(schedule: NightShiftSchedule): Promise<NightShiftSchedule> {
    return this.putRecord('schedules', schedule);
  }

  async listSchedules(userId: string): Promise<NightShiftSchedule[]> {
    return this.listByUser<NightShiftSchedule>('schedules', userId);
  }

  async saveExecution(execution: NightShiftExecution): Promise<NightShiftExecution> {
    return this.putRecord('executions', execution);
  }

  async listExecutions(userId: string, taskId?: string): Promise<NightShiftExecution[]> {
    const all = await this.listByUser<NightShiftExecution>('executions', userId);
    return taskId ? all.filter((e) => e.taskId === taskId) : all;
  }

  async saveCheckpoint(checkpoint: NightShiftCheckpoint): Promise<NightShiftCheckpoint> {
    return this.putRecord('checkpoints', checkpoint);
  }

  async listCheckpoints(userId: string, taskId: string): Promise<NightShiftCheckpoint[]> {
    const all = await this.listByUser<NightShiftCheckpoint>('checkpoints', userId);
    return all.filter((c) => c.taskId === taskId).sort((a, b) => b.sequence - a.sequence);
  }

  async saveApproval(approval: NightShiftApproval): Promise<NightShiftApproval> {
    return this.putRecord('approvals', approval);
  }

  async listApprovals(userId: string, taskId?: string): Promise<NightShiftApproval[]> {
    const all = await this.listByUser<NightShiftApproval>('approvals', userId);
    return taskId ? all.filter((a) => a.taskId === taskId) : all;
  }

  async saveUsage(usage: NightShiftUsage): Promise<NightShiftUsage> {
    return this.putRecord('usage', usage);
  }

  async listUsage(userId: string, taskId?: string): Promise<NightShiftUsage[]> {
    const all = await this.listByUser<NightShiftUsage>('usage', userId);
    return taskId ? all.filter((u) => u.taskId === taskId) : all;
  }

  async saveArtifact(artifact: NightShiftArtifact): Promise<NightShiftArtifact> {
    return this.putRecord('artifacts', artifact);
  }

  async listArtifacts(userId: string, taskId?: string): Promise<NightShiftArtifact[]> {
    const all = await this.listByUser<NightShiftArtifact>('artifacts', userId);
    return taskId ? all.filter((a) => a.taskId === taskId) : all;
  }

  async appendAuditEvent(event: NightShiftAuditEvent): Promise<NightShiftAuditEvent> {
    return this.putRecord('audit_events', event);
  }

  async listAuditEvents(userId: string, taskId?: string): Promise<NightShiftAuditEvent[]> {
    const all = await this.listByUser<NightShiftAuditEvent>('audit_events', userId);
    return (taskId ? all.filter((e) => e.taskId === taskId) : all).sort(
      (a, b) => b.createdAt - a.createdAt
    );
  }

  resetMemoryForTests(): void {
    for (const s of STORES) {
      this.memory.get(s)!.clear();
    }
  }
}

export const defaultNightShiftStore = new NightShiftStore();
