import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  CONTRACT_SCHEMA_VERSION,
  ExternalTask,
  PermissionTier,
  RiskLevel,
  TaskStatus,
  TaskStep,
  VerificationStatus,
} from '../services/agent/contracts';
import {
  AdapterRegistry,
  createDefaultReadOnlyAdapterRegistry,
  ExecutionAdapter,
  PermissionChecker,
} from '../services/agent/executionAdapters';
import { ExecutionError, ExecutionErrorCode } from '../services/agent/executionErrors';
import { createExecutionEvent, ExecutionEventType, sanitizeEventMetadata } from '../services/agent/executionEvents';
import { canTransitionTaskStatus, LEGAL_TASK_TRANSITIONS } from '../services/agent/taskLifecycle';
import { computeRetryDelayMs, runScheduledDag, validateStepDag } from '../services/agent/taskScheduler';
import {
  EXEC_DB_NAME,
  EXEC_DB_VERSION,
  MAX_ARTIFACT_PREVIEW_BYTES,
  resetTaskStoreForTests,
  TaskStoreService,
} from '../services/agent/taskStore';
import { verifyStepExecution, verifyTaskCompletion } from '../services/agent/taskVerifier';
import { ApprovalService, createHumanApprovalContext } from '../services/agent/approvalService';
import { createTaskEngine } from '../services/agent/taskEngine';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { TaskMCPBridge } from '../services/mcp/taskMcpBridge';
import { createEmptyStoryGuide, resetStorageStateForTests, StorageService } from '../db/storage';
import { Novel } from '../types';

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

function makeTask(taskId: string, overrides: Partial<ExternalTask> = {}): ExternalTask {
  const now = Date.now();
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    taskId,
    externalClientId: 'client-alpha',
    goal: 'Run deterministic verification task',
    instructions: ['Execute configured steps'],
    constraints: ['No external uploads'],
    targetResources: [{ kind: 'project', id: 'proj-1' }],
    requiredCapabilities: ['echo_read'],
    requestedPermissions: [
      {
        connectorId: 'local-test',
        action: 'echo_read',
        tier: PermissionTier.Read,
        resourcePattern: 'project:proj-1',
      },
    ],
    completionConditions: ['All steps verified'],
    verificationRequirements: [],
    createdAt: now,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

function makeStep(
  taskId: string,
  stepId: string,
  capabilityId: string,
  overrides: Partial<TaskStep> = {}
): TaskStep {
  return {
    stepId,
    taskId,
    capabilityId,
    dependencies: [],
    input: {},
    status: TaskStatus.Created,
    idempotencyKey: `idem-${taskId}-${stepId}`,
    timeoutMs: 2_000,
    retryPolicy: {
      maxAttempts: 1,
      backoffMs: 0,
      retryableErrors: [],
    },
    approvalRequirement: {
      required: false,
      riskLevel: RiskLevel.Low,
    },
    verificationRequirement: null,
    startedAt: null,
    completedAt: null,
    resultReference: null,
    error: null,
    ...overrides,
  };
}

function makeReadAdapter(
  capabilityId: string,
  impl: ExecutionAdapter['execute'],
  extra: Partial<ExecutionAdapter> = {}
): ExecutionAdapter {
  return {
    capabilityId,
    version: '1.0.0',
    readOnly: true,
    riskLevel: RiskLevel.Low,
    supportsCancellation: true,
    supportsIdempotency: true,
    parallelSafe: true,
    async isAvailable() {
      return true;
    },
    validateInput() {
      return { valid: true };
    },
    requiredPermission() {
      return { tier: PermissionTier.Read, resourcePattern: 'project:proj-1' };
    },
    execute: impl,
    async verify(_ctx, out) {
      return {
        outcome: VerificationStatus.Completed,
        method: 'test_verify',
        evidenceRefs: [`source:${out.envelope.source}`],
        explanation: 'Verified test output.',
      };
    },
    ...extra,
  };
}

function wrapOut(source: string, raw: unknown, schemaValid = true) {
  return {
    raw,
    envelope: {
      trust: 'untrusted' as const,
      source,
      content: raw as string,
      receivedAt: Date.now(),
    },
    schemaValid,
  };
}

async function clearExecDb(): Promise<void> {
  resetTaskStoreForTests();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(EXEC_DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Failed to delete exec DB'));
    req.onblocked = () => reject(new Error('Exec DB deletion blocked by leaked connection'));
  });
}

describe('Universal Execution Platform — Phase 2 Task Engine & Runtime', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetStorageStateForTests();
    LocalBridgeService.revokeAllSessions();
    await clearExecDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // 1. Task Contracts & Submission Validation
  // ---------------------------------------------------------------------------
  describe('1. Task Contracts & Submission', () => {
    it('accepts valid task submission without auto-executing, rejects duplicate ID, expired task, and invalid step', async () => {
      let ran = false;
      const registry = new AdapterRegistry();
      registry.register(
        makeReadAdapter('echo_read', async () => {
          ran = true;
          return wrapOut('echo_read', { ok: true });
        })
      );
      const engine = createTaskEngine({ adapters: registry });

      const task = makeTask('t-valid');
      const steps = [makeStep('t-valid', 's1', 'echo_read')];
      const accepted = await engine.submitTask(task, steps, { callerClientId: 'client-alpha' });
      expect(accepted.accepted).toBe(true);
      expect(accepted.status).toBe(TaskStatus.Ready);
      expect(ran).toBe(false);

      // Duplicate task ID
      await expect(engine.submitTask(task, steps, { callerClientId: 'client-alpha' })).rejects.toMatchObject({
        code: ExecutionErrorCode.TASK_ALREADY_EXISTS,
      });

      // Expired task
      const expired = makeTask('t-exp', { createdAt: 1000, expiresAt: 2000 });
      await expect(
        engine.submitTask(expired, [makeStep('t-exp', 's1', 'echo_read')], { callerClientId: 'client-alpha' })
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.TASK_EXPIRED,
      });

      // Invalid contract (missing goal)
      const badTask = makeTask('t-bad') as unknown as Record<string, unknown>;
      delete badTask.goal;
      await expect(engine.submitTask(badTask, [makeStep('t-bad', 's1', 'echo_read')])).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TASK,
      });

      // Step belonging to wrong task
      await expect(
        engine.submitTask(makeTask('t-mismatch'), [makeStep('other-task', 's1', 'echo_read')])
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TASK,
      });
    });

    it('rejects missing dependency, self/multi-node dependency cycle, and unknown capability cleanly', async () => {
      const registry = new AdapterRegistry();
      registry.register(makeReadAdapter('echo_read', async () => wrapOut('echo_read', { ok: true })));
      const engine = createTaskEngine({ adapters: registry });

      // Missing dependency
      await expect(
        engine.submitTask(makeTask('t-miss-dep'), [
          makeStep('t-miss-dep', 's1', 'echo_read', { dependencies: ['nope'] }),
        ])
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.DEPENDENCY_NOT_COMPLETED,
      });

      // Cycle A -> B -> A
      await expect(
        engine.submitTask(makeTask('t-cycle'), [
          makeStep('t-cycle', 'a', 'echo_read', { dependencies: ['b'] }),
          makeStep('t-cycle', 'b', 'echo_read', { dependencies: ['a'] }),
        ])
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.DEPENDENCY_CYCLE,
      });

      // Unknown capability persists task as failed with CAPABILITY_UNAVAILABLE
      const unknownRes = await engine.submitTask(makeTask('t-unknown'), [
        makeStep('t-unknown', 's1', 'github_nonexistent'),
      ]);
      expect(unknownRes.status).toBe(TaskStatus.Failed);
      expect(unknownRes.missingCapabilities).toEqual(['github_nonexistent']);
      expect(unknownRes.error?.code).toBe(ExecutionErrorCode.CAPABILITY_UNAVAILABLE);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Lifecycle State Machine
  // ---------------------------------------------------------------------------
  describe('2. Task Lifecycle State Machine', () => {
    it('permits every declared legal transition and rejects illegal/terminal transitions', () => {
      for (const [from, targets] of Object.entries(LEGAL_TASK_TRANSITIONS)) {
        for (const to of targets) {
          const check = canTransitionTaskStatus(from as TaskStatus, to, {
            explicitRetry: from === TaskStatus.Failed && to === TaskStatus.Ready,
          });
          expect(check.allowed).toBe(true);
        }
      }

      // Completed & cancelled are terminal
      expect(canTransitionTaskStatus(TaskStatus.Completed, TaskStatus.Running).allowed).toBe(false);
      expect(canTransitionTaskStatus(TaskStatus.Completed, TaskStatus.Ready).allowed).toBe(false);
      expect(canTransitionTaskStatus(TaskStatus.Cancelled, TaskStatus.Running).allowed).toBe(false);
      expect(canTransitionTaskStatus(TaskStatus.Cancelled, TaskStatus.Ready).allowed).toBe(false);

      // Failed requires explicit retry flag
      expect(canTransitionTaskStatus(TaskStatus.Failed, TaskStatus.Ready).allowed).toBe(false);
      expect(canTransitionTaskStatus(TaskStatus.Failed, TaskStatus.Ready, { explicitRetry: true }).allowed).toBe(true);

      // Expired task cannot become ready/running
      expect(
        canTransitionTaskStatus(TaskStatus.Paused, TaskStatus.Running, { expiresAt: 10, now: 20 }).code
      ).toBe(ExecutionErrorCode.TASK_EXPIRED);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. DAG Scheduler (Order, Parallelism, Bounded Concurrency, Retries, Timeout)
  // ---------------------------------------------------------------------------
  describe('3. DAG Task Scheduler', () => {
    it('executes independent steps in parallel with bounded concurrency and respects dependency order', async () => {
      const order: string[] = [];
      let current = 0;
      let peak = 0;

      const registry = new AdapterRegistry();
      registry.register(
        makeReadAdapter('work', async (ctx) => {
          current += 1;
          peak = Math.max(peak, current);
          order.push(`start:${ctx.stepId}`);
          await new Promise((r) => setTimeout(r, 25));
          order.push(`end:${ctx.stepId}`);
          current -= 1;
          return wrapOut('work', { step: ctx.stepId, deps: Object.keys(ctx.dependencyOutputs) });
        })
      );

      const engine = createTaskEngine({ adapters: registry, maxConcurrentSteps: 2 });
      const task = makeTask('t-dag');
      const steps = [
        makeStep('t-dag', 'root', 'work'),
        makeStep('t-dag', 'p1', 'work', { dependencies: ['root'] }),
        makeStep('t-dag', 'p2', 'work', { dependencies: ['root'] }),
        makeStep('t-dag', 'p3', 'work', { dependencies: ['root'] }),
        makeStep('t-dag', 'join', 'work', { dependencies: ['p1', 'p2', 'p3'] }),
      ];

      await engine.submitTask(task, steps);
      const res = await engine.startTask('t-dag');
      expect(res.status).toBe(TaskStatus.Completed);
      expect(res.verificationStatus).toBe(VerificationStatus.Completed);
      expect(peak).toBe(2); // Bounded by maxConcurrentSteps = 2 (parallel, not > 2)
      expect(order.indexOf('end:root')).toBeLessThan(order.indexOf('start:p1'));
      expect(order.indexOf('end:p3')).toBeLessThan(order.indexOf('start:join'));
    });

    it('propagates failure, enforces bounded retries with backoff, and enforces step timeouts', async () => {
      expect(computeRetryDelayMs(1, 50)).toBe(50);
      expect(computeRetryDelayMs(2, 50)).toBe(100);
      expect(computeRetryDelayMs(3, 50)).toBe(200);
      expect(computeRetryDelayMs(20, 50)).toBe(30_000);

      let flakyAttempts = 0;
      const registry = new AdapterRegistry();
      registry.register(
        makeReadAdapter('flaky', async () => {
          flakyAttempts += 1;
          if (flakyAttempts < 2) {
            throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Transient timeout', {
              retryable: true,
            });
          }
          return wrapOut('flaky', { recovered: true });
        })
      );
      registry.register(
        makeReadAdapter('always_fail', async () => {
          throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Persistent failure', {
            retryable: true,
          });
        })
      );
      registry.register(
        makeReadAdapter('slow', async (ctx) => {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 400);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Aborted on timeout'));
              },
              { once: true }
            );
          });
          return wrapOut('slow', { late: true });
        })
      );

      const engine = createTaskEngine({ adapters: registry });

      // Flaky succeeds on attempt 2
      await engine.submitTask(makeTask('t-flaky'), [
        makeStep('t-flaky', 's1', 'flaky', {
          retryPolicy: { maxAttempts: 3, backoffMs: 5, retryableErrors: ['EXECUTION_TIMEOUT'] },
        }),
      ]);
      const ok = await engine.startTask('t-flaky');
      expect(ok.status).toBe(TaskStatus.Completed);
      expect(flakyAttempts).toBe(2);

      // Failure propagation blocks downstream step
      await engine.submitTask(makeTask('t-prop'), [
        makeStep('t-prop', 's1', 'always_fail', {
          retryPolicy: { maxAttempts: 2, backoffMs: 1, retryableErrors: ['EXECUTION_TIMEOUT'] },
        }),
        makeStep('t-prop', 's2', 'flaky', { dependencies: ['s1'] }),
      ]);
      const propRes = await engine.startTask('t-prop');
      expect(propRes.status).toBe(TaskStatus.Failed);
      const snap = await engine.getTaskStatus('t-prop');
      expect(snap.steps.find((s) => s.stepId === 's1')?.attemptCount).toBe(2);
      expect(snap.steps.find((s) => s.stepId === 's2')?.error?.code).toBe(
        ExecutionErrorCode.DEPENDENCY_NOT_COMPLETED
      );

      // Timeout enforcement
      await engine.submitTask(makeTask('t-timeout'), [
        makeStep('t-timeout', 's1', 'slow', { timeoutMs: 100 }),
      ]);
      const timeoutRes = await engine.startTask('t-timeout');
      expect(timeoutRes.status).toBe(TaskStatus.Failed);
      expect(timeoutRes.errorSummary?.code).toBe(ExecutionErrorCode.EXECUTION_TIMEOUT);
    });

    it('detects missing deps and cycles directly in validateStepDag', () => {
      const cycle = validateStepDag([
        { stepId: 'a', dependencies: ['a'], sequence: 0 },
      ]);
      expect(cycle.valid).toBe(false);
      expect(cycle.error?.code).toBe(ExecutionErrorCode.DEPENDENCY_CYCLE);
    });

    it('respects direct runScheduledDag abort signal', async () => {
      const ac = new AbortController();
      ac.abort();
      const result = await runScheduledDag({
        steps: [],
        signal: ac.signal,
        hooks: {
          executeStep: async () => ({ output: null, supportsIdempotency: true }),
        },
      });
      expect(result.completedStepIds).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Separate Database Persistence & Reload Recovery
  // ---------------------------------------------------------------------------
  describe('4. Persistence (novel_agent_exec_db v1) & Recovery', () => {
    it('isolates novel_agent_exec_db v1 from ai_novel_studio_db v3, isolates same stepId across tasks, and enforces artifact size limits', async () => {
      const registry = new AdapterRegistry();
      registry.register(makeReadAdapter('read', async () => wrapOut('read', { ok: true })));
      const engine = createTaskEngine({ adapters: registry });

      // Both tasks intentionally use stepId 's1'
      await engine.submitTask(makeTask('t-iso-1'), [makeStep('t-iso-1', 's1', 'read')]);
      await engine.submitTask(makeTask('t-iso-2'), [makeStep('t-iso-2', 's1', 'read')]);
      await engine.startTask('t-iso-1');

      const s1 = await TaskStoreService.getStep('t-iso-1', 's1');
      const s2 = await TaskStoreService.getStep('t-iso-2', 's1');
      expect(s1?.status).toBe(TaskStatus.Completed);
      expect(s2?.status).toBe(TaskStatus.Ready);

      // Oversized artifact rejected
      await expect(
        TaskStoreService.saveArtifact({
          artifactId: 'art-huge',
          taskId: 't-iso-1',
          stepId: 's1',
          artifactType: 'report',
          title: 'Too big',
          description: 'Exceeds limit',
          contentRef: 'x'.repeat(MAX_ARTIFACT_PREVIEW_BYTES + 10),
          mimeType: 'text/plain',
          sizeBytes: MAX_ARTIFACT_PREVIEW_BYTES + 10,
          checksumSha256: null,
          createdAt: Date.now(),
          verificationStatus: VerificationStatus.Completed,
          untrusted: true,
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.INVALID_TASK });

      // Verify separate DB version is 1
      const openReq = indexedDB.open(EXEC_DB_NAME);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        openReq.onsuccess = () => resolve(openReq.result);
        openReq.onerror = () => reject(openReq.error);
      });
      expect(db.version).toBe(EXEC_DB_VERSION);
      db.close();
    });

    it('recovers after simulated reload without auto-replaying uncertain sensitive writes', async () => {
      const registry = new AdapterRegistry();
      registry.register(makeReadAdapter('safe_read', async () => wrapOut('safe_read', { ok: true })));
      registry.register({
        ...makeReadAdapter('danger_write', async () => wrapOut('danger_write', { wrote: true })),
        readOnly: false,
        riskLevel: RiskLevel.High,
        parallelSafe: false,
        supportsIdempotency: false,
      });

      const now = Date.now();
      // Task 1: interrupted safe read-only step -> paused cleanly
      await TaskStoreService.createTask(
        {
          taskId: 't-rec-safe',
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          externalClientId: 'c1',
          sessionId: null,
          goal: 'Safe read',
          instructions: [],
          constraints: [],
          targetResources: [],
          requiredCapabilities: ['safe_read'],
          completionConditions: [],
          verificationRequirements: [],
          status: TaskStatus.Running,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          completedAt: null,
          cancelledAt: null,
          expiresAt: now + 60_000,
          progress: 50,
          currentStepId: 's2',
          errorSummary: null,
          resultSummary: null,
          verificationStatus: null,
        },
        [
          {
            taskId: 't-rec-safe',
            stepId: 's1',
            sequence: 0,
            capabilityId: 'safe_read',
            dependencies: [],
            status: TaskStatus.Completed,
            inputRef: {},
            outputRef: { done: true },
            attemptCount: 1,
            idempotencyKey: 'k1',
            timeoutMs: 1000,
            retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
            approvalRequirement: { required: false, riskLevel: RiskLevel.Low },
            verificationRequirement: null,
            parallelSafe: true,
            readOnly: true,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            verificationOutcome: VerificationStatus.Completed,
            error: null,
          },
          {
            taskId: 't-rec-safe',
            stepId: 's2',
            sequence: 1,
            capabilityId: 'safe_read',
            dependencies: ['s1'],
            status: TaskStatus.Running,
            inputRef: {},
            outputRef: null,
            attemptCount: 1,
            idempotencyKey: 'k2',
            timeoutMs: 1000,
            retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
            approvalRequirement: { required: false, riskLevel: RiskLevel.Low },
            verificationRequirement: null,
            parallelSafe: true,
            readOnly: true,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            verificationOutcome: null,
            error: null,
          },
        ]
      );

      // Task 2: interrupted sensitive high-risk write -> requires_manual_review, NEVER auto-replayed
      await TaskStoreService.createTask(
        {
          taskId: 't-rec-danger',
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          externalClientId: 'c1',
          sessionId: null,
          goal: 'Sensitive write',
          instructions: [],
          constraints: [],
          targetResources: [],
          requiredCapabilities: ['danger_write'],
          completionConditions: [],
          verificationRequirements: [],
          status: TaskStatus.Running,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          completedAt: null,
          cancelledAt: null,
          expiresAt: now + 60_000,
          progress: 0,
          currentStepId: 'w1',
          errorSummary: null,
          resultSummary: null,
          verificationStatus: null,
        },
        [
          {
            taskId: 't-rec-danger',
            stepId: 'w1',
            sequence: 0,
            capabilityId: 'danger_write',
            dependencies: [],
            status: TaskStatus.Running,
            inputRef: {},
            outputRef: null,
            attemptCount: 1,
            idempotencyKey: 'kw1',
            timeoutMs: 1000,
            retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
            approvalRequirement: { required: true, riskLevel: RiskLevel.High },
            verificationRequirement: null,
            parallelSafe: false,
            readOnly: false,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            verificationOutcome: null,
            error: null,
          },
        ]
      );

      // Simulate browser reload by dropping DB handle
      resetTaskStoreForTests();

      const engine = createTaskEngine({ adapters: registry });
      const report = await engine.recoverTasks();
      expect(report.inspectedCount).toBe(2);

      const safeSummary = report.recoveredTasks.find((r) => r.taskId === 't-rec-safe')!;
      expect(safeSummary.action).toBe('paused_safe_resume');
      expect(safeSummary.newStatus).toBe(TaskStatus.Paused);
      expect(safeSummary.completedSteps).toEqual(['s1']);

      const dangerSummary = report.recoveredTasks.find((r) => r.taskId === 't-rec-danger')!;
      expect(dangerSummary.action).toBe('requires_manual_review');
      expect(dangerSummary.newStatus).toBe(TaskStatus.AwaitingApproval);
      expect(dangerSummary.uncertainSensitiveSteps).toEqual(['w1']);
    });

    it('refuses deleting active tasks while allowing concurrent updates to separate tasks', async () => {
      const registry = new AdapterRegistry();
      registry.register(makeReadAdapter('read', async () => wrapOut('read', { ok: true })));
      const engine = createTaskEngine({ adapters: registry });

      await Promise.all([
        engine.submitTask(makeTask('t-c1'), [makeStep('t-c1', 's1', 'read')]),
        engine.submitTask(makeTask('t-c2'), [makeStep('t-c2', 's1', 'read')]),
      ]);

      await expect(TaskStoreService.deleteTask('t-c1')).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TRANSITION,
      });

      const list = await TaskStoreService.listTasks();
      expect(list.length).toBeGreaterThanOrEqual(2);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Pause, Resume, Cancellation & Honest Unstoppable Step Reporting
  // ---------------------------------------------------------------------------
  describe('5. Pause, Resume & Cancellation', () => {
    it('pauses before scheduling dependent steps, resumes safely, cancels cleanly, and forbids resuming cancelled tasks', async () => {
      const registry = new AdapterRegistry();
      let engineRef: ReturnType<typeof createTaskEngine>;
      const executed: string[] = [];

      registry.register(
        makeReadAdapter('step_op', async (ctx) => {
          executed.push(ctx.stepId);
          if (ctx.stepId === 's1') {
            // Request pause mid-flight (won't block current safe step; stops s2 from scheduling)
            void engineRef.pauseTask('t-prc', 'Pause after s1');
            await new Promise((r) => setTimeout(r, 20));
          }
          return wrapOut('step_op', { step: ctx.stepId });
        })
      );

      engineRef = createTaskEngine({ adapters: registry });
      await engineRef.submitTask(makeTask('t-prc'), [
        makeStep('t-prc', 's1', 'step_op'),
        makeStep('t-prc', 's2', 'step_op', { dependencies: ['s1'] }),
      ]);

      const firstRun = await engineRef.startTask('t-prc');
      expect(firstRun.status).toBe(TaskStatus.Paused);
      expect(executed).toEqual(['s1']);

      // Resume runs only pending s2, never re-executes s1
      const resumed = await engineRef.resumeTask('t-prc');
      expect(resumed.status).toBe(TaskStatus.Completed);
      expect(executed).toEqual(['s1', 's2']);

      // Cancel ready task & verify resume is rejected
      await engineRef.submitTask(makeTask('t-cancel'), [makeStep('t-cancel', 's1', 'step_op')]);
      const cancelled = await engineRef.cancelTask('t-cancel', 'User aborted');
      expect(cancelled.status).toBe(TaskStatus.Cancelled);
      expect(cancelled.abortSupported).toBe(true);
      await expect(engineRef.resumeTask('t-cancel')).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TRANSITION,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Independent Verification Engine
  // ---------------------------------------------------------------------------
  describe('6. Verification Engine', () => {
    it('distinguishes completed, partially_completed, failed, blocked_by_permission, and not_verifiable without inventing evidence', async () => {
      const now = Date.now();
      const baseTask = {
        taskId: 't-ver',
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        externalClientId: 'c1',
        sessionId: null,
        goal: 'Verify',
        instructions: [],
        constraints: [],
        targetResources: [],
        requiredCapabilities: [],
        completionConditions: [],
        verificationRequirements: [],
        status: TaskStatus.Completed,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        completedAt: now,
        cancelledAt: null,
        expiresAt: now + 60_000,
        progress: 100,
        currentStepId: null,
        errorSummary: null,
        resultSummary: null,
        verificationStatus: null,
      };
      const baseStep = {
        taskId: 't-ver',
        stepId: 's1',
        sequence: 0,
        capabilityId: 'cap',
        dependencies: [],
        status: TaskStatus.Completed,
        inputRef: {},
        outputRef: {},
        attemptCount: 1,
        idempotencyKey: 'k1',
        timeoutMs: 1000,
        retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
        approvalRequirement: { required: false, riskLevel: RiskLevel.Low },
        verificationRequirement: null,
        parallelSafe: true,
        readOnly: true,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        verificationOutcome: null,
        error: null,
      };
      const dummyCtx = {
        taskId: 't-ver',
        stepId: 's1',
        externalClientId: 'c1',
        idempotencyKey: 'k1',
        input: {},
        signal: new AbortController().signal,
        timeoutMs: 1000,
        dependencyOutputs: {},
      };

      // Missing output -> not_verifiable
      const noOut = await verifyStepExecution({
        task: baseTask,
        step: baseStep,
        adapter: undefined,
        ctx: dummyCtx,
      });
      expect(noOut.outcome).toBe(VerificationStatus.NotVerifiable);

      // Blocked by permission error -> blocked_by_permission
      const blocked = await verifyStepExecution({
        task: baseTask,
        step: baseStep,
        adapter: undefined,
        ctx: dummyCtx,
        executionError: { code: ExecutionErrorCode.PERMISSION_REQUIRED, message: 'No perm', retryable: false },
      });
      expect(blocked.outcome).toBe(VerificationStatus.BlockedByPermission);

      // Schema warning -> partially_completed
      const partial = await verifyStepExecution({
        task: baseTask,
        step: baseStep,
        adapter: undefined,
        ctx: dummyCtx,
        output: wrapOut('cap', { raw: 1 }, false),
      });
      expect(partial.outcome).toBe(VerificationStatus.PartiallyCompleted);

      // Empty task -> not_verifiable
      const emptyTaskVer = verifyTaskCompletion({
        task: baseTask,
        steps: [],
        artifacts: [],
        stepVerifications: [],
      });
      expect(emptyTaskVer.outcome).toBe(VerificationStatus.NotVerifiable);

      // Task with 1 done + 1 failed -> partially_completed
      const partialTaskVer = verifyTaskCompletion({
        task: baseTask,
        steps: [
          baseStep,
          { ...baseStep, stepId: 's2', status: TaskStatus.Failed },
        ],
        artifacts: [],
        stepVerifications: [],
      });
      expect(partialTaskVer.outcome).toBe(VerificationStatus.PartiallyCompleted);
    });
  });

  // ---------------------------------------------------------------------------
  // 7. Security, Credential Protection, Client Isolation & MCP Bridge
  // ---------------------------------------------------------------------------
  describe('7. Security, High-Risk Approval Gating & TaskMCPBridge', () => {
    it('blocks cross-client access, rejects credentials in storage/events, blocks high-risk auto-retry, and enforces approval gating', async () => {
      let writeExecutions = 0;
      const registry = new AdapterRegistry();
      registry.register({
        ...makeReadAdapter('publish_action', async () => {
          writeExecutions += 1;
          throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Timed out', { retryable: true });
        }),
        readOnly: false,
        riskLevel: RiskLevel.High,
        parallelSafe: false,
        supportsIdempotency: false,
      });

      const perms: PermissionChecker = {
        async check(req) {
          return {
            allowed: req.readOnly,
            requiresApproval: !req.readOnly,
            reason: req.readOnly ? 'ok' : 'Approval required for publish',
          };
        },
      };

      const approvalService = new ApprovalService();
      const engine = createTaskEngine({ adapters: registry, permissions: perms, approvalService, userId: 'local_user' });
      const sub = await engine.submitTask(
        makeTask('t-sec', { externalClientId: 'owner-1' }),
        [
          makeStep('t-sec', 'pub', 'publish_action', {
            approvalRequirement: { required: true, riskLevel: RiskLevel.High },
            retryPolicy: { maxAttempts: 4, backoffMs: 1, retryableErrors: ['EXECUTION_TIMEOUT'] },
          }),
        ],
        { callerClientId: 'owner-1' }
      );
      expect(sub.status).toBe(TaskStatus.AwaitingApproval);

      // Cannot start before explicit approval
      await expect(engine.startTask('t-sec', 'owner-1')).rejects.toMatchObject({
        code: ExecutionErrorCode.APPROVAL_REQUIRED,
      });

      // Caller-controlled approvePending: true bypass MUST be rejected
      await expect(
        engine.prepareTask('t-sec', { approvePending: true, callerClientId: 'owner-1' })
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.APPROVAL_REQUIRED,
      });

      // Cross-client access blocked
      await expect(engine.getTaskStatus('t-sec', 'intruder-2')).rejects.toMatchObject({
        code: ExecutionErrorCode.PERMISSION_REQUIRED,
      });

      // Independent human approval allows 1 attempt — high-risk non-idempotent step must NOT auto-retry (writeExecutions === 1, not 4!)
      const pending = await approvalService.getPendingApprovals({ taskId: 't-sec' });
      expect(pending.length).toBe(1);
      const { proof } = await approvalService.acceptApproval(
        pending[0].approvalId,
        createHumanApprovalContext('local_user')
      );
      await engine.prepareTask('t-sec', {
        callerClientId: 'owner-1',
        approvalProofs: { [pending[0].approvalId]: proof },
      });
      const out = await engine.startTask('t-sec', 'owner-1');
      expect(out.status).toBe(TaskStatus.Failed);
      expect(writeExecutions).toBe(1);

      // Credential field rejected from taskStore persistence
      await expect(
        engine.submitTask(
          makeTask('t-cred', { metadata: { apiKey: 'AIzaSyFakeKeyMustBeRejected12345' } }),
          [makeStep('t-cred', 'pub', 'publish_action')]
        )
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TASK,
      });

      // Event metadata redacts secrets
      const evt = createExecutionEvent({
        taskId: 't-sec',
        type: ExecutionEventType.TaskFailed,
        reason: 'Error with Bearer eySecretTokenValue',
        metadata: { apiToken: 'secret', note: 'ok' },
      });
      expect(evt.reason).not.toContain('eySecretTokenValue');
      expect(sanitizeEventMetadata({ authorization: 'Bearer abc' })?.authorization).toBe('[REDACTED]');

      // Prototype-pollution & oversized payload rejected
      const proto = JSON.parse('{"schemaVersion":"1.0.0","__proto__":{"polluted":true}}');
      await expect(engine.submitTask(proto, [])).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TASK,
      });
      await expect(
        engine.submitTask(makeTask('t-big', { goal: 'g'.repeat(270_000) }), [makeStep('t-big', 's1', 'publish_action')])
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.INVALID_TASK,
      });
    });

    it('enforces LocalBridge auth, read-only scope, and clientId isolation in TaskMCPBridge', async () => {
      const registry = new AdapterRegistry();
      registry.register(makeReadAdapter('read_only_op', async () => wrapOut('read_only_op', { value: 42 })));
      const engine = createTaskEngine({ adapters: registry });

      LocalBridgeService.saveConfig({
        enabled: true,
        requireExplicitApprovalForWrite: true,
        defaultScope: 'read-only',
      });
      const roSess = LocalBridgeService.createSession('RO Client', 'read-only', ['*']);
      const rwA = LocalBridgeService.createSession('RW A', 'read-write', ['*']);
      const rwB = LocalBridgeService.createSession('RW B', 'read-write', ['*']);

      // Read-only session cannot submit
      const roSubmit = await TaskMCPBridge.invoke(
        roSess.token,
        'task.submit',
        { task: makeTask('t-ro', { externalClientId: roSess.clientId }), steps: [makeStep('t-ro', 's1', 'read_only_op')] },
        engine
      );
      expect(roSubmit.success).toBe(false);
      expect(roSubmit.error?.code).toBe('PERMISSION_REQUIRED');

      // RW A submits its task
      const okSub = await TaskMCPBridge.invoke(
        rwA.token,
        'task.submit',
        { task: makeTask('t-m1', { externalClientId: rwA.clientId }), steps: [makeStep('t-m1', 's1', 'read_only_op')] },
        engine
      );
      expect(okSub.success).toBe(true);
      expect(okSub.requiresBrowserOpen).toBe(true);
      expect(okSub.executionScope).toBe('browser_local');

      // RW B cannot inspect or cancel RW A's task
      const crossStatus = await TaskMCPBridge.invoke(rwB.token, 'task.status', { taskId: 't-m1' }, engine);
      expect(crossStatus.success).toBe(false);
      expect(crossStatus.error?.code).toBe('PERMISSION_REQUIRED');

      const crossCancel = await TaskMCPBridge.invoke(rwB.token, 'task.cancel', { taskId: 't-m1' }, engine);
      expect(crossCancel.success).toBe(false);
      expect(crossCancel.error?.code).toBe('PERMISSION_REQUIRED');

      // RW A can inspect, read result/history & cancel its own task
      const ownStatus = await TaskMCPBridge.invoke(rwA.token, 'task.status', { taskId: 't-m1' }, engine);
      expect(ownStatus.success).toBe(true);
      const ownHistory = await TaskMCPBridge.invoke(rwA.token, 'task.history', { taskId: 't-m1' }, engine);
      expect(ownHistory.success).toBe(true);
      const ownCancel = await TaskMCPBridge.invoke(rwA.token, 'task.cancel', { taskId: 't-m1', reason: 'done' }, engine);
      expect(ownCancel.success).toBe(true);
      const ownResult = await TaskMCPBridge.invoke(rwA.token, 'task.result', { taskId: 't-m1' }, engine);
      expect(ownResult.success).toBe(true);

      // RW B cannot read RW A's history or result either
      const crossHistory = await TaskMCPBridge.invoke(rwB.token, 'task.history', { taskId: 't-m1' }, engine);
      expect(crossHistory.success).toBe(false);
      expect(crossHistory.error?.code).toBe('PERMISSION_REQUIRED');
      const crossResult = await TaskMCPBridge.invoke(rwB.token, 'task.result', { taskId: 't-m1' }, engine);
      expect(crossResult.success).toBe(false);
      expect(crossResult.error?.code).toBe('PERMISSION_REQUIRED');
    });

    it('refuses retrying failed tasks containing uncertain high-risk RECOVERY_REQUIRED steps without acknowledgement', async () => {
      const now = Date.now();
      await TaskStoreService.createTask(
        {
          taskId: 't-uncertain-retry',
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          externalClientId: 'owner-1',
          sessionId: null,
          goal: 'Uncertain write retry guard',
          instructions: [],
          constraints: [],
          targetResources: [],
          requiredCapabilities: ['danger_write'],
          completionConditions: [],
          verificationRequirements: [],
          status: TaskStatus.Failed,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          completedAt: null,
          cancelledAt: null,
          expiresAt: now + 60_000,
          progress: 0,
          currentStepId: null,
          errorSummary: {
            code: ExecutionErrorCode.RECOVERY_REQUIRED,
            message: 'Interrupted write requires review.',
            retryable: false,
          },
          resultSummary: null,
          verificationStatus: null,
        },
        [
          {
            taskId: 't-uncertain-retry',
            stepId: 'w1',
            sequence: 0,
            capabilityId: 'danger_write',
            dependencies: [],
            status: TaskStatus.Failed,
            inputRef: {},
            outputRef: null,
            attemptCount: 1,
            idempotencyKey: 'kw-retry',
            timeoutMs: 1000,
            retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
            approvalRequirement: { required: true, riskLevel: RiskLevel.High },
            verificationRequirement: null,
            parallelSafe: false,
            readOnly: false,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            verificationOutcome: VerificationStatus.NotVerifiable,
            error: {
              code: ExecutionErrorCode.RECOVERY_REQUIRED,
              message: 'Interrupted write requires review.',
              retryable: false,
            },
          },
        ]
      );

      const engine = createTaskEngine({ adapters: new AdapterRegistry() });
      await expect(
        engine.retryTask('t-uncertain-retry', { callerClientId: 'owner-1' })
      ).rejects.toMatchObject({
        code: ExecutionErrorCode.RECOVERY_REQUIRED,
      });

      const acked = await engine.retryTask('t-uncertain-retry', {
        callerClientId: 'owner-1',
        acknowledgeUncertainWrites: true,
      });
      expect(acked.status).toBe(TaskStatus.Ready);
    });
  });

  // ---------------------------------------------------------------------------
  // 8. Real Read-Only Local MCP Adapter Integration (Manucript DB Preserved)
  // ---------------------------------------------------------------------------
  describe('8. Existing Read-Only MCP Capabilities Integration', () => {
    it('executes real list_projects and get_project_summary via default read-only adapters without exposing write tools', async () => {
      await StorageService.ensureInitialized();
      const novel: Novel = {
        id: 'proj-p2',
        title: 'Phase 2 Novel',
        genre: 'Sci-Fi',
        language: 'English',
        tone: 'Calm',
        writingStyle: 'Clear',
        synopsis: 'Synthetic test',
        targetWordCount: 50000,
        targetChapters: 10,
        status: 'Drafting',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      };
      await StorageService.createProjectBundle({
        novel,
        bible: createEmptyStoryGuide('proj-p2'),
        characters: [],
        world: [],
        research: [],
        timeline: [],
        chapters: [],
      });

      const registry = createDefaultReadOnlyAdapterRegistry();
      expect(registry.has('list_projects')).toBe(true);
      expect(registry.has('get_project_summary')).toBe(true);
      // Mutating write tools MUST NOT be exposed without LocalBridge approval
      expect(registry.has('update_chapter')).toBe(false);
      expect(registry.has('create_project')).toBe(false);

      const engine = createTaskEngine({ adapters: registry });
      await engine.submitTask(makeTask('t-real-read'), [
        makeStep('t-real-read', 'list', 'list_projects'),
        makeStep('t-real-read', 'sum', 'get_project_summary', {
          dependencies: ['list'],
          input: { projectId: 'proj-p2' },
        }),
      ]);
      const result = await engine.startTask('t-real-read');
      expect(result.status).toBe(TaskStatus.Completed);
      expect(result.verificationStatus).toBe(VerificationStatus.Completed);
      const sumEnvelope = result.stepOutputs.sum as { trust: string; content: { title: string } };
      expect(sumEnvelope.trust).toBe('untrusted');
      expect(sumEnvelope.content.title).toBe('Phase 2 Novel');
    });
  });
});
