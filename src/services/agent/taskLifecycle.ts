import { TaskStatus } from './contracts';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import { createExecutionEvent, ExecutionEvent, ExecutionEventType } from './executionEvents';

/**
 * Explicit legal state transitions for tasks in the Phase 2 runtime.
 * Completed and cancelled are strictly terminal. Failed tasks require
 * an explicit retry policy flag to return to `ready`.
 */
export const LEGAL_TASK_TRANSITIONS: Readonly<Record<TaskStatus, ReadonlySet<TaskStatus>>> = {
  [TaskStatus.Created]: new Set([TaskStatus.Validating, TaskStatus.Failed, TaskStatus.Cancelled]),
  [TaskStatus.Validating]: new Set([
    TaskStatus.AwaitingApproval,
    TaskStatus.Ready,
    TaskStatus.Failed,
    TaskStatus.Cancelled,
  ]),
  [TaskStatus.AwaitingApproval]: new Set([TaskStatus.Ready, TaskStatus.Failed, TaskStatus.Cancelled]),
  [TaskStatus.Ready]: new Set([
    TaskStatus.Running,
    TaskStatus.Paused,
    TaskStatus.AwaitingApproval,
    TaskStatus.Failed,
    TaskStatus.Cancelled,
  ]),
  [TaskStatus.Running]: new Set([
    TaskStatus.Paused,
    TaskStatus.Completed,
    TaskStatus.Failed,
    TaskStatus.Cancelled,
    TaskStatus.AwaitingApproval,
  ]),
  [TaskStatus.Paused]: new Set([TaskStatus.Running, TaskStatus.Failed, TaskStatus.Cancelled]),
  [TaskStatus.Failed]: new Set([TaskStatus.Ready, TaskStatus.Cancelled]),
  [TaskStatus.Completed]: new Set([]),
  [TaskStatus.Cancelled]: new Set([]),
};

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  TaskStatus.Completed,
  TaskStatus.Cancelled,
]);

export const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  TaskStatus.Validating,
  TaskStatus.AwaitingApproval,
  TaskStatus.Ready,
  TaskStatus.Running,
  TaskStatus.Paused,
]);

export interface TransitionOptions {
  /** Required when transitioning from `failed` back to `ready`. */
  explicitRetry?: boolean;
  /** Optional expiry check enforced when entering `ready` or `running`. */
  expiresAt?: number;
  now?: number;
}

export interface TransitionRecord {
  previousState: TaskStatus;
  nextState: TaskStatus;
  timestamp: number;
  reason: string;
  stepId: string | null;
  event: ExecutionEvent;
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

export function isActiveTaskStatus(status: TaskStatus): boolean {
  return ACTIVE_TASK_STATUSES.has(status);
}

export function canTransitionTaskStatus(
  from: TaskStatus,
  to: TaskStatus,
  options?: TransitionOptions
): { allowed: boolean; code?: ExecutionErrorCode; reason?: string } {
  const allowedTargets = LEGAL_TASK_TRANSITIONS[from];
  if (!allowedTargets || !allowedTargets.has(to)) {
    return {
      allowed: false,
      code: ExecutionErrorCode.INVALID_TRANSITION,
      reason: `Illegal task transition from "${from}" to "${to}".`,
    };
  }

  if (from === TaskStatus.Failed && to === TaskStatus.Ready && !options?.explicitRetry) {
    return {
      allowed: false,
      code: ExecutionErrorCode.INVALID_TRANSITION,
      reason: 'Transition from "failed" to "ready" requires explicit retry policy approval.',
    };
  }

  const now = options?.now ?? Date.now();
  if (
    options?.expiresAt !== undefined &&
    options.expiresAt <= now &&
    (to === TaskStatus.Running || to === TaskStatus.Ready)
  ) {
    return {
      allowed: false,
      code: ExecutionErrorCode.TASK_EXPIRED,
      reason: 'Cannot move an expired task into a ready or running state.',
    };
  }

  return { allowed: true };
}

export function assertValidTaskTransition(
  from: TaskStatus,
  to: TaskStatus,
  options?: TransitionOptions
): void {
  const check = canTransitionTaskStatus(from, to, options);
  if (!check.allowed) {
    throw new ExecutionError(
      check.code ?? ExecutionErrorCode.INVALID_TRANSITION,
      check.reason ?? `Illegal task transition from "${from}" to "${to}".`,
      { retryable: false, details: { from, to } }
    );
  }
}

export function eventTypeForTransition(to: TaskStatus, from?: TaskStatus): ExecutionEventType {
  switch (to) {
    case TaskStatus.Validating:
      return ExecutionEventType.TaskValidated;
    case TaskStatus.AwaitingApproval:
      return ExecutionEventType.RecoveryRequired;
    case TaskStatus.Ready:
      return ExecutionEventType.TaskReady;
    case TaskStatus.Running:
      return from === TaskStatus.Paused
        ? ExecutionEventType.TaskResumed
        : ExecutionEventType.TaskStarted;
    case TaskStatus.Paused:
      return ExecutionEventType.TaskPaused;
    case TaskStatus.Completed:
      return ExecutionEventType.TaskCompleted;
    case TaskStatus.Cancelled:
      return ExecutionEventType.TaskCancelled;
    case TaskStatus.Failed:
    default:
      return ExecutionEventType.TaskFailed;
  }
}

export function buildTransitionRecord(params: {
  taskId: string;
  from: TaskStatus;
  to: TaskStatus;
  reason: string;
  stepId?: string | null;
  eventType?: ExecutionEventType;
  metadata?: Record<string, unknown>;
  options?: TransitionOptions;
}): TransitionRecord {
  assertValidTaskTransition(params.from, params.to, params.options);
  const timestamp = params.options?.now ?? Date.now();
  const event = createExecutionEvent({
    taskId: params.taskId,
    stepId: params.stepId ?? null,
    type: params.eventType ?? eventTypeForTransition(params.to, params.from),
    previousState: params.from,
    nextState: params.to,
    reason: params.reason,
    metadata: params.metadata,
    timestamp,
  });

  return {
    previousState: params.from,
    nextState: params.to,
    timestamp,
    reason: event.reason,
    stepId: event.stepId,
    event,
  };
}
