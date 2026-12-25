import {
  ApprovalStatus,
  ExternalTask,
  RiskLevel,
  TaskStatus,
  TaskStep,
  validateExternalTask,
  validateTaskStep,
  VerificationStatus,
} from './contracts';
import {
  AdapterRegistry,
  createDefaultReadOnlyAdapterRegistry,
  defaultFailClosedPermissionChecker,
  PermissionChecker,
} from './executionAdapters';
import {
  ExecutionError,
  ExecutionErrorCode,
  SerializedExecutionError,
  toExecutionError,
} from './executionErrors';
import { createExecutionEvent, ExecutionEvent, ExecutionEventType } from './executionEvents';
import { buildTransitionRecord, isTerminalTaskStatus } from './taskLifecycle';
import { recoverUnfinishedTasks, RecoveryReport } from './taskRecovery';
import { canAutoRetryStep, DEFAULT_MAX_CONCURRENT_STEPS, runScheduledDag, validateStepDag } from './taskScheduler';
import {
  buildIdempotencyCompoundKey,
  StepRecord,
  StoredArtifactRecord,
  TaskRecord,
  TaskStore,
  TaskStoreService,
  VerificationRecord,
} from './taskStore';
import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import {
  ApprovalService,
  CanonicalApprovalBinding,
  defaultApprovalService,
  HumanApprovalProof,
} from './approvalService';
import { verifyStepExecution, verifyTaskCompletion } from './taskVerifier';

export interface TaskEngineOptions {
  store?: TaskStore;
  adapters?: AdapterRegistry;
  permissions?: PermissionChecker;
  approvalService?: ApprovalService;
  auditLog?: AgentAuditLog;
  userId?: string;
  maxConcurrentTasks?: number;
  maxConcurrentSteps?: number;
  now?: () => number;
}

export interface SubmitTaskResult {
  accepted: boolean;
  taskId: string;
  status: TaskStatus;
  missingCapabilities: string[];
  approvalRequiredSteps: string[];
  validationErrors?: string[];
  error?: SerializedExecutionError;
}

export interface CancelTaskResult {
  taskId: string;
  status: TaskStatus;
  abortSupported: boolean;
  pendingUnstoppableSteps: string[];
  reason: string;
}

export interface TaskStatusSnapshot {
  task: TaskRecord;
  steps: StepRecord[];
  verificationStatus: VerificationStatus | null;
}

export interface TaskResultSnapshot {
  taskId: string;
  status: TaskStatus;
  verificationStatus: VerificationStatus | null;
  verification: VerificationRecord | null;
  resultSummary: Record<string, unknown> | null;
  artifacts: StoredArtifactRecord[];
  stepOutputs: Record<string, unknown>;
  errorSummary: SerializedExecutionError | null;
}

interface ActiveRunControl {
  taskId: string;
  abortController: AbortController;
  stopRequested: 'pause' | 'cancel' | 'expired' | null;
  unstoppableStepIds: Set<string>;
  promise: Promise<void>;
}

const DEFAULT_MAX_CONCURRENT_TASKS = 1;

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function computeProgress(steps: StepRecord[]): number {
  if (steps.length === 0) return 0;
  const done = steps.filter((s) => s.status === TaskStatus.Completed).length;
  return Math.round((done / steps.length) * 100);
}

export class TaskEngine {
  private readonly store: TaskStore;
  private readonly adapters: AdapterRegistry;
  private readonly permissions: PermissionChecker;
  private readonly approvalService: ApprovalService;
  private readonly auditLog: AgentAuditLog;
  private readonly userId: string;
  private readonly maxConcurrentTasks: number;
  private readonly maxConcurrentSteps: number;
  private readonly nowFn: () => number;
  private readonly activeRuns = new Map<string, ActiveRunControl>();

  constructor(options: TaskEngineOptions = {}) {
    this.store = options.store ?? TaskStoreService;
    this.adapters = options.adapters ?? createDefaultReadOnlyAdapterRegistry();
    this.permissions = options.permissions ?? defaultFailClosedPermissionChecker;
    this.approvalService = options.approvalService ?? defaultApprovalService;
    this.auditLog = options.auditLog ?? defaultAgentAuditLog;
    this.userId = options.userId ?? 'local_user';
    this.maxConcurrentTasks = Math.max(1, options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS);
    this.maxConcurrentSteps = Math.max(1, options.maxConcurrentSteps ?? DEFAULT_MAX_CONCURRENT_STEPS);
    this.nowFn = options.now ?? (() => Date.now());
  }

  private assertClientAccess(task: TaskRecord, callerClientId?: string): void {
    if (callerClientId && task.externalClientId !== callerClientId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Client "${callerClientId}" is not authorized to access task "${task.taskId}".`,
        { retryable: false }
      );
    }
  }

  private async requireTask(taskId: string, callerClientId?: string): Promise<TaskRecord> {
    const task = await this.store.getTask(taskId);
    if (!task) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Task "${taskId}" not found.`, {
        retryable: false,
      });
    }
    this.assertClientAccess(task, callerClientId);
    return task;
  }

  private async transitionTask(
    task: TaskRecord,
    to: TaskStatus,
    reason: string,
    extraPatch: Partial<TaskRecord> = {},
    options?: { explicitRetry?: boolean; eventType?: ExecutionEventType; metadata?: Record<string, unknown> }
  ): Promise<TaskRecord> {
    const now = this.nowFn();
    const record = buildTransitionRecord({
      taskId: task.taskId,
      from: task.status,
      to,
      reason,
      eventType: options?.eventType,
      metadata: options?.metadata,
      options: {
        explicitRetry: options?.explicitRetry,
        expiresAt: task.expiresAt,
        now,
      },
    });
    return this.store.commitTaskWithEvent(
      task.taskId,
      {
        ...extraPatch,
        status: to,
        updatedAt: now,
      },
      record.event
    );
  }

  /**
   * Validates and persists a submitted external task without auto-executing it.
   */
  async submitTask(
    rawTask: unknown,
    rawSteps: unknown,
    context?: { callerClientId?: string; sessionId?: string }
  ): Promise<SubmitTaskResult> {
    const now = this.nowFn();

    // 1. Strict Phase 1 contract validation
    const taskValidation = validateExternalTask(rawTask);
    if (!taskValidation.valid) {
      const msgs = taskValidation.errors.map((e) => `${e.path}: ${e.message}`);
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Invalid task contract: ${msgs[0]}`,
        { retryable: false }
      );
    }
    const taskInput = rawTask as ExternalTask;

    if (context?.callerClientId && taskInput.externalClientId !== context.callerClientId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Task externalClientId "${taskInput.externalClientId}" does not match caller "${context.callerClientId}".`,
        { retryable: false }
      );
    }

    if (taskInput.expiresAt <= now) {
      throw new ExecutionError(
        ExecutionErrorCode.TASK_EXPIRED,
        `Task "${taskInput.taskId}" is already expired.`,
        { retryable: false }
      );
    }

    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Task must include at least one valid step.',
        { retryable: false }
      );
    }

    // 2. Validate every step against Phase 1 schema & bind to parent task
    const validatedSteps: TaskStep[] = [];
    for (let i = 0; i < rawSteps.length; i++) {
      const stepRes = validateTaskStep(rawSteps[i]);
      if (!stepRes.valid) {
        const first = stepRes.errors[0];
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Invalid step[${i}] (${first.path}): ${first.message}`,
          { retryable: false }
        );
      }
      const s = rawSteps[i] as TaskStep;
      if (s.taskId !== taskInput.taskId) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Step "${s.stepId}" belongs to task "${s.taskId}", expected "${taskInput.taskId}".`,
          { retryable: false }
        );
      }
      validatedSteps.push(s);
    }

    // 3. Build StepRecords & check capability availability, input schema, and permissions
    const missingCapabilities: string[] = [];
    const approvalRequiredSteps: string[] = [];
    const stepRecords: StepRecord[] = [];
    let permExpiredError: ExecutionError | null = null;

    for (let idx = 0; idx < validatedSteps.length; idx++) {
      const s = validatedSteps[idx];
      const adapter = this.adapters.get(s.capabilityId);
      const isAvailable = adapter ? await adapter.isAvailable().catch(() => false) : false;
      if (!adapter || !isAvailable) {
        missingCapabilities.push(s.capabilityId);
      } else {
        const inputCheck = adapter.validateInput(s.input);
        if (!inputCheck.valid) {
          throw new ExecutionError(
            ExecutionErrorCode.INVALID_TASK,
            `Invalid input for step "${s.stepId}" (${s.capabilityId}): ${inputCheck.error}`,
            { retryable: false }
          );
        }
        const permReq = adapter.requiredPermission(s.input);
        const decision = await this.permissions.check({
          taskId: taskInput.taskId,
          stepId: s.stepId,
          externalClientId: taskInput.externalClientId,
          capabilityId: s.capabilityId,
          tier: permReq.tier,
          riskLevel: s.approvalRequirement.riskLevel,
          readOnly: adapter.readOnly,
          resourcePattern: permReq.resourcePattern,
        });
        if (decision.expired) {
          permExpiredError = new ExecutionError(
            ExecutionErrorCode.PERMISSION_EXPIRED,
            decision.reason || `Permission expired for step "${s.stepId}".`,
            { retryable: false }
          );
        } else if (
          s.approvalRequirement.required ||
          decision.requiresApproval ||
          !decision.allowed ||
          !adapter.readOnly ||
          s.approvalRequirement.riskLevel === RiskLevel.High ||
          s.approvalRequirement.riskLevel === RiskLevel.Critical
        ) {
          approvalRequiredSteps.push(s.stepId);
        }
      }

      stepRecords.push({
        taskId: taskInput.taskId,
        stepId: s.stepId,
        sequence: idx,
        capabilityId: s.capabilityId,
        dependencies: [...s.dependencies],
        status: TaskStatus.Created,
        inputRef: s.input,
        outputRef: null,
        attemptCount: 0,
        idempotencyKey: s.idempotencyKey,
        timeoutMs: s.timeoutMs,
        retryPolicy: {
          maxAttempts: s.retryPolicy.maxAttempts,
          backoffMs: s.retryPolicy.backoffMs,
          retryableErrors: [...s.retryPolicy.retryableErrors],
        },
        approvalRequirement: { ...s.approvalRequirement },
        verificationRequirement: s.verificationRequirement ? { ...s.verificationRequirement } : null,
        parallelSafe: Boolean(adapter?.parallelSafe && adapter?.readOnly),
        readOnly: Boolean(adapter?.readOnly),
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        verificationOutcome: null,
        error: null,
      });
    }

    // 4. Validate DAG acyclicity & dependency references
    const dagCheck = validateStepDag(stepRecords);
    if (!dagCheck.valid) {
      throw dagCheck.error!;
    }

    if (permExpiredError) {
      throw permExpiredError;
    }

    // 5. Persist task in `created` atomically (rejects duplicate taskId)
    const taskRecord: TaskRecord = {
      taskId: taskInput.taskId,
      schemaVersion: taskInput.schemaVersion,
      externalClientId: taskInput.externalClientId,
      sessionId: context?.sessionId ?? null,
      goal: taskInput.goal,
      instructions: [...taskInput.instructions],
      constraints: [...taskInput.constraints],
      targetResources: taskInput.targetResources.map((r) => ({ ...r })),
      requiredCapabilities: [...taskInput.requiredCapabilities],
      completionConditions: [...taskInput.completionConditions],
      verificationRequirements: taskInput.verificationRequirements.map((v) => ({ ...v })),
      status: TaskStatus.Created,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      expiresAt: taskInput.expiresAt,
      progress: 0,
      currentStepId: null,
      errorSummary: null,
      resultSummary: null,
      verificationStatus: null,
      metadata: taskInput.metadata ? { ...taskInput.metadata } : undefined,
    };

    await this.store.createTask(
      taskRecord,
      stepRecords,
      createExecutionEvent({
        taskId: taskRecord.taskId,
        type: ExecutionEventType.TaskCreated,
        previousState: null,
        nextState: TaskStatus.Created,
        reason: 'Task accepted and persisted for validation.',
        metadata: {
          stepCount: stepRecords.length,
          clientId: taskRecord.externalClientId,
        },
        timestamp: now,
      })
    );

    // 6. Validate transitions: created -> validating -> ready | awaiting_approval | failed
    const validated = await this.validateTask(taskRecord.taskId, context?.callerClientId);
    const uniqueMissing = Array.from(new Set(missingCapabilities));

    return {
      accepted: true,
      taskId: validated.taskId,
      status: validated.status,
      missingCapabilities: uniqueMissing,
      approvalRequiredSteps,
      error: validated.errorSummary ?? undefined,
    };
  }

  async validateTask(taskId: string, callerClientId?: string): Promise<TaskRecord> {
    let task = await this.requireTask(taskId, callerClientId);
    if (task.status === TaskStatus.Created) {
      task = await this.transitionTask(task, TaskStatus.Validating, 'Running task contract and policy validation.');
    }

    const steps = await this.store.listTaskSteps(taskId);
    const missingCaps: string[] = [];
    const approvalSteps: string[] = [];

    for (const step of steps) {
      const adapter = this.adapters.get(step.capabilityId);
      const avail = adapter ? await adapter.isAvailable().catch(() => false) : false;
      if (!adapter || !avail) {
        missingCaps.push(step.capabilityId);
        continue;
      }
      const permReq = adapter.requiredPermission(step.inputRef);
      const decision = await this.permissions.check({
        taskId: task.taskId,
        stepId: step.stepId,
        externalClientId: task.externalClientId,
        capabilityId: step.capabilityId,
        tier: permReq.tier,
        riskLevel: step.approvalRequirement.riskLevel,
        readOnly: adapter.readOnly,
        resourcePattern: permReq.resourcePattern,
      });
      if (decision.expired) {
        return this.transitionTask(task, TaskStatus.Failed, decision.reason, {
          errorSummary: {
            code: ExecutionErrorCode.PERMISSION_EXPIRED,
            message: decision.reason,
            retryable: false,
          },
        });
      }
      if (step.approvalRequirement.required || decision.requiresApproval || !decision.allowed) {
        approvalSteps.push(step.stepId);
        const approvalId = `appr-${task.taskId}-${step.stepId}`;
        const existingAppr = await this.approvalService.getApproval(approvalId);
        if (!existingAppr) {
          await this.approvalService.createApprovalRequest({
            approvalId,
            binding: {
              userId: this.userId,
              clientId: task.externalClientId,
              sessionId: task.sessionId ?? null,
              taskId: task.taskId,
              stepId: step.stepId,
              connectorId: 'local_runtime',
              capabilityId: step.capabilityId,
              action: step.capabilityId,
              resource: permReq.resourcePattern,
              input: step.inputRef,
            },
            riskLevel: step.approvalRequirement.riskLevel,
            reversible: adapter.readOnly,
            consequences: decision.reason || `Execute "${step.capabilityId}" on ${permReq.resourcePattern}.`,
            clientName: task.externalClientId,
            reason: decision.reason,
            ttlMs: Math.max(30_000, Math.min(task.expiresAt - this.nowFn(), 10 * 60 * 1000)),
          });
        }
      }
    }

    if (missingCaps.length > 0) {
      const unique = Array.from(new Set(missingCaps));
      return this.transitionTask(
        task,
        TaskStatus.Failed,
        `Required capability unavailable: ${unique.join(', ')}.`,
        {
          errorSummary: {
            code: ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
            message: `Capability unavailable: ${unique.join(', ')}`,
            retryable: false,
          },
        }
      );
    }

    if (approvalSteps.length > 0) {
      return this.transitionTask(
        task,
        TaskStatus.AwaitingApproval,
        `Explicit approval required for step(s): ${approvalSteps.join(', ')}.`,
        {
          errorSummary: {
            code: ExecutionErrorCode.APPROVAL_REQUIRED,
            message: `Approval required for step(s): ${approvalSteps.join(', ')}.`,
            retryable: false,
          },
        }
      );
    }

    for (const s of steps) {
      if (s.status === TaskStatus.Created) {
        await this.store.updateStep(taskId, s.stepId, { status: TaskStatus.Ready });
      }
    }

    return this.transitionTask(task, TaskStatus.Ready, 'Task validated and ready for execution.', {
      errorSummary: null,
    });
  }

  /**
   * Transitions an awaiting_approval task to ready ONLY when every pending approval
   * has been explicitly accepted via the independent human ApprovalService with a
   * verified, hash-bound, unforgeable HumanApprovalProof.
   * Caller-supplied `approvePending: true` is intentionally NOT accepted as authorization.
   */
  async prepareTask(
    taskId: string,
    options?: {
      /** @deprecated Ignored for security: external callers cannot self-approve tasks. */
      approvePending?: boolean;
      approvalProofs?: Record<string, HumanApprovalProof>;
      callerClientId?: string;
    }
  ): Promise<TaskRecord> {
    const task = await this.requireTask(taskId, options?.callerClientId);
    if (task.expiresAt <= this.nowFn()) {
      throw new ExecutionError(ExecutionErrorCode.TASK_EXPIRED, `Task "${taskId}" has expired.`, {
        retryable: false,
      });
    }
    if (task.status === TaskStatus.Ready) return task;
    if (task.status !== TaskStatus.AwaitingApproval) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TRANSITION,
        `Cannot prepare task "${taskId}" from status "${task.status}".`,
        { retryable: false }
      );
    }

    const now = this.nowFn();
    const refs = await this.store.listTaskApprovalRefs(taskId);
    const steps = await this.store.listTaskSteps(taskId);
    const stepById = new Map(steps.map((s) => [s.stepId, s]));

    if (refs.length === 0) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Task "${taskId}" requires explicit human approval through ApprovalService.`,
        { retryable: false }
      );
    }

    for (const ref of refs) {
      if (ref.expiresAt <= now) {
        throw new ExecutionError(
          ExecutionErrorCode.PERMISSION_EXPIRED,
          `Approval "${ref.approvalId}" has expired.`,
          { retryable: false }
        );
      }
      if (ref.status !== ApprovalStatus.Approved) {
        await this.auditLog.record({
          auditType: AgentAuditEventType.ExecutionBlocked,
          userId: this.userId,
          clientId: options?.callerClientId ?? task.externalClientId,
          taskId,
          stepId: ref.stepId,
          capabilityId: ref.action,
          decision: 'SELF_APPROVAL_BLOCKED',
          metadata: {
            approvalId: ref.approvalId,
            status: ref.status,
            callerPassedApprovePending: Boolean(options?.approvePending),
          },
        });
        throw new ExecutionError(
          ExecutionErrorCode.APPROVAL_REQUIRED,
          `Approval "${ref.approvalId}" has not been accepted by an authenticated human user. Caller-supplied approvePending flags are not accepted.`,
          { retryable: false }
        );
      }

      const step = ref.stepId ? stepById.get(ref.stepId) : undefined;
      if (!step) {
        throw new ExecutionError(
          ExecutionErrorCode.APPROVAL_REQUIRED,
          `Approval "${ref.approvalId}" references unknown step "${ref.stepId}".`,
          { retryable: false }
        );
      }

      const ext = await this.approvalService.getApproval(ref.approvalId);
      const binding: CanonicalApprovalBinding = {
        userId: ext?.userId ?? this.userId,
        clientId: task.externalClientId,
        sessionId: task.sessionId ?? null,
        taskId: task.taskId,
        stepId: step.stepId,
        connectorId: ext?.connectorId ?? 'local_runtime',
        capabilityId: step.capabilityId,
        action: step.capabilityId,
        resource: ref.resource,
        input: step.inputRef,
      };
      const proof = options?.approvalProofs?.[ref.approvalId] ?? options?.approvalProofs?.[step.stepId];
      await this.approvalService.validateApprovalForExecution(ref.approvalId, binding, proof);
    }

    for (const s of steps) {
      if (s.status === TaskStatus.Created || s.status === TaskStatus.AwaitingApproval) {
        await this.store.updateStep(taskId, s.stepId, { status: TaskStatus.Ready, error: null });
      }
    }

    return this.transitionTask(task, TaskStatus.Ready, 'Verified human approvals confirmed; task ready.', {
      errorSummary: null,
    });
  }

  async startTask(taskId: string, callerClientId?: string): Promise<TaskResultSnapshot> {
    const task = await this.requireTask(taskId, callerClientId);
    if (task.expiresAt <= this.nowFn()) {
      await this.transitionTask(task, TaskStatus.Failed, 'Task expired before starting.', {
        errorSummary: {
          code: ExecutionErrorCode.TASK_EXPIRED,
          message: `Task "${taskId}" has expired.`,
          retryable: false,
        },
      });
      throw new ExecutionError(ExecutionErrorCode.TASK_EXPIRED, `Task "${taskId}" has expired.`, {
        retryable: false,
      });
    }

    if (task.status === TaskStatus.AwaitingApproval) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Task "${taskId}" cannot start until required approvals are granted.`,
        { retryable: false }
      );
    }

    if (this.activeRuns.size >= this.maxConcurrentTasks && !this.activeRuns.has(taskId)) {
      throw new ExecutionError(
        ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
        `Maximum concurrent tasks limit (${this.maxConcurrentTasks}) reached.`,
        { retryable: true }
      );
    }

    const runningTask = await this.transitionTask(
      task,
      TaskStatus.Running,
      task.status === TaskStatus.Paused ? 'Task resumed.' : 'Task execution started.',
      {
        startedAt: task.startedAt ?? this.nowFn(),
        errorSummary: null,
      }
    );

    await this.executeTaskLoop(runningTask);
    return this.getTaskResult(taskId, callerClientId);
  }

  async pauseTask(taskId: string, reason = 'Task paused by caller.', callerClientId?: string): Promise<TaskRecord> {
    const task = await this.requireTask(taskId, callerClientId);
    const active = this.activeRuns.get(taskId);
    if (active) {
      active.stopRequested = 'pause';
      await this.store.recordTaskEvent(
        createExecutionEvent({
          taskId,
          type: ExecutionEventType.TaskPaused,
          previousState: task.status,
          nextState: TaskStatus.Paused,
          reason,
          timestamp: this.nowFn(),
        })
      );
      await active.promise.catch(() => {});
      return (await this.store.getTask(taskId))!;
    }
    return this.transitionTask(task, TaskStatus.Paused, reason);
  }

  async resumeTask(taskId: string, callerClientId?: string): Promise<TaskResultSnapshot> {
    const task = await this.requireTask(taskId, callerClientId);
    if (task.status !== TaskStatus.Paused) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TRANSITION,
        `Cannot resume task "${taskId}" from status "${task.status}".`,
        { retryable: false }
      );
    }
    if (task.expiresAt <= this.nowFn()) {
      await this.transitionTask(task, TaskStatus.Failed, 'Task expired while paused.', {
        errorSummary: {
          code: ExecutionErrorCode.TASK_EXPIRED,
          message: `Task "${taskId}" expired while paused.`,
          retryable: false,
        },
      });
      throw new ExecutionError(ExecutionErrorCode.TASK_EXPIRED, `Task "${taskId}" has expired.`, {
        retryable: false,
      });
    }

    // Revalidate capability availability and permissions before resuming
    const steps = await this.store.listTaskSteps(taskId);
    for (const s of steps) {
      if (s.status === TaskStatus.Completed || s.status === TaskStatus.Cancelled) continue;
      const adapter = this.adapters.get(s.capabilityId);
      const avail = adapter ? await adapter.isAvailable().catch(() => false) : false;
      if (!adapter || !avail) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          `Capability "${s.capabilityId}" is no longer available for resume.`,
          { retryable: false }
        );
      }
      const permReq = adapter.requiredPermission(s.inputRef);
      const decision = await this.permissions.check({
        taskId: task.taskId,
        stepId: s.stepId,
        externalClientId: task.externalClientId,
        capabilityId: s.capabilityId,
        tier: permReq.tier,
        riskLevel: s.approvalRequirement.riskLevel,
        readOnly: adapter.readOnly,
        resourcePattern: permReq.resourcePattern,
      });
      if (decision.expired) {
        throw new ExecutionError(ExecutionErrorCode.PERMISSION_EXPIRED, decision.reason, {
          retryable: false,
        });
      }
      if (!decision.allowed && !s.approvalRequirement.required) {
        throw new ExecutionError(ExecutionErrorCode.PERMISSION_REQUIRED, decision.reason, {
          retryable: false,
        });
      }
    }

    return this.startTask(taskId, callerClientId);
  }

  async cancelTask(
    taskId: string,
    reason = 'Task cancelled by caller.',
    callerClientId?: string
  ): Promise<CancelTaskResult> {
    const task = await this.requireTask(taskId, callerClientId);
    if (isTerminalTaskStatus(task.status)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TRANSITION,
        `Cannot cancel task "${taskId}" because it is already "${task.status}".`,
        { retryable: false }
      );
    }

    const active = this.activeRuns.get(taskId);
    if (active) {
      active.stopRequested = 'cancel';
      await this.store.recordTaskEvent(
        createExecutionEvent({
          taskId,
          type: ExecutionEventType.TaskCancelRequested,
          previousState: task.status,
          nextState: TaskStatus.Cancelled,
          reason,
          timestamp: this.nowFn(),
        })
      );
      active.abortController.abort();
      const unstoppable = Array.from(active.unstoppableStepIds);
      await active.promise.catch(() => {});
      const updated = (await this.store.getTask(taskId))!;
      return {
        taskId,
        status: updated.status,
        abortSupported: unstoppable.length === 0,
        pendingUnstoppableSteps: unstoppable,
        reason:
          unstoppable.length > 0
            ? `Cancellation requested; active step(s) ${unstoppable.join(', ')} did not support mid-flight abort and ran to boundary.`
            : reason,
      };
    }

    const steps = await this.store.listTaskSteps(taskId);
    for (const s of steps) {
      if (s.status !== TaskStatus.Completed && s.status !== TaskStatus.Failed) {
        await this.store.updateStep(taskId, s.stepId, { status: TaskStatus.Cancelled });
      }
    }

    const updated = await this.transitionTask(task, TaskStatus.Cancelled, reason, {
      cancelledAt: this.nowFn(),
      currentStepId: null,
    });
    return {
      taskId,
      status: updated.status,
      abortSupported: true,
      pendingUnstoppableSteps: [],
      reason,
    };
  }

  async retryTask(
    taskId: string,
    options?: { callerClientId?: string; acknowledgeUncertainWrites?: boolean }
  ): Promise<TaskRecord> {
    const task = await this.requireTask(taskId, options?.callerClientId);
    if (task.status !== TaskStatus.Failed) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TRANSITION,
        `Only failed tasks can be retried (current status: "${task.status}").`,
        { retryable: false }
      );
    }
    if (task.expiresAt <= this.nowFn()) {
      throw new ExecutionError(ExecutionErrorCode.TASK_EXPIRED, `Task "${taskId}" has expired.`, {
        retryable: false,
      });
    }

    const steps = await this.store.listTaskSteps(taskId);
    const uncertain = steps.filter(
      (s) =>
        s.error?.code === ExecutionErrorCode.RECOVERY_REQUIRED &&
        (!s.readOnly ||
          s.approvalRequirement.riskLevel === RiskLevel.High ||
          s.approvalRequirement.riskLevel === RiskLevel.Critical)
    );
    if (uncertain.length > 0 && !options?.acknowledgeUncertainWrites) {
      throw new ExecutionError(
        ExecutionErrorCode.RECOVERY_REQUIRED,
        `Refusing automatic retry for uncertain high-risk step(s): ${uncertain
          .map((s) => s.stepId)
          .join(', ')}. Pass acknowledgeUncertainWrites after manual review.`,
        { retryable: false }
      );
    }

    for (const s of steps) {
      if (s.status !== TaskStatus.Completed) {
        await this.store.updateStep(taskId, s.stepId, {
          status: TaskStatus.Ready,
          attemptCount: 0,
          error: null,
        });
      }
    }

    return this.transitionTask(
      task,
      TaskStatus.Ready,
      'Failed task explicitly reset to ready for retry.',
      { errorSummary: null },
      { explicitRetry: true }
    );
  }

  async getTaskStatus(taskId: string, callerClientId?: string): Promise<TaskStatusSnapshot> {
    const task = await this.requireTask(taskId, callerClientId);
    const steps = await this.store.listTaskSteps(taskId);
    return {
      task,
      steps,
      verificationStatus: task.verificationStatus,
    };
  }

  async getTaskResult(taskId: string, callerClientId?: string): Promise<TaskResultSnapshot> {
    const task = await this.requireTask(taskId, callerClientId);
    const steps = await this.store.listTaskSteps(taskId);
    const artifacts = await this.store.listTaskArtifacts(taskId);
    const verifications = await this.store.listTaskVerifications(taskId);
    const taskVerification = verifications.filter((v) => v.stepId === null).pop() ?? null;

    const stepOutputs: Record<string, unknown> = {};
    for (const s of steps) {
      if (s.status === TaskStatus.Completed && s.outputRef !== null) {
        stepOutputs[s.stepId] = s.outputRef;
      }
    }

    return {
      taskId: task.taskId,
      status: task.status,
      verificationStatus: task.verificationStatus,
      verification: taskVerification,
      resultSummary: task.resultSummary,
      artifacts,
      stepOutputs,
      errorSummary: task.errorSummary,
    };
  }

  async getTaskHistory(taskId: string, callerClientId?: string): Promise<ExecutionEvent[]> {
    await this.requireTask(taskId, callerClientId);
    return this.store.getTaskEvents(taskId);
  }

  async recoverTasks(): Promise<RecoveryReport> {
    return recoverUnfinishedTasks({
      store: this.store,
      adapters: this.adapters,
      permissions: this.permissions,
      now: this.nowFn(),
    });
  }

  private async executeTaskLoop(task: TaskRecord): Promise<void> {
    const abortController = new AbortController();
    const control: ActiveRunControl = {
      taskId: task.taskId,
      abortController,
      stopRequested: null,
      unstoppableStepIds: new Set(),
      promise: Promise.resolve(),
    };

    const run = (async () => {
      const steps = await this.store.listTaskSteps(task.taskId);
      const outputsByStep: Record<string, unknown> = {};
      for (const s of steps) {
        if (s.status === TaskStatus.Completed && s.outputRef !== null) {
          outputsByStep[s.stepId] = s.outputRef;
        }
      }
      const approvalRefs = await this.store.listTaskApprovalRefs(task.taskId);
      const approvalByStep = new Map(approvalRefs.map((r) => [r.stepId, r]));

      let firstError: SerializedExecutionError | null = null;
      let approvalNeeded = false;

      const dagResult = await runScheduledDag({
        steps,
        maxConcurrentSteps: this.maxConcurrentSteps,
        signal: abortController.signal,
        hooks: {
          shouldStop: () => {
            if (control.stopRequested) return control.stopRequested;
            if (task.expiresAt <= this.nowFn()) return 'expired';
            return null;
          },
          canParallelize: (step) => {
            const adapter = this.adapters.get(step.capabilityId);
            return Boolean(adapter?.parallelSafe && adapter?.readOnly);
          },
          canAutoRetry: (step, err) => {
            const adapter = this.adapters.get(step.capabilityId);
            return canAutoRetryStep(step, Boolean(adapter?.supportsIdempotency), err);
          },
          onStepBlocked: async (step, reason) => {
            await this.store.updateStep(task.taskId, step.stepId, {
              status: TaskStatus.Failed,
              error: {
                code: ExecutionErrorCode.DEPENDENCY_NOT_COMPLETED,
                message: reason,
                retryable: false,
              },
            });
            await this.store.recordTaskEvent(
              createExecutionEvent({
                taskId: task.taskId,
                stepId: step.stepId,
                type: ExecutionEventType.StepFailed,
                previousState: step.status,
                nextState: TaskStatus.Failed,
                reason,
                timestamp: this.nowFn(),
              })
            );
          },
          onStepFailed: async (step, execErr, attempt) => {
            const serialized = execErr.toJSON();
            firstError = firstError ?? serialized;
            if (execErr.code === ExecutionErrorCode.APPROVAL_REQUIRED) {
              approvalNeeded = true;
              return;
            }
            await this.store.recordIdempotency({
              compoundKey: buildIdempotencyCompoundKey(
                task.taskId,
                step.stepId,
                step.idempotencyKey
              ),
              taskId: task.taskId,
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              capabilityId: step.capabilityId,
              status: 'failed',
              recordedAt: this.nowFn(),
              updatedAt: this.nowFn(),
              resultHash: null,
            });
            await this.store.updateStep(task.taskId, step.stepId, {
              status: TaskStatus.Failed,
              attemptCount: attempt,
              error: serialized,
              verificationOutcome: VerificationStatus.Failed,
            });
            await this.store.recordTaskEvent(
              createExecutionEvent({
                taskId: task.taskId,
                stepId: step.stepId,
                type: ExecutionEventType.StepFailed,
                previousState: TaskStatus.Running,
                nextState: TaskStatus.Failed,
                reason: serialized.message,
                metadata: { code: serialized.code, attempt },
                timestamp: this.nowFn(),
              })
            );
          },
          onStepSkippedByStop: async (step, stopReason) => {
            if (stopReason === 'cancel') {
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Cancelled,
              });
            } else if (stopReason === 'pause') {
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Paused,
              });
            }
          },
          executeStep: async (step, stepSignal, attempt) => {
            const adapter = this.adapters.get(step.capabilityId);
            if (!adapter || !(await adapter.isAvailable().catch(() => false))) {
              const err = new ExecutionError(
                ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
                `Capability "${step.capabilityId}" is unavailable.`,
                { retryable: false }
              );
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Failed,
                attemptCount: attempt,
                error: err.toJSON(),
              });
              firstError = firstError ?? err.toJSON();
              throw err;
            }

            // Re-check approval & permission immediately before executing
            const permReq = adapter.requiredPermission(step.inputRef);
            const decision = await this.permissions.check({
              taskId: task.taskId,
              stepId: step.stepId,
              externalClientId: task.externalClientId,
              capabilityId: step.capabilityId,
              tier: permReq.tier,
              riskLevel: step.approvalRequirement.riskLevel,
              readOnly: adapter.readOnly,
              resourcePattern: permReq.resourcePattern,
            });
            const stepApproval = approvalByStep.get(step.stepId);
            const hasGrantedApproval =
              stepApproval &&
              stepApproval.status === ApprovalStatus.Approved &&
              stepApproval.expiresAt > this.nowFn() &&
              this.approvalService.hasIssuedHumanProof(stepApproval.approvalId);

            if (decision.expired) {
              const err = new ExecutionError(
                ExecutionErrorCode.PERMISSION_EXPIRED,
                decision.reason,
                { retryable: false }
              );
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Failed,
                attemptCount: attempt,
                error: err.toJSON(),
              });
              firstError = firstError ?? err.toJSON();
              throw err;
            }

            const approvalRequired =
              decision.requiresApproval || !decision.allowed || step.approvalRequirement.required;

            if (approvalRequired && !hasGrantedApproval) {
              approvalNeeded = true;
              const err = new ExecutionError(
                ExecutionErrorCode.APPROVAL_REQUIRED,
                decision.reason || `Approval required for step "${step.stepId}".`,
                { retryable: false }
              );
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.AwaitingApproval,
                attemptCount: attempt,
                error: err.toJSON(),
              });
              firstError = firstError ?? err.toJSON();
              throw err;
            }

            // Revalidate exact hash & single-use proof immediately before execution
            if (approvalRequired && stepApproval) {
              const extAppr = await this.approvalService.getApproval(stepApproval.approvalId);
              await this.approvalService.consumeApproval(stepApproval.approvalId, {
                userId: extAppr?.userId ?? this.userId,
                clientId: task.externalClientId,
                sessionId: task.sessionId ?? null,
                taskId: task.taskId,
                stepId: step.stepId,
                connectorId: extAppr?.connectorId ?? 'local_runtime',
                capabilityId: step.capabilityId,
                action: step.capabilityId,
                resource: stepApproval.resource,
                input: step.inputRef,
              });
              stepApproval.status = ApprovalStatus.Consumed;
            }

            // Idempotency replay protection for completed steps
            const existingIdem = await this.store.getIdempotencyRecord(
              task.taskId,
              step.stepId,
              step.idempotencyKey
            );
            if (existingIdem?.status === 'completed') {
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Completed,
                completedAt: step.completedAt ?? this.nowFn(),
              });
              return { output: outputsByStep[step.stepId] ?? null, supportsIdempotency: adapter.supportsIdempotency };
            }

            if (!adapter.supportsCancellation) {
              control.unstoppableStepIds.add(step.stepId);
            }

            await this.store.recordIdempotency({
              compoundKey: buildIdempotencyCompoundKey(task.taskId, step.stepId, step.idempotencyKey),
              taskId: task.taskId,
              stepId: step.stepId,
              idempotencyKey: step.idempotencyKey,
              capabilityId: step.capabilityId,
              status: 'in_flight',
              recordedAt: this.nowFn(),
              updatedAt: this.nowFn(),
              resultHash: null,
            });

            await this.store.updateTask(task.taskId, { currentStepId: step.stepId });
            await this.store.updateStep(task.taskId, step.stepId, {
              status: TaskStatus.Running,
              attemptCount: attempt,
              startedAt: step.startedAt ?? this.nowFn(),
              error: null,
            });
            await this.store.recordTaskEvent(
              createExecutionEvent({
                taskId: task.taskId,
                stepId: step.stepId,
                type: ExecutionEventType.StepStarted,
                previousState: TaskStatus.Ready,
                nextState: TaskStatus.Running,
                reason: `Starting step "${step.stepId}" (attempt ${attempt}).`,
                metadata: { capabilityId: step.capabilityId, attempt },
                timestamp: this.nowFn(),
              })
            );

            const dependencyOutputs: Record<string, unknown> = {};
            for (const dep of step.dependencies) {
              dependencyOutputs[dep] = outputsByStep[dep];
            }
            const ctx = {
              taskId: task.taskId,
              stepId: step.stepId,
              externalClientId: task.externalClientId,
              idempotencyKey: step.idempotencyKey,
              input: step.inputRef,
              signal: stepSignal,
              timeoutMs: step.timeoutMs,
              dependencyOutputs,
            };

            try {
              const output = await adapter.execute(ctx);
              // Do not commit ghost results if the scheduler already timed out or cancelled this step
              if (stepSignal.aborted) {
                throw new ExecutionError(
                  ExecutionErrorCode.EXECUTION_CANCELLED,
                  `Step "${step.stepId}" completed after abort/timeout and was discarded.`,
                  { retryable: false }
                );
              }
              const verification = await verifyStepExecution({
                task,
                step,
                adapter,
                ctx,
                output,
              });
              await this.store.saveVerification(verification);
              await this.store.recordTaskEvent(
                createExecutionEvent({
                  taskId: task.taskId,
                  stepId: step.stepId,
                  type: ExecutionEventType.VerificationCompleted,
                  reason: verification.explanation,
                  metadata: { outcome: verification.outcome, method: verification.method },
                  timestamp: this.nowFn(),
                })
              );

              if (hasGrantedApproval && stepApproval && stepApproval.status !== ApprovalStatus.Consumed) {
                await this.store.updateApprovalRef(stepApproval.approvalId, {
                  status: ApprovalStatus.Consumed,
                  decidedAt: this.nowFn(),
                });
                stepApproval.status = ApprovalStatus.Consumed;
              }

              const resultHash = await sha256Hex(JSON.stringify(output.raw ?? null));
              await this.store.recordIdempotency({
                compoundKey: buildIdempotencyCompoundKey(task.taskId, step.stepId, step.idempotencyKey),
                taskId: task.taskId,
                stepId: step.stepId,
                idempotencyKey: step.idempotencyKey,
                capabilityId: step.capabilityId,
                status: 'completed',
                recordedAt: this.nowFn(),
                updatedAt: this.nowFn(),
                resultHash,
              });

              outputsByStep[step.stepId] = output.envelope;
              await this.store.updateStep(task.taskId, step.stepId, {
                status: TaskStatus.Completed,
                outputRef: output.envelope,
                completedAt: this.nowFn(),
                verificationOutcome: verification.outcome,
                error: null,
              });
              const latestSteps = await this.store.listTaskSteps(task.taskId);
              await this.store.updateTask(task.taskId, {
                progress: computeProgress(latestSteps),
              });
              await this.store.recordTaskEvent(
                createExecutionEvent({
                  taskId: task.taskId,
                  stepId: step.stepId,
                  type: ExecutionEventType.StepCompleted,
                  previousState: TaskStatus.Running,
                  nextState: TaskStatus.Completed,
                  reason: `Completed step "${step.stepId}".`,
                  metadata: { verificationOutcome: verification.outcome },
                  timestamp: this.nowFn(),
                })
              );
              return { output: output.envelope, supportsIdempotency: adapter.supportsIdempotency };
            } catch (err) {
              const execErr = toExecutionError(err);
              const serialized = execErr.toJSON();
              if (execErr.code === ExecutionErrorCode.EXECUTION_CANCELLED) {
                await this.store.updateStep(task.taskId, step.stepId, {
                  status: TaskStatus.Cancelled,
                  error: serialized,
                });
              } else {
                const maxAttempts = Math.max(1, Math.min(step.retryPolicy.maxAttempts || 1, 5));
                const willRetry =
                  attempt < maxAttempts &&
                  canAutoRetryStep(step, adapter.supportsIdempotency, execErr);
                if (!willRetry) {
                  await this.store.recordIdempotency({
                    compoundKey: buildIdempotencyCompoundKey(
                      task.taskId,
                      step.stepId,
                      step.idempotencyKey
                    ),
                    taskId: task.taskId,
                    stepId: step.stepId,
                    idempotencyKey: step.idempotencyKey,
                    capabilityId: step.capabilityId,
                    status: 'failed',
                    recordedAt: this.nowFn(),
                    updatedAt: this.nowFn(),
                    resultHash: null,
                  });
                  await this.store.updateStep(task.taskId, step.stepId, {
                    status: TaskStatus.Failed,
                    attemptCount: attempt,
                    error: serialized,
                    verificationOutcome: VerificationStatus.Failed,
                  });
                  const ver = await verifyStepExecution({
                    task,
                    step,
                    adapter,
                    ctx,
                    executionError: serialized,
                  });
                  await this.store.saveVerification(ver);
                  await this.store.recordTaskEvent(
                    createExecutionEvent({
                      taskId: task.taskId,
                      stepId: step.stepId,
                      type: ExecutionEventType.StepFailed,
                      previousState: TaskStatus.Running,
                      nextState: TaskStatus.Failed,
                      reason: serialized.message,
                      metadata: { code: serialized.code, attempt },
                      timestamp: this.nowFn(),
                    })
                  );
                  firstError = firstError ?? serialized;
                }
              }
              throw execErr;
            } finally {
              control.unstoppableStepIds.delete(step.stepId);
            }
          },
        },
      });

      const currentTask = (await this.store.getTask(task.taskId))!;
      const finalSteps = await this.store.listTaskSteps(task.taskId);
      const artifacts = await this.store.listTaskArtifacts(task.taskId);
      const verifications = await this.store.listTaskVerifications(task.taskId);

      if (dagResult.stoppedReason === 'cancel') {
        await this.transitionTask(currentTask, TaskStatus.Cancelled, 'Task cancelled.', {
          cancelledAt: this.nowFn(),
          currentStepId: null,
          progress: computeProgress(finalSteps),
        });
        return;
      }

      if (dagResult.stoppedReason === 'pause') {
        await this.transitionTask(currentTask, TaskStatus.Paused, 'Task paused cleanly.', {
          currentStepId: null,
          progress: computeProgress(finalSteps),
        });
        return;
      }

      if (dagResult.stoppedReason === 'expired') {
        await this.transitionTask(currentTask, TaskStatus.Failed, 'Task expired during execution.', {
          currentStepId: null,
          progress: computeProgress(finalSteps),
          errorSummary: {
            code: ExecutionErrorCode.TASK_EXPIRED,
            message: 'Task expired during execution.',
            retryable: false,
          },
        });
        return;
      }

      if (approvalNeeded && dagResult.completedStepIds.length === 0) {
        await this.transitionTask(
          currentTask,
          TaskStatus.AwaitingApproval,
          'Execution paused pending explicit human approval.',
          {
            currentStepId: null,
            progress: computeProgress(finalSteps),
            errorSummary: firstError,
          }
        );
        return;
      }

      const taskVerification = verifyTaskCompletion({
        task: currentTask,
        steps: finalSteps,
        artifacts,
        stepVerifications: verifications,
      });
      await this.store.saveVerification(taskVerification);
      await this.store.recordTaskEvent(
        createExecutionEvent({
          taskId: task.taskId,
          type: ExecutionEventType.VerificationCompleted,
          reason: taskVerification.explanation,
          metadata: { outcome: taskVerification.outcome, method: taskVerification.method },
          timestamp: this.nowFn(),
        })
      );

      if (dagResult.failedStepIds.length > 0 || dagResult.blockedStepIds.length > 0) {
        const fallbackDagErr = Object.values(dagResult.stepErrors)[0]?.toJSON() ?? null;
        await this.transitionTask(
          currentTask,
          TaskStatus.Failed,
          `Task failed (${dagResult.failedStepIds.length} failed, ${dagResult.blockedStepIds.length} blocked).`,
          {
            currentStepId: null,
            progress: computeProgress(finalSteps),
            verificationStatus: taskVerification.outcome,
            errorSummary: firstError ?? fallbackDagErr ?? {
              code: ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
              message: 'One or more task steps failed.',
              retryable: false,
            },
            resultSummary: {
              completedStepIds: dagResult.completedStepIds,
              failedStepIds: dagResult.failedStepIds,
              blockedStepIds: dagResult.blockedStepIds,
            },
          }
        );
        return;
      }

      await this.transitionTask(currentTask, TaskStatus.Completed, 'All task steps completed.', {
        completedAt: this.nowFn(),
        currentStepId: null,
        progress: 100,
        verificationStatus: taskVerification.outcome,
        errorSummary: null,
        resultSummary: {
          completedStepIds: dagResult.completedStepIds,
          artifactCount: artifacts.length,
        },
      });
    })();

    control.promise = run;
    this.activeRuns.set(task.taskId, control);
    try {
      await run;
    } finally {
      this.activeRuns.delete(task.taskId);
    }
  }
}

export function createTaskEngine(options?: TaskEngineOptions): TaskEngine {
  return new TaskEngine(options);
}
