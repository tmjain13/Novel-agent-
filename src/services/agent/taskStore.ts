import {
  ApprovalStatus,
  CONTRACT_SCHEMA_VERSION,
  RetryPolicy,
  RiskLevel,
  TaskStatus,
  VerificationRequirement,
  VerificationStatus,
} from './contracts';
import { ExecutionError, ExecutionErrorCode, SerializedExecutionError } from './executionErrors';
import { ExecutionEvent, sanitizeEventMetadata } from './executionEvents';
import { isActiveTaskStatus, isTerminalTaskStatus } from './taskLifecycle';
import { formatSafeToolError } from './toolSanitizer';

export const EXEC_DB_NAME = 'novel_agent_exec_db';
export const EXEC_DB_VERSION = 1;

export const EXEC_STORES = [
  'tasks',
  'steps',
  'approvals',
  'artifacts',
  'events',
  'verifications',
  'idempotency',
] as const;

export const MAX_EVENTS_PER_TASK = 200;
export const MAX_ARTIFACT_PREVIEW_BYTES = 100_000;
export const MAX_STORED_TASKS = 500;

const FORBIDDEN_CREDENTIAL_KEYS = /(api[_-]?key|oauth[_-]?token|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|authorization|bearer[_-]?token)/i;

export interface TaskRecord {
  taskId: string;
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  externalClientId: string;
  sessionId: string | null;
  goal: string;
  instructions: string[];
  constraints: string[];
  targetResources: Array<{ kind: string; id: string; label?: string }>;
  requiredCapabilities: string[];
  completionConditions: string[];
  verificationRequirements: VerificationRequirement[];
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  cancelledAt: number | null;
  expiresAt: number;
  progress: number; // 0..100
  currentStepId: string | null;
  errorSummary: SerializedExecutionError | null;
  resultSummary: Record<string, unknown> | null;
  verificationStatus: VerificationStatus | null;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface StepRecord {
  taskId: string;
  stepId: string;
  sequence: number;
  capabilityId: string;
  dependencies: string[];
  status: TaskStatus;
  inputRef: Record<string, unknown>;
  outputRef: unknown | null;
  attemptCount: number;
  idempotencyKey: string;
  timeoutMs: number;
  retryPolicy: RetryPolicy;
  approvalRequirement: {
    required: boolean;
    riskLevel: RiskLevel;
    reason?: string;
  };
  verificationRequirement: VerificationRequirement | null;
  parallelSafe: boolean;
  readOnly: boolean;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
  verificationOutcome: VerificationStatus | null;
  error: SerializedExecutionError | null;
}

export interface ApprovalReferenceRecord {
  approvalId: string;
  taskId: string;
  stepId: string | null;
  clientId: string;
  resource: string;
  action: string;
  requestHash: string;
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  reason?: string;
}

export interface StoredArtifactRecord {
  artifactId: string;
  taskId: string;
  stepId: string | null;
  artifactType: string;
  title: string;
  description: string;
  contentRef: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string | null;
  createdAt: number;
  verificationStatus: VerificationStatus;
  untrusted: boolean;
}

export interface VerificationRecord {
  verificationId: string;
  taskId: string;
  stepId: string | null;
  outcome: VerificationStatus;
  method: string;
  evidenceRefs: string[];
  checkedAt: number;
  explanation: string;
}

export interface IdempotencyRecord {
  compoundKey: string;
  taskId: string;
  stepId: string;
  idempotencyKey: string;
  capabilityId: string;
  status: 'in_flight' | 'completed' | 'failed' | 'uncertain';
  recordedAt: number;
  updatedAt: number;
  resultHash: string | null;
}

function assertNoCredentialFields(value: unknown, path = '$', depth = 0): void {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoCredentialFields(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.test(k) && v !== undefined && v !== null && v !== '') {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Refusing to persist forbidden credential field "${k}" at ${path}.`,
        { retryable: false }
      );
    }
    assertNoCredentialFields(v, `${path}.${k}`, depth + 1);
  }
}

function cloneSafe<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(
        new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          formatSafeToolError(req.error || 'IndexedDB request failed.')
        )
      );
  });
}

function idbTxComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(
        new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          formatSafeToolError(tx.error || 'Execution store transaction failed.')
        )
      );
    tx.onabort = () =>
      reject(
        new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          formatSafeToolError(tx.error || 'Execution store transaction aborted.')
        )
      );
  });
}

let execDbInstance: IDBDatabase | null = null;
let execDbOpenPromise: Promise<IDBDatabase> | null = null;
let execDbGeneration = 0;
const execWriteQueues = new Map<string, Promise<void>>();

function enqueueExecWrite<T>(queueKey: string, work: () => Promise<T>): Promise<T> {
  const prev = execWriteQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  execWriteQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (execWriteQueues.get(queueKey) === tail) {
      execWriteQueues.delete(queueKey);
    }
  });
  return next;
}

export function openExecDatabase(): Promise<IDBDatabase> {
  if (execDbInstance) {
    return Promise.resolve(execDbInstance);
  }
  if (execDbOpenPromise) {
    return execDbOpenPromise;
  }
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(
      new ExecutionError(
        ExecutionErrorCode.STORAGE_ERROR,
        'IndexedDB is not available for novel_agent_exec_db.'
      )
    );
  }

  const generation = execDbGeneration;
  execDbOpenPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(EXEC_DB_NAME, EXEC_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      if (!db.objectStoreNames.contains('tasks')) {
        const tasks = db.createObjectStore('tasks', { keyPath: 'taskId' });
        tasks.createIndex('status', 'status', { unique: false });
        tasks.createIndex('externalClientId', 'externalClientId', { unique: false });
        tasks.createIndex('createdAt', 'createdAt', { unique: false });
        tasks.createIndex('expiresAt', 'expiresAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('steps')) {
        const steps = db.createObjectStore('steps', { keyPath: ['taskId', 'stepId'] });
        steps.createIndex('taskId', 'taskId', { unique: false });
        steps.createIndex('status', 'status', { unique: false });
        steps.createIndex('idempotencyKey', 'idempotencyKey', { unique: false });
      }
      if (!db.objectStoreNames.contains('approvals')) {
        const approvals = db.createObjectStore('approvals', { keyPath: 'approvalId' });
        approvals.createIndex('taskId', 'taskId', { unique: false });
        approvals.createIndex('stepId', 'stepId', { unique: false });
        approvals.createIndex('status', 'status', { unique: false });
        approvals.createIndex('expiresAt', 'expiresAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('artifacts')) {
        const artifacts = db.createObjectStore('artifacts', { keyPath: 'artifactId' });
        artifacts.createIndex('taskId', 'taskId', { unique: false });
        artifacts.createIndex('stepId', 'stepId', { unique: false });
        artifacts.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('events')) {
        const events = db.createObjectStore('events', { keyPath: 'eventId' });
        events.createIndex('taskId', 'taskId', { unique: false });
        events.createIndex('stepId', 'stepId', { unique: false });
        events.createIndex('type', 'type', { unique: false });
        events.createIndex('timestamp', 'timestamp', { unique: false });
      }
      if (!db.objectStoreNames.contains('verifications')) {
        const verifications = db.createObjectStore('verifications', { keyPath: 'verificationId' });
        verifications.createIndex('taskId', 'taskId', { unique: false });
        verifications.createIndex('stepId', 'stepId', { unique: false });
        verifications.createIndex('outcome', 'outcome', { unique: false });
        verifications.createIndex('checkedAt', 'checkedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('idempotency')) {
        const idem = db.createObjectStore('idempotency', { keyPath: 'compoundKey' });
        idem.createIndex('taskId', 'taskId', { unique: false });
        idem.createIndex('recordedAt', 'recordedAt', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (generation !== execDbGeneration) {
        try {
          db.close();
        } catch {
          // ignore
        }
        reject(
          new ExecutionError(
            ExecutionErrorCode.STORAGE_ERROR,
            'Execution database connection was reset while opening.'
          )
        );
        return;
      }
      execDbOpenPromise = null;
      execDbInstance = db;
      db.onversionchange = () => {
        if (execDbInstance === db) {
          db.close();
          execDbInstance = null;
        }
      };
      db.onclose = () => {
        if (execDbInstance === db) {
          execDbInstance = null;
        }
      };
      resolve(db);
    };
    req.onerror = () => {
      if (generation === execDbGeneration) {
        execDbOpenPromise = null;
      }
      reject(
        new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          formatSafeToolError(req.error || 'Failed to open novel_agent_exec_db.')
        )
      );
    };
    req.onblocked = () => {
      if (generation === execDbGeneration) {
        execDbOpenPromise = null;
      }
      reject(
        new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          'Execution database upgrade blocked by another tab.'
        )
      );
    };
  });

  return execDbOpenPromise;
}

export function resetTaskStoreForTests(): void {
  execDbGeneration += 1;
  execDbOpenPromise = null;
  if (execDbInstance) {
    try {
      execDbInstance.close();
    } catch {
      // ignore
    }
  }
  execDbInstance = null;
  execWriteQueues.clear();
}

export function buildIdempotencyCompoundKey(
  taskId: string,
  stepId: string,
  idempotencyKey: string
): string {
  return `${taskId}::${stepId}::${idempotencyKey}`;
}

export interface TaskStore {
  createTask(task: TaskRecord, initialSteps?: StepRecord[], initialEvent?: ExecutionEvent): Promise<TaskRecord>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  updateTask(taskId: string, patch: Partial<TaskRecord>): Promise<TaskRecord>;
  commitTaskWithEvent(
    taskId: string,
    patch: Partial<TaskRecord>,
    event: ExecutionEvent
  ): Promise<TaskRecord>;
  listTasks(filter?: { status?: TaskStatus; externalClientId?: string; limit?: number }): Promise<TaskRecord[]>;
  deleteTask(taskId: string): Promise<boolean>;

  createStep(step: StepRecord): Promise<StepRecord>;
  getStep(taskId: string, stepId: string): Promise<StepRecord | null>;
  updateStep(taskId: string, stepId: string, patch: Partial<StepRecord>): Promise<StepRecord>;
  listTaskSteps(taskId: string): Promise<StepRecord[]>;

  saveApprovalRef(ref: ApprovalReferenceRecord): Promise<ApprovalReferenceRecord>;
  getApprovalRef(approvalId: string): Promise<ApprovalReferenceRecord | null>;
  updateApprovalRef(approvalId: string, patch: Partial<ApprovalReferenceRecord>): Promise<ApprovalReferenceRecord>;
  listTaskApprovalRefs(taskId: string): Promise<ApprovalReferenceRecord[]>;

  saveArtifact(artifact: StoredArtifactRecord): Promise<StoredArtifactRecord>;
  getArtifact(artifactId: string): Promise<StoredArtifactRecord | null>;
  listTaskArtifacts(taskId: string): Promise<StoredArtifactRecord[]>;

  saveVerification(record: VerificationRecord): Promise<VerificationRecord>;
  listTaskVerifications(taskId: string): Promise<VerificationRecord[]>;

  recordIdempotency(record: IdempotencyRecord): Promise<IdempotencyRecord>;
  getIdempotencyRecord(
    taskId: string,
    stepId: string,
    idempotencyKey: string
  ): Promise<IdempotencyRecord | null>;
  listTaskIdempotency(taskId: string): Promise<IdempotencyRecord[]>;

  recordTaskEvent(event: ExecutionEvent): Promise<ExecutionEvent>;
  getTaskEvents(taskId: string, limit?: number): Promise<ExecutionEvent[]>;

  pruneTerminalTasks(maxRetained?: number): Promise<number>;
}

async function deleteByTaskId(tx: IDBTransaction, storeName: string, taskId: string): Promise<void> {
  const store = tx.objectStore(storeName);
  const idx = store.index('taskId');
  const keys = await idbRequest(idx.getAllKeys(taskId));
  for (const key of keys) {
    store.delete(key);
  }
}

export const TaskStoreService: TaskStore = {
  async createTask(task, initialSteps = [], initialEvent) {
    assertNoCredentialFields(task.metadata, '$.metadata');
    assertNoCredentialFields(task.resultSummary, '$.resultSummary');
    for (const step of initialSteps) {
      assertNoCredentialFields(step.inputRef, `$.steps.${step.stepId}.inputRef`);
    }

    return enqueueExecWrite(`task:${task.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction(['tasks', 'steps', 'events'], 'readwrite');
      const taskStore = tx.objectStore('tasks');

      const existing = await idbRequest<TaskRecord | undefined>(taskStore.get(task.taskId));
      if (existing) {
        throw new ExecutionError(
          ExecutionErrorCode.TASK_ALREADY_EXISTS,
          `Task "${task.taskId}" already exists.`,
          { retryable: false }
        );
      }

      const count = await idbRequest<number>(taskStore.count());
      if (count >= MAX_STORED_TASKS) {
        throw new ExecutionError(
          ExecutionErrorCode.STORAGE_ERROR,
          `Execution store reached maximum capacity (${MAX_STORED_TASKS} tasks). Prune completed history first.`,
          { retryable: false }
        );
      }

      const storedTask = cloneSafe(task);
      taskStore.add(storedTask);

      const stepStore = tx.objectStore('steps');
      for (const step of initialSteps) {
        stepStore.put(cloneSafe(step));
      }

      if (initialEvent) {
        const safeEvent: ExecutionEvent = {
          ...initialEvent,
          reason: formatSafeToolError(initialEvent.reason, 360),
          metadata: sanitizeEventMetadata(initialEvent.metadata),
        };
        tx.objectStore('events').put(safeEvent);
      }

      await idbTxComplete(tx);
      return storedTask;
    });
  },

  async getTask(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('tasks', 'readonly');
    const found = await idbRequest<TaskRecord | undefined>(tx.objectStore('tasks').get(taskId));
    return found ? cloneSafe(found) : null;
  },

  async updateTask(taskId, patch) {
    assertNoCredentialFields(patch.metadata, '$.metadata');
    assertNoCredentialFields(patch.resultSummary, '$.resultSummary');

    return enqueueExecWrite(`task:${taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('tasks', 'readwrite');
      const store = tx.objectStore('tasks');
      const existing = await idbRequest<TaskRecord | undefined>(store.get(taskId));
      if (!existing) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Task "${taskId}" not found.`,
          { retryable: false }
        );
      }
      const updated: TaskRecord = {
        ...existing,
        ...cloneSafe(patch),
        taskId: existing.taskId,
        createdAt: existing.createdAt,
        updatedAt: patch.updatedAt ?? Date.now(),
      };
      store.put(updated);
      await idbTxComplete(tx);
      return cloneSafe(updated);
    });
  },

  async commitTaskWithEvent(taskId, patch, event) {
    assertNoCredentialFields(patch.metadata, '$.metadata');
    assertNoCredentialFields(patch.resultSummary, '$.resultSummary');

    return enqueueExecWrite(`task:${taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction(['tasks', 'events'], 'readwrite');
      const taskStore = tx.objectStore('tasks');
      const existing = await idbRequest<TaskRecord | undefined>(taskStore.get(taskId));
      if (!existing) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Task "${taskId}" not found.`,
          { retryable: false }
        );
      }
      const updated: TaskRecord = {
        ...existing,
        ...cloneSafe(patch),
        taskId: existing.taskId,
        createdAt: existing.createdAt,
        updatedAt: patch.updatedAt ?? Date.now(),
      };
      taskStore.put(updated);

      const safeEvent: ExecutionEvent = {
        ...event,
        taskId: existing.taskId,
        reason: formatSafeToolError(event.reason, 360),
        metadata: sanitizeEventMetadata(event.metadata),
      };
      tx.objectStore('events').put(safeEvent);

      await idbTxComplete(tx);
      return cloneSafe(updated);
    });
  },

  async listTasks(filter) {
    const db = await openExecDatabase();
    const tx = db.transaction('tasks', 'readonly');
    const store = tx.objectStore('tasks');
    let records: TaskRecord[];
    if (filter?.status) {
      records = await idbRequest<TaskRecord[]>(store.index('status').getAll(filter.status));
    } else if (filter?.externalClientId) {
      records = await idbRequest<TaskRecord[]>(
        store.index('externalClientId').getAll(filter.externalClientId)
      );
    } else {
      records = await idbRequest<TaskRecord[]>(store.getAll());
    }

    if (filter?.status && filter?.externalClientId) {
      records = records.filter((t) => t.externalClientId === filter.externalClientId);
    }

    records.sort((a, b) => b.createdAt - a.createdAt);
    if (filter?.limit && filter.limit > 0) {
      records = records.slice(0, filter.limit);
    }
    return cloneSafe(records);
  },

  async deleteTask(taskId) {
    return enqueueExecWrite(`task:${taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction([...EXEC_STORES], 'readwrite');
      const taskStore = tx.objectStore('tasks');
      const existing = await idbRequest<TaskRecord | undefined>(taskStore.get(taskId));
      if (!existing) {
        return false;
      }
      if (isActiveTaskStatus(existing.status)) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TRANSITION,
          `Cannot delete active task "${taskId}" while status is "${existing.status}". Cancel or finish it first.`,
          { retryable: false }
        );
      }
      taskStore.delete(taskId);
      await deleteByTaskId(tx, 'steps', taskId);
      await deleteByTaskId(tx, 'approvals', taskId);
      await deleteByTaskId(tx, 'artifacts', taskId);
      await deleteByTaskId(tx, 'events', taskId);
      await deleteByTaskId(tx, 'verifications', taskId);
      await deleteByTaskId(tx, 'idempotency', taskId);
      await idbTxComplete(tx);
      return true;
    });
  },

  async createStep(step) {
    assertNoCredentialFields(step.inputRef, `$.steps.${step.stepId}.inputRef`);
    return enqueueExecWrite(`task:${step.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('steps', 'readwrite');
      const stored = cloneSafe(step);
      tx.objectStore('steps').put(stored);
      await idbTxComplete(tx);
      return stored;
    });
  },

  async getStep(taskId, stepId) {
    const db = await openExecDatabase();
    const tx = db.transaction('steps', 'readonly');
    const found = await idbRequest<StepRecord | undefined>(tx.objectStore('steps').get([taskId, stepId]));
    return found ? cloneSafe(found) : null;
  },

  async updateStep(taskId, stepId, patch) {
    if (patch.inputRef !== undefined) {
      assertNoCredentialFields(patch.inputRef, `$.steps.${stepId}.inputRef`);
    }
    return enqueueExecWrite(`task:${taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('steps', 'readwrite');
      const store = tx.objectStore('steps');
      const existing = await idbRequest<StepRecord | undefined>(store.get([taskId, stepId]));
      if (!existing) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Step "${stepId}" not found in task "${taskId}".`,
          { retryable: false }
        );
      }
      const updated: StepRecord = {
        ...existing,
        ...cloneSafe(patch),
        taskId: existing.taskId,
        stepId: existing.stepId,
        updatedAt: patch.updatedAt ?? Date.now(),
      };
      store.put(updated);
      await idbTxComplete(tx);
      return cloneSafe(updated);
    });
  },

  async listTaskSteps(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('steps', 'readonly');
    const records = await idbRequest<StepRecord[]>(tx.objectStore('steps').index('taskId').getAll(taskId));
    records.sort((a, b) => a.sequence - b.sequence || a.stepId.localeCompare(b.stepId));
    return cloneSafe(records);
  },

  async saveApprovalRef(ref) {
    assertNoCredentialFields(ref, '$.approvalRef');
    return enqueueExecWrite(`task:${ref.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('approvals', 'readwrite');
      const stored = cloneSafe(ref);
      tx.objectStore('approvals').put(stored);
      await idbTxComplete(tx);
      return stored;
    });
  },

  async getApprovalRef(approvalId) {
    const db = await openExecDatabase();
    const tx = db.transaction('approvals', 'readonly');
    const found = await idbRequest<ApprovalReferenceRecord | undefined>(
      tx.objectStore('approvals').get(approvalId)
    );
    return found ? cloneSafe(found) : null;
  },

  async updateApprovalRef(approvalId, patch) {
    assertNoCredentialFields(patch, '$.approvalRef');
    const existing = await this.getApprovalRef(approvalId);
    if (!existing) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval reference "${approvalId}" not found.`,
        { retryable: false }
      );
    }
    return enqueueExecWrite(`task:${existing.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('approvals', 'readwrite');
      const updated: ApprovalReferenceRecord = {
        ...existing,
        ...cloneSafe(patch),
        approvalId: existing.approvalId,
        taskId: existing.taskId,
      };
      tx.objectStore('approvals').put(updated);
      await idbTxComplete(tx);
      return cloneSafe(updated);
    });
  },

  async listTaskApprovalRefs(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('approvals', 'readonly');
    const records = await idbRequest<ApprovalReferenceRecord[]>(
      tx.objectStore('approvals').index('taskId').getAll(taskId)
    );
    return cloneSafe(records);
  },

  async saveArtifact(artifact) {
    const encodedSize = new TextEncoder().encode(artifact.contentRef).byteLength;
    if (encodedSize > MAX_ARTIFACT_PREVIEW_BYTES) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Artifact content reference exceeds ${MAX_ARTIFACT_PREVIEW_BYTES} bytes limit.`,
        { retryable: false }
      );
    }
    assertNoCredentialFields({ title: artifact.title, description: artifact.description }, '$.artifact');

    return enqueueExecWrite(`task:${artifact.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('artifacts', 'readwrite');
      const stored: StoredArtifactRecord = {
        ...cloneSafe(artifact),
        sizeBytes: encodedSize,
      };
      tx.objectStore('artifacts').put(stored);
      await idbTxComplete(tx);
      return cloneSafe(stored);
    });
  },

  async getArtifact(artifactId) {
    const db = await openExecDatabase();
    const tx = db.transaction('artifacts', 'readonly');
    const found = await idbRequest<StoredArtifactRecord | undefined>(
      tx.objectStore('artifacts').get(artifactId)
    );
    return found ? cloneSafe(found) : null;
  },

  async listTaskArtifacts(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('artifacts', 'readonly');
    const records = await idbRequest<StoredArtifactRecord[]>(
      tx.objectStore('artifacts').index('taskId').getAll(taskId)
    );
    records.sort((a, b) => a.createdAt - b.createdAt);
    return cloneSafe(records);
  },

  async saveVerification(record) {
    return enqueueExecWrite(`task:${record.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('verifications', 'readwrite');
      const stored: VerificationRecord = {
        ...cloneSafe(record),
        explanation: formatSafeToolError(record.explanation, 500),
      };
      tx.objectStore('verifications').put(stored);
      await idbTxComplete(tx);
      return cloneSafe(stored);
    });
  },

  async listTaskVerifications(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('verifications', 'readonly');
    const records = await idbRequest<VerificationRecord[]>(
      tx.objectStore('verifications').index('taskId').getAll(taskId)
    );
    records.sort((a, b) => a.checkedAt - b.checkedAt);
    return cloneSafe(records);
  },

  async recordIdempotency(record) {
    return enqueueExecWrite(`task:${record.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('idempotency', 'readwrite');
      const stored = cloneSafe(record);
      tx.objectStore('idempotency').put(stored);
      await idbTxComplete(tx);
      return stored;
    });
  },

  async getIdempotencyRecord(taskId, stepId, idempotencyKey) {
    const db = await openExecDatabase();
    const tx = db.transaction('idempotency', 'readonly');
    const key = buildIdempotencyCompoundKey(taskId, stepId, idempotencyKey);
    const found = await idbRequest<IdempotencyRecord | undefined>(
      tx.objectStore('idempotency').get(key)
    );
    return found ? cloneSafe(found) : null;
  },

  async listTaskIdempotency(taskId) {
    const db = await openExecDatabase();
    const tx = db.transaction('idempotency', 'readonly');
    const records = await idbRequest<IdempotencyRecord[]>(
      tx.objectStore('idempotency').index('taskId').getAll(taskId)
    );
    return cloneSafe(records);
  },

  async recordTaskEvent(event) {
    return enqueueExecWrite(`task:${event.taskId}`, async () => {
      const db = await openExecDatabase();
      const tx = db.transaction('events', 'readwrite');
      const store = tx.objectStore('events');
      const safeEvent: ExecutionEvent = {
        ...event,
        reason: formatSafeToolError(event.reason, 360),
        metadata: sanitizeEventMetadata(event.metadata),
      };
      store.put(safeEvent);

      // Keep event history bounded per task
      const existing = await idbRequest<ExecutionEvent[]>(store.index('taskId').getAll(event.taskId));
      if (existing.length > MAX_EVENTS_PER_TASK) {
        existing.sort((a, b) => a.timestamp - b.timestamp);
        const overflow = existing.length - MAX_EVENTS_PER_TASK;
        for (let i = 0; i < overflow; i++) {
          store.delete(existing[i].eventId);
        }
      }

      await idbTxComplete(tx);
      return cloneSafe(safeEvent);
    });
  },

  async getTaskEvents(taskId, limit) {
    const db = await openExecDatabase();
    const tx = db.transaction('events', 'readonly');
    let records = await idbRequest<ExecutionEvent[]>(tx.objectStore('events').index('taskId').getAll(taskId));
    records.sort((a, b) => a.timestamp - b.timestamp);
    if (limit && limit > 0 && records.length > limit) {
      records = records.slice(-limit);
    }
    return cloneSafe(records);
  },

  async pruneTerminalTasks(maxRetained = 200) {
    return enqueueExecWrite('prune', async () => {
      const all = await this.listTasks();
      const terminal = all.filter((t) => isTerminalTaskStatus(t.status));
      if (terminal.length <= maxRetained) return 0;
      terminal.sort((a, b) => a.updatedAt - b.updatedAt);
      const toDelete = terminal.slice(0, terminal.length - maxRetained);
      let deleted = 0;
      for (const task of toDelete) {
        const ok = await this.deleteTask(task.taskId);
        if (ok) deleted += 1;
      }
      return deleted;
    });
  },
};
