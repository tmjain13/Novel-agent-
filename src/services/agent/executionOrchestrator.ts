import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import { defaultApprovalService, ApprovalService } from './approvalService';
import { defaultCapabilityRegistry, CapabilityRegistry } from './capabilityRegistry';
import { ConnectorRegistry, defaultConnectorRegistry } from './connectorRegistry';
import { ConnectorStatus } from './connectorTypes';
import { CONTRACT_SCHEMA_VERSION, RiskLevel, TaskStatus, VerificationStatus } from './contracts';
import { AdapterRegistry, createDefaultReadOnlyAdapterRegistry } from './executionAdapters';
import { ExecutionError, ExecutionErrorCode, serializeExecutionError } from './executionErrors';
import { createExecutionEvent, ExecutionEvent, ExecutionEventType } from './executionEvents';
import { verifyConnectorOutcome, VerificationExpectation } from './executionVerifiers';
import { defaultPermissionEngine, PermissionEngine } from './permissionEngine';
import { CapabilityAccessMode, PermissionDecisionOutcome } from './permissionTypes';
import { validateAgainstSchema } from './schemaValidator';
import { recoverUnfinishedTasks, RecoveryReport } from './taskRecovery';
import { canAutoRetryStep, computeRetryDelayMs, validateStepDag } from './taskScheduler';
import {
  buildIdempotencyCompoundKey,
  StepRecord,
  TaskRecord,
  TaskStore,
  TaskStoreService,
  VerificationRecord,
} from './taskStore';
import { verifyTaskCompletion } from './taskVerifier';
import { formatSafeToolError } from './toolSanitizer';
import { ensureBuiltInLocalConnectorReady } from './connectorSdk';
import { ensurePhase4ConnectorsRegistered } from '../connectors/phase4Registry';
import { redactSensitiveSecrets } from '../guardian/contextGuardian';

export type LifecyclePhaseName =
  | 'Receive'
  | 'Validate'
  | 'Discover'
  | 'Plan'
  | 'Check Permissions'
  | 'Approval Gate'
  | 'Execute'
  | 'Verify'
  | 'Retry / Recover'
  | 'Final Report';

export interface CapabilityMatrixRow {
  capabilityId: string;
  operation: string;
  name: string;
  connectorId: string;
  connectorName: string;
  connectorStatus: ConnectorStatus;
  accessMode: CapabilityAccessMode;
  readWriteClass: 'Read' | 'Write' | 'Execute' | 'Observe';
  authMethod: string;
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  executionStatus: 'Executable (Local)' | 'Executable (Auth Required)' | 'Blocked (Remote Writes Disabled)' | 'Companion Required';
  verificationMethod: string;
  missingDependencies: string[];
}

export interface OrchestratedTaskInput {
  taskId?: string;
  idempotencyKey?: string;
  goal: string;
  aiHostId: string;
  connectorId: string;
  capabilityId: string;
  operation: string;
  input: Record<string, unknown>;
  userId?: string;
  approvalReference?: string | null;
  remoteWritesEnabled?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  signal?: AbortSignal;
  verificationExpectation?: VerificationExpectation;
  /** Optional executor override for tests; defaults to ConnectorRegistry live execute(). */
  executeOverride?: (signal: AbortSignal, attempt: number) => Promise<{ raw: unknown; schemaValid: boolean }>;
  onPhaseChange?: (phase: LifecyclePhaseName) => void;
}

export interface OrchestratedTaskResult {
  taskId: string;
  idempotencyKey: string;
  status: TaskStatus;
  verificationStatus: VerificationStatus;
  attempts: number;
  durationMs: number;
  phasesExecuted: LifecyclePhaseName[];
  evidenceRefs: string[];
  explanation: string;
  duplicateBlocked: boolean;
  approvalRequired: boolean;
  remoteWriteBlocked: boolean;
  errorMessage?: string;
  outputPreview?: string;
  reportMarkdown: string;
}

export interface ExecutionHistoryEntry {
  task: TaskRecord;
  steps: StepRecord[];
  verifications: VerificationRecord[];
  events: ExecutionEvent[];
  durationMs: number | null;
}

const DEFAULT_USER_ID = 'local_user';

function createTaskId(): string {
  const rand =
    typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `exec_${Date.now().toString(36)}_${rand}`;
}

function classifyAccessMode(mode: CapabilityAccessMode): 'Read' | 'Write' | 'Execute' {
  if (mode === CapabilityAccessMode.Write) return 'Write';
  if (mode === CapabilityAccessMode.Execute) return 'Execute';
  return 'Read';
}

/**
 * Generates a live, authoritative capability execution matrix directly from registered connectors.
 * Never fabricates capabilities or hides missing authentication/companion dependencies.
 */
export async function buildCapabilityExecutionMatrix(options?: {
  connectorRegistry?: ConnectorRegistry;
  capabilityRegistry?: CapabilityRegistry;
  userId?: string;
  remoteWritesEnabled?: boolean;
}): Promise<CapabilityMatrixRow[]> {
  const connReg = options?.connectorRegistry ?? defaultConnectorRegistry;
  const capReg = options?.capabilityRegistry ?? defaultCapabilityRegistry;
  const remoteWritesEnabled = options?.remoteWritesEnabled ?? false;

  if (connReg === defaultConnectorRegistry) {
    await ensureBuiltInLocalConnectorReady().catch(() => {});
    await ensurePhase4ConnectorsRegistered(connReg, options?.userId ?? DEFAULT_USER_ID).catch(() => {});
  }

  const connectors = connReg.listConnectors();
  const byConn = new Map(connectors.map((c) => [c.connectorId, c]));
  const caps = capReg.listCapabilities();

  const rows: CapabilityMatrixRow[] = [];
  for (const cap of caps) {
    const conn = byConn.get(cap.connectorId);
    const missingDependencies: string[] = [];
    const isRemoteWrite = cap.accessMode === CapabilityAccessMode.Write && !cap.connectorId.startsWith('files.');

    if (cap.requiresAuthentication && conn?.status !== ConnectorStatus.Connected) {
      missingDependencies.push('User-supplied RAM session token / OAuth');
    }
    if (cap.connectorId.startsWith('browser.') && conn?.status !== ConnectorStatus.Connected) {
      missingDependencies.push('Local Execution Companion (127.0.0.1)');
    }
    if (isRemoteWrite && !remoteWritesEnabled) {
      missingDependencies.push('ENABLE_REMOTE_WRITES=false (locked by policy)');
    }
    if (cap.requiresApproval) {
      missingDependencies.push('Explicit single-use human approval');
    }

    let executionStatus: CapabilityMatrixRow['executionStatus'] = 'Executable (Local)';
    if (isRemoteWrite && !remoteWritesEnabled) {
      executionStatus = 'Blocked (Remote Writes Disabled)';
    } else if (cap.connectorId.startsWith('browser.') && conn?.status !== ConnectorStatus.Connected) {
      executionStatus = 'Companion Required';
    } else if (cap.requiresAuthentication && conn?.status !== ConnectorStatus.Connected) {
      executionStatus = 'Executable (Auth Required)';
    }

    const authMethod = !cap.requiresAuthentication
      ? 'None (Local-First)'
      : cap.connectorId.startsWith('browser.')
        ? 'Loopback Pairing Token'
        : cap.connectorId.startsWith('github.')
          ? 'RAM-only GitHub PAT'
          : cap.connectorId.startsWith('cloudflare.')
            ? 'RAM-only Cloudflare API Token'
            : 'RAM-only Bearer / API Key';

    rows.push({
      capabilityId: cap.id,
      operation: cap.operation,
      name: cap.name,
      connectorId: cap.connectorId,
      connectorName: conn?.name ?? cap.provider,
      connectorStatus: conn?.status ?? ConnectorStatus.Disconnected,
      accessMode: cap.accessMode,
      readWriteClass: classifyAccessMode(cap.accessMode),
      authMethod,
      requiresApproval: cap.requiresApproval,
      riskLevel: cap.riskLevel,
      executionStatus,
      verificationMethod: cap.verificationMethod,
      missingDependencies,
    });
  }

  return rows.sort((a, b) => a.connectorId.localeCompare(b.connectorId) || a.capabilityId.localeCompare(b.capabilityId));
}

function redactPayloadPreview(raw: unknown): string {
  try {
    const str = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
    return redactSensitiveSecrets(str).slice(0, 1200);
  } catch {
    return '[unserializable payload]';
  }
}

export function buildRedactedExecutionReport(entry: ExecutionHistoryEntry): string {
  const { task, steps, verifications, events, durationMs } = entry;
  const lastVerify = verifications[verifications.length - 1];
  const lines = [
    `# Execution Report — ${task.taskId}`,
    `Goal: ${redactSensitiveSecrets(task.goal)}`,
    `AI Host: ${task.externalClientId}`,
    `Status: ${task.status} | Verification: ${task.verificationStatus ?? VerificationStatus.NotVerifiable}`,
    `Duration: ${durationMs !== null ? `${durationMs} ms` : 'N/A'}`,
    `Capabilities: ${task.requiredCapabilities.join(', ') || 'none'}`,
    `Created: ${new Date(task.createdAt).toISOString()}`,
    '',
    '## Steps',
    ...steps.map(
      (s) =>
        `- ${s.stepId} [${s.capabilityId}] status=${s.status} attempts=${s.attemptCount}${
          s.error ? ` error=${s.error.code}: ${redactSensitiveSecrets(s.error.message)}` : ''
        }`
    ),
    '',
    '## Verification Evidence',
    lastVerify
      ? `- Outcome: ${lastVerify.outcome} (${lastVerify.method})\n- Explanation: ${redactSensitiveSecrets(lastVerify.explanation)}\n- Evidence: ${lastVerify.evidenceRefs.map(redactSensitiveSecrets).join(', ') || 'none'}`
      : '- No verification record captured.',
    '',
    '## Audit Events',
    ...events.slice(-8).map((ev) => `- ${ev.type} (${ev.previousState ?? 'none'} -> ${ev.nextState}): ${redactSensitiveSecrets(ev.reason)}`),
  ];
  return redactSensitiveSecrets(lines.join('\n'));
}

async function runWithTimeoutAndAbort<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outerSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal?.aborted) {
    throw new ExecutionError(ExecutionErrorCode.EXECUTION_CANCELLED, 'Task cancelled before execution.', {
      retryable: false,
    });
  }
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new ExecutionError(
              ExecutionErrorCode.EXECUTION_TIMEOUT,
              `Step timed out after ${timeoutMs}ms.`,
              { retryable: true }
            )
          );
        }, Math.max(25, timeoutMs));
      }),
    ]);
  } catch (err) {
    if (outerSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw new ExecutionError(ExecutionErrorCode.EXECUTION_CANCELLED, 'Task cancelled by user or host.', {
        retryable: false,
      });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new ExecutionError(ExecutionErrorCode.EXECUTION_CANCELLED, 'Retry cancelled by user.', {
          retryable: false,
        })
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Unified 10-stage deterministic execution orchestrator built directly on top of
 * existing TaskStoreService, PermissionEngine, ApprovalService, AuditLog, and ConnectorRegistry.
 */
export class ExecutionOrchestrator {
  private readonly store: TaskStore;
  private readonly permissions: PermissionEngine;
  private readonly approvals: ApprovalService;
  private readonly audit: AgentAuditLog;
  private readonly connectors: ConnectorRegistry;
  private readonly capabilities: CapabilityRegistry;
  private readonly adapters: AdapterRegistry;
  private readonly now: () => number;

  constructor(deps?: {
    store?: TaskStore;
    permissions?: PermissionEngine;
    approvals?: ApprovalService;
    audit?: AgentAuditLog;
    connectors?: ConnectorRegistry;
    capabilities?: CapabilityRegistry;
    adapters?: AdapterRegistry;
    now?: () => number;
  }) {
    this.store = deps?.store ?? TaskStoreService;
    this.permissions = deps?.permissions ?? defaultPermissionEngine;
    this.approvals = deps?.approvals ?? defaultApprovalService;
    this.audit = deps?.audit ?? defaultAgentAuditLog;
    this.connectors = deps?.connectors ?? defaultConnectorRegistry;
    this.capabilities = deps?.capabilities ?? defaultCapabilityRegistry;
    this.adapters = deps?.adapters ?? createDefaultReadOnlyAdapterRegistry();
    this.now = deps?.now ?? (() => Date.now());
  }

  async executeTask(input: OrchestratedTaskInput): Promise<OrchestratedTaskResult> {
    const startMs = this.now();
    const userId = input.userId ?? DEFAULT_USER_ID;
    const taskId = input.taskId ?? createTaskId();
    const idempotencyKey = input.idempotencyKey ?? `idem_${input.capabilityId}_${taskId}`;
    const stepId = 'step_1';
    const phasesExecuted: LifecyclePhaseName[] = [];
    const emitPhase = (p: LifecyclePhaseName) => {
      phasesExecuted.push(p);
      input.onPhaseChange?.(p);
    };

    // 1. Receive
    emitPhase('Receive');

    // Check duplicate idempotency record in persistent store (prevents duplicate execution)
    const existingIdem = await this.store.getIdempotencyRecord(taskId, stepId, idempotencyKey).catch(() => null);
    if (existingIdem && (existingIdem.status === 'completed' || existingIdem.status === 'in_flight')) {
      return {
        taskId,
        idempotencyKey,
        status: existingIdem.status === 'completed' ? TaskStatus.Completed : TaskStatus.Running,
        verificationStatus: existingIdem.status === 'completed' ? VerificationStatus.Completed : VerificationStatus.NotVerifiable,
        attempts: 0,
        durationMs: this.now() - startMs,
        phasesExecuted,
        evidenceRefs: [`idempotency:${idempotencyKey}`],
        explanation: `Duplicate execution blocked by idempotency key (${existingIdem.status}).`,
        duplicateBlocked: true,
        approvalRequired: false,
        remoteWriteBlocked: false,
        reportMarkdown: `# Execution Blocked (Duplicate)\nIdempotency key \`${idempotencyKey}\` is already ${existingIdem.status}.`,
      };
    }

    // 2. Validate
    emitPhase('Validate');
    if (!input.goal?.trim()) {
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Task goal is required.', { retryable: false });
    }

    // 3. Discover capabilities
    emitPhase('Discover');
    if (this.connectors === defaultConnectorRegistry) {
      await ensureBuiltInLocalConnectorReady().catch(() => {});
      await ensurePhase4ConnectorsRegistered(this.connectors, userId).catch(() => {});
    }

    const capDesc = this.capabilities.getCapability(input.capabilityId);
    if (!capDesc) {
      return await this.persistFailureAndReturn({
        taskId,
        idempotencyKey,
        stepId,
        input,
        userId,
        startMs,
        phasesExecuted,
        code: ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        message: `Capability "${input.capabilityId}" is not registered.`,
        readOnly: true,
        riskLevel: RiskLevel.Low,
      });
    }

    const schemaCheck = validateAgainstSchema(input.input ?? {}, capDesc.inputSchema, { strict: true });
    if (!schemaCheck.valid) {
      const details = schemaCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ');
      return await this.persistFailureAndReturn({
        taskId,
        idempotencyKey,
        stepId,
        input,
        userId,
        startMs,
        phasesExecuted,
        code: ExecutionErrorCode.INVALID_TASK,
        message: `Invalid input for "${input.capabilityId}": ${details}`,
        readOnly: capDesc.accessMode === CapabilityAccessMode.Read,
        riskLevel: capDesc.riskLevel,
      });
    }

    // 4. Plan (validate DAG even for single/multi-step plans)
    emitPhase('Plan');
    const isReadOnly = capDesc.accessMode === CapabilityAccessMode.Read;
    const isRemoteWrite = capDesc.accessMode === CapabilityAccessMode.Write && !capDesc.connectorId.startsWith('files.');
    const remoteWritesEnabled = input.remoteWritesEnabled ?? false;
    const timeoutMs = input.timeoutMs ?? capDesc.timeoutMs ?? 15_000;
    const maxAttempts = isReadOnly ? Math.max(1, Math.min(input.maxAttempts ?? capDesc.retryPolicy.maxAttempts ?? 2, 4)) : 1;
    const backoffMs = Math.min(input.backoffMs ?? capDesc.retryPolicy.backoffMs ?? 200, 5_000);

    const stepRecord: StepRecord = {
      stepId,
      taskId,
      sequence: 1,
      capabilityId: capDesc.id,
      dependencies: [],
      status: TaskStatus.Ready,
      inputRef: input.input ?? {},
      outputRef: null,
      attemptCount: 0,
      idempotencyKey,
      timeoutMs,
      retryPolicy: {
        maxAttempts,
        backoffMs,
        retryableErrors: capDesc.retryPolicy.retryableErrors,
      },
      approvalRequirement: {
        required: capDesc.requiresApproval || !isReadOnly,
        riskLevel: capDesc.riskLevel,
        reason: capDesc.requiresApproval ? 'Capability requires explicit human approval.' : undefined,
      },
      verificationRequirement: {
        method: capDesc.verificationMethod,
        expectedCondition: 'Connector-specific independent verification must pass.',
        required: true,
      },
      parallelSafe: isReadOnly,
      readOnly: isReadOnly,
      startedAt: null,
      completedAt: null,
      updatedAt: startMs,
      verificationOutcome: null,
      error: null,
    };

    const dagCheck = validateStepDag([stepRecord]);
    if (!dagCheck.valid) {
      throw dagCheck.error ?? new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Invalid execution plan.', { retryable: false });
    }

    const taskRecord: TaskRecord = {
      taskId,
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      externalClientId: input.aiHostId || 'standalone_assistant_ui',
      sessionId: null,
      goal: redactSensitiveSecrets(input.goal.trim()),
      instructions: [redactSensitiveSecrets(input.goal.trim())],
      constraints: ['ENABLE_REMOTE_WRITES=false', 'Never persist secrets'],
      targetResources: [{ kind: 'connector', id: input.connectorId, label: capDesc.id }],
      requiredCapabilities: [capDesc.id],
      completionConditions: ['Verified connector outcome recorded'],
      verificationRequirements: [stepRecord.verificationRequirement!],
      status: TaskStatus.Validating,
      createdAt: startMs,
      updatedAt: startMs,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      expiresAt: startMs + 60 * 60 * 1000,
      progress: 20,
      currentStepId: stepId,
      errorSummary: null,
      resultSummary: null,
      verificationStatus: null,
      metadata: {
        connectorId: input.connectorId,
        operation: input.operation,
        idempotencyKey,
      },
    };

    await this.store.createTask(
      taskRecord,
      [stepRecord],
      createExecutionEvent({
        taskId,
        type: ExecutionEventType.TaskCreated,
        previousState: null,
        nextState: TaskStatus.Validating,
        reason: `Plan created for ${capDesc.id} (${maxAttempts} max attempts).`,
        timestamp: startMs,
      })
    );

    // 5. Check Permissions (strict fail-closed)
    emitPhase('Check Permissions');
    if (isRemoteWrite && !remoteWritesEnabled) {
      const err = serializeExecutionError(
        new ExecutionError(
          ExecutionErrorCode.PERMISSION_REQUIRED,
          `Remote write "${capDesc.id}" is blocked by policy (ENABLE_REMOTE_WRITES=false).`,
          { retryable: false }
        )
      );
      await this.store.updateStep(taskId, stepId, { status: TaskStatus.Failed, error: err, updatedAt: this.now() });
      await this.store.commitTaskWithEvent(
        taskId,
        {
          status: TaskStatus.Failed,
          verificationStatus: VerificationStatus.BlockedByPermission,
          errorSummary: err,
          updatedAt: this.now(),
        },
        createExecutionEvent({
          taskId,
          stepId,
          type: ExecutionEventType.TaskFailed,
          previousState: TaskStatus.Validating,
          nextState: TaskStatus.Failed,
          reason: err.message,
          timestamp: this.now(),
        })
      );
      await this.audit.record({
        auditType: AgentAuditEventType.PermissionDenied,
        userId,
        clientId: taskRecord.externalClientId,
        connectorId: input.connectorId,
        capabilityId: capDesc.id,
        decision: 'blocked_remote_writes_disabled',
        metadata: { taskId },
      });
      return {
        taskId,
        idempotencyKey,
        status: TaskStatus.Failed,
        verificationStatus: VerificationStatus.BlockedByPermission,
        attempts: 0,
        durationMs: this.now() - startMs,
        phasesExecuted,
        evidenceRefs: ['policy:ENABLE_REMOTE_WRITES=false'],
        explanation: err.message,
        duplicateBlocked: false,
        approvalRequired: true,
        remoteWriteBlocked: true,
        errorMessage: err.message,
        reportMarkdown: buildRedactedExecutionReport({
          task: (await this.store.getTask(taskId)) ?? taskRecord,
          steps: await this.store.listTaskSteps(taskId),
          verifications: [],
          events: await this.store.getTaskEvents(taskId),
          durationMs: this.now() - startMs,
        }),
      };
    }

    const permEval = await this.permissions.evaluatePermission({
      userId,
      clientId: taskRecord.externalClientId,
      connectorId: input.connectorId,
      capabilityId: capDesc.id,
      action: input.operation,
      accessMode: capDesc.accessMode,
      resource: `${input.connectorId}:${input.operation}`,
      requestedRiskLevel: capDesc.riskLevel,
      reversible: capDesc.reversible,
      approvalReference: input.approvalReference ?? null,
    });

    // 6. Approval Gate
    emitPhase('Approval Gate');
    const needsHumanApproval =
      permEval.decision === PermissionDecisionOutcome.ApprovalRequired ||
      ((capDesc.requiresApproval || !isReadOnly) && !input.approvalReference);

    if (needsHumanApproval) {
      await this.approvals.createApprovalRequest({
        binding: {
          userId,
          clientId: taskRecord.externalClientId,
          sessionId: null,
          taskId,
          stepId,
          connectorId: input.connectorId,
          capabilityId: capDesc.id,
          action: input.operation,
          resource: `${input.connectorId}:${input.operation}`,
          input: input.input ?? {},
        },
        riskLevel: capDesc.riskLevel,
        reversible: capDesc.reversible,
        consequences: `${capDesc.name} requires explicit human approval before executing.`,
        clientName: taskRecord.externalClientId,
        reason: permEval.reason,
      });

      await this.store.commitTaskWithEvent(
        taskId,
        {
          status: TaskStatus.AwaitingApproval,
          verificationStatus: VerificationStatus.BlockedByPermission,
          updatedAt: this.now(),
        },
        createExecutionEvent({
          taskId,
          stepId,
          type: ExecutionEventType.TaskPaused,
          previousState: TaskStatus.Validating,
          nextState: TaskStatus.AwaitingApproval,
          reason: permEval.reason,
          timestamp: this.now(),
        })
      );

      return {
        taskId,
        idempotencyKey,
        status: TaskStatus.AwaitingApproval,
        verificationStatus: VerificationStatus.BlockedByPermission,
        attempts: 0,
        durationMs: this.now() - startMs,
        phasesExecuted,
        evidenceRefs: [`perm:${permEval.decision}`],
        explanation: permEval.reason,
        duplicateBlocked: false,
        approvalRequired: true,
        remoteWriteBlocked: false,
        reportMarkdown: buildRedactedExecutionReport({
          task: (await this.store.getTask(taskId)) ?? taskRecord,
          steps: await this.store.listTaskSteps(taskId),
          verifications: [],
          events: await this.store.getTaskEvents(taskId),
          durationMs: this.now() - startMs,
        }),
      };
    }

    if (permEval.decision === PermissionDecisionOutcome.Deny) {
      const err = serializeExecutionError(
        new ExecutionError(ExecutionErrorCode.PERMISSION_REQUIRED, permEval.reason, { retryable: false })
      );
      await this.store.updateStep(taskId, stepId, { status: TaskStatus.Failed, error: err, updatedAt: this.now() });
      await this.store.commitTaskWithEvent(
        taskId,
        {
          status: TaskStatus.Failed,
          verificationStatus: VerificationStatus.BlockedByPermission,
          errorSummary: err,
          updatedAt: this.now(),
        },
        createExecutionEvent({
          taskId,
          stepId,
          type: ExecutionEventType.TaskFailed,
          previousState: TaskStatus.Validating,
          nextState: TaskStatus.Failed,
          reason: err.message,
          timestamp: this.now(),
        })
      );
      return {
        taskId,
        idempotencyKey,
        status: TaskStatus.Failed,
        verificationStatus: VerificationStatus.BlockedByPermission,
        attempts: 0,
        durationMs: this.now() - startMs,
        phasesExecuted,
        evidenceRefs: ['perm:deny'],
        explanation: permEval.reason,
        duplicateBlocked: false,
        approvalRequired: false,
        remoteWriteBlocked: false,
        errorMessage: permEval.reason,
        reportMarkdown: buildRedactedExecutionReport({
          task: (await this.store.getTask(taskId)) ?? taskRecord,
          steps: await this.store.listTaskSteps(taskId),
          verifications: [],
          events: await this.store.getTaskEvents(taskId),
          durationMs: this.now() - startMs,
        }),
      };
    }

    // 7. Execute (with safe exponential-backoff retry ONLY for transient read-only errors)
    emitPhase('Execute');
    const compoundIdemKey = buildIdempotencyCompoundKey(taskId, stepId, idempotencyKey);
    await this.store.recordIdempotency({
      compoundKey: compoundIdemKey,
      taskId,
      stepId,
      idempotencyKey,
      capabilityId: capDesc.id,
      status: 'in_flight',
      recordedAt: this.now(),
      updatedAt: this.now(),
      resultHash: null,
    });
    await this.store.commitTaskWithEvent(
      taskId,
      { status: TaskStatus.Running, startedAt: this.now(), progress: 50, updatedAt: this.now() },
      createExecutionEvent({
        taskId,
        stepId,
        type: ExecutionEventType.TaskStarted,
        previousState: TaskStatus.Validating,
        nextState: TaskStatus.Running,
        reason: `Executing ${capDesc.id}.`,
        timestamp: this.now(),
      })
    );

    let attempts = 0;
    let rawOutput: unknown = null;
    let lastError: unknown = null;

    while (attempts < maxAttempts) {
      attempts += 1;
      await this.store.updateStep(taskId, stepId, {
        status: TaskStatus.Running,
        attemptCount: attempts,
        startedAt: this.now(),
        updatedAt: this.now(),
      });

      try {
        const res = await runWithTimeoutAndAbort(
          async (stepSignal) => {
            if (input.executeOverride) {
              return input.executeOverride(stepSignal, attempts);
            }
            const connector = this.connectors.getConnector(input.connectorId);
            if (!connector) {
              throw new ExecutionError(
                ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
                `Connector "${input.connectorId}" is not registered.`,
                { retryable: false }
              );
            }
            const out = await connector.execute({
              taskId,
              stepId,
              userId,
              clientId: taskRecord.externalClientId,
              sessionId: null,
              capabilityId: capDesc.id,
              operation: input.operation,
              resource: `${input.connectorId}:${input.operation}`,
              input: input.input ?? {},
              permissionDecision: permEval,
              approvalId: input.approvalReference ?? null,
              signal: stepSignal,
              timeoutMs,
              idempotencyKey,
            });
            return { raw: out.raw, schemaValid: out.schemaValid };
          },
          timeoutMs,
          input.signal
        );
        rawOutput = res.raw;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const canRetry = attempts < maxAttempts && canAutoRetryStep(stepRecord, capDesc.idempotent, err);
        if (!canRetry) break;
        emitPhase('Retry / Recover');
        const delayMs = computeRetryDelayMs(attempts, backoffMs);
        await sleepAbortable(delayMs, input.signal).catch((cancelErr) => {
          lastError = cancelErr;
        });
        if (lastError instanceof ExecutionError && lastError.code === ExecutionErrorCode.EXECUTION_CANCELLED) {
          break;
        }
      }
    }

    if (lastError !== null) {
      const serialized = serializeExecutionError(lastError);
      const cancelled = serialized.code === ExecutionErrorCode.EXECUTION_CANCELLED;
      const finalStatus = cancelled ? TaskStatus.Cancelled : TaskStatus.Failed;
      await this.store.recordIdempotency({
        compoundKey: compoundIdemKey,
        taskId,
        stepId,
        idempotencyKey,
        capabilityId: capDesc.id,
        status: 'failed',
        recordedAt: startMs,
        updatedAt: this.now(),
        resultHash: null,
      });
      await this.store.updateStep(taskId, stepId, {
        status: finalStatus,
        attemptCount: attempts,
        error: serialized,
        updatedAt: this.now(),
      });
      await this.store.commitTaskWithEvent(
        taskId,
        {
          status: finalStatus,
          verificationStatus: VerificationStatus.Failed,
          errorSummary: serialized,
          completedAt: this.now(),
          cancelledAt: cancelled ? this.now() : null,
          updatedAt: this.now(),
        },
        createExecutionEvent({
          taskId,
          stepId,
          type: cancelled ? ExecutionEventType.TaskCancelled : ExecutionEventType.TaskFailed,
          previousState: TaskStatus.Running,
          nextState: finalStatus,
          reason: formatSafeToolError(serialized.message),
          timestamp: this.now(),
        })
      );
      await this.audit.record({
        auditType: AgentAuditEventType.CapabilityExecuted,
        userId,
        clientId: taskRecord.externalClientId,
        connectorId: input.connectorId,
        capabilityId: capDesc.id,
        decision: cancelled ? 'cancelled' : 'failed',
        metadata: { taskId, attempts, errorCode: serialized.code },
      });

      const entry: ExecutionHistoryEntry = {
        task: (await this.store.getTask(taskId)) ?? taskRecord,
        steps: await this.store.listTaskSteps(taskId),
        verifications: await this.store.listTaskVerifications(taskId),
        events: await this.store.getTaskEvents(taskId),
        durationMs: this.now() - startMs,
      };
      return {
        taskId,
        idempotencyKey,
        status: finalStatus,
        verificationStatus: VerificationStatus.Failed,
        attempts,
        durationMs: entry.durationMs ?? 0,
        phasesExecuted,
        evidenceRefs: [`error:${serialized.code}`],
        explanation: serialized.message,
        duplicateBlocked: false,
        approvalRequired: false,
        remoteWriteBlocked: false,
        errorMessage: serialized.message,
        reportMarkdown: buildRedactedExecutionReport(entry),
      };
    }

    // 8. Verify (connector-specific independent evidence verification)
    emitPhase('Verify');
    const stepVerify = verifyConnectorOutcome(
      input.connectorId,
      input.operation,
      rawOutput,
      input.verificationExpectation
    );
    const verRec: VerificationRecord = {
      verificationId: `ver_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      taskId,
      stepId,
      outcome: stepVerify.outcome,
      method: stepVerify.method,
      evidenceRefs: stepVerify.evidenceRefs,
      checkedAt: this.now(),
      explanation: stepVerify.explanation,
    };
    await this.store.saveVerification(verRec);

    const verifiedOk = stepVerify.outcome === VerificationStatus.Completed;
    const finalStatus = verifiedOk ? TaskStatus.Completed : TaskStatus.Failed;

    await this.store.recordIdempotency({
      compoundKey: compoundIdemKey,
      taskId,
      stepId,
      idempotencyKey,
      capabilityId: capDesc.id,
      status: verifiedOk ? 'completed' : 'uncertain',
      recordedAt: startMs,
      updatedAt: this.now(),
      resultHash: null,
    });
    await this.store.updateStep(taskId, stepId, {
      status: finalStatus,
      attemptCount: attempts,
      completedAt: this.now(),
      updatedAt: this.now(),
      outputRef: { preview: redactPayloadPreview(rawOutput) },
      verificationOutcome: stepVerify.outcome,
      error: verifiedOk
        ? null
        : {
            code: ExecutionErrorCode.VERIFICATION_FAILED,
            message: stepVerify.explanation,
            retryable: false,
          },
    });

    const overallVerify = verifyTaskCompletion({
      task: (await this.store.getTask(taskId)) ?? taskRecord,
      steps: await this.store.listTaskSteps(taskId),
      artifacts: await this.store.listTaskArtifacts(taskId),
      stepVerifications: [verRec],
    });
    await this.store.saveVerification(overallVerify);

    // 10. Final Report
    emitPhase('Final Report');
    const endMs = this.now();
    await this.store.commitTaskWithEvent(
      taskId,
      {
        status: finalStatus,
        verificationStatus: stepVerify.outcome,
        progress: verifiedOk ? 100 : 80,
        completedAt: endMs,
        updatedAt: endMs,
        resultSummary: {
          connectorId: input.connectorId,
          operation: input.operation,
          attempts,
          verificationMethod: stepVerify.method,
          evidenceRefs: stepVerify.evidenceRefs,
        },
        errorSummary: verifiedOk
          ? null
          : {
              code: ExecutionErrorCode.VERIFICATION_FAILED,
              message: stepVerify.explanation,
              retryable: false,
            },
      },
      createExecutionEvent({
        taskId,
        stepId,
        type: verifiedOk ? ExecutionEventType.TaskCompleted : ExecutionEventType.TaskFailed,
        previousState: TaskStatus.Running,
        nextState: finalStatus,
        reason: stepVerify.explanation,
        timestamp: endMs,
      })
    );

    await this.audit.record({
      auditType: AgentAuditEventType.CapabilityExecuted,
      userId,
      clientId: taskRecord.externalClientId,
      connectorId: input.connectorId,
      capabilityId: capDesc.id,
      decision: verifiedOk ? 'verified' : 'verification_failed',
      metadata: { taskId, attempts, verificationOutcome: stepVerify.outcome },
    });

    const entry: ExecutionHistoryEntry = {
      task: (await this.store.getTask(taskId)) ?? taskRecord,
      steps: await this.store.listTaskSteps(taskId),
      verifications: await this.store.listTaskVerifications(taskId),
      events: await this.store.getTaskEvents(taskId),
      durationMs: endMs - startMs,
    };

    return {
      taskId,
      idempotencyKey,
      status: finalStatus,
      verificationStatus: stepVerify.outcome,
      attempts,
      durationMs: endMs - startMs,
      phasesExecuted,
      evidenceRefs: stepVerify.evidenceRefs,
      explanation: stepVerify.explanation,
      duplicateBlocked: false,
      approvalRequired: false,
      remoteWriteBlocked: false,
      outputPreview: redactPayloadPreview(rawOutput),
      reportMarkdown: buildRedactedExecutionReport(entry),
    };
  }

  private async persistFailureAndReturn(params: {
    taskId: string;
    idempotencyKey: string;
    stepId: string;
    input: OrchestratedTaskInput;
    userId: string;
    startMs: number;
    phasesExecuted: LifecyclePhaseName[];
    code: ExecutionErrorCode;
    message: string;
    readOnly: boolean;
    riskLevel: RiskLevel;
  }): Promise<OrchestratedTaskResult> {
    const safeMsg = redactSensitiveSecrets(params.message);
    const err = serializeExecutionError(new ExecutionError(params.code, safeMsg, { retryable: false }));
    const now = this.now();
    await this.store.createTask(
      {
        taskId: params.taskId,
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        externalClientId: params.input.aiHostId || 'standalone_assistant_ui',
        sessionId: null,
        goal: redactSensitiveSecrets(params.input.goal),
        instructions: [],
        constraints: ['ENABLE_REMOTE_WRITES=false'],
        targetResources: [{ kind: 'connector', id: params.input.connectorId }],
        requiredCapabilities: [params.input.capabilityId],
        completionConditions: [],
        verificationRequirements: [],
        status: TaskStatus.Failed,
        createdAt: params.startMs,
        updatedAt: now,
        startedAt: null,
        completedAt: now,
        cancelledAt: null,
        expiresAt: now + 60 * 60 * 1000,
        progress: 0,
        currentStepId: null,
        errorSummary: err,
        resultSummary: null,
        verificationStatus: VerificationStatus.Failed,
      },
      [
        {
          stepId: params.stepId,
          taskId: params.taskId,
          sequence: 1,
          capabilityId: params.input.capabilityId,
          dependencies: [],
          status: TaskStatus.Failed,
          inputRef: {},
          outputRef: null,
          attemptCount: 0,
          idempotencyKey: params.idempotencyKey,
          timeoutMs: 15_000,
          retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
          approvalRequirement: { required: !params.readOnly, riskLevel: params.riskLevel },
          verificationRequirement: null,
          parallelSafe: params.readOnly,
          readOnly: params.readOnly,
          startedAt: null,
          completedAt: now,
          updatedAt: now,
          verificationOutcome: VerificationStatus.Failed,
          error: err,
        },
      ],
      createExecutionEvent({
        taskId: params.taskId,
        stepId: params.stepId,
        type: ExecutionEventType.TaskFailed,
        previousState: null,
        nextState: TaskStatus.Failed,
        reason: safeMsg,
        timestamp: now,
      })
    );

    return {
      taskId: params.taskId,
      idempotencyKey: params.idempotencyKey,
      status: TaskStatus.Failed,
      verificationStatus: VerificationStatus.Failed,
      attempts: 0,
      durationMs: now - params.startMs,
      phasesExecuted: params.phasesExecuted,
      evidenceRefs: [`error:${params.code}`],
      explanation: safeMsg,
      duplicateBlocked: false,
      approvalRequired: false,
      remoteWriteBlocked: false,
      errorMessage: safeMsg,
      reportMarkdown: `# Execution Failed (${params.code})\n${safeMsg}`,
    };
  }

  async runRecoveryScan(now?: number): Promise<RecoveryReport> {
    return recoverUnfinishedTasks({
      store: this.store,
      adapters: this.adapters,
      permissions: this.permissions.createPermissionCheckerAdapter({
        userId: DEFAULT_USER_ID,
        connectorIdResolver: (capId) => this.capabilities.getCapability(capId)?.connectorId ?? 'unknown',
      }),
      now,
    });
  }

  async listHistory(limit = 20): Promise<ExecutionHistoryEntry[]> {
    const tasks = await this.store.listTasks();
    const sorted = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    const out: ExecutionHistoryEntry[] = [];
    for (const task of sorted) {
      const [steps, verifications, events] = await Promise.all([
        this.store.listTaskSteps(task.taskId),
        this.store.listTaskVerifications(task.taskId),
        this.store.getTaskEvents(task.taskId),
      ]);
      const durationMs =
        task.startedAt && task.completedAt && task.completedAt >= task.startedAt
          ? task.completedAt - task.startedAt
          : null;
      out.push({ task, steps, verifications, events, durationMs });
    }
    return out;
  }
}

export const defaultExecutionOrchestrator = new ExecutionOrchestrator();
