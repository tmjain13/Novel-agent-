import { RiskLevel, TaskStatus } from './contracts';
import { AdapterRegistry, PermissionChecker } from './executionAdapters';
import { ExecutionErrorCode } from './executionErrors';
import { createExecutionEvent, ExecutionEventType } from './executionEvents';
import { buildTransitionRecord } from './taskLifecycle';
import { StepRecord, TaskStore } from './taskStore';

export interface RecoveredTaskSummary {
  taskId: string;
  previousStatus: TaskStatus;
  newStatus: TaskStatus;
  action: 'expired' | 'paused_safe_resume' | 'requires_manual_review' | 'unchanged';
  completedSteps: string[];
  uncertainSensitiveSteps: string[];
  reconciledFromIdempotency: string[];
  unavailableCapabilities: string[];
  reason: string;
}

export interface RecoveryReport {
  scannedAt: number;
  inspectedCount: number;
  recoveredTasks: RecoveredTaskSummary[];
}

function isSensitiveOrUncertainWrite(step: StepRecord): boolean {
  return (
    !step.readOnly ||
    step.approvalRequirement.riskLevel === RiskLevel.High ||
    step.approvalRequirement.riskLevel === RiskLevel.Critical ||
    step.approvalRequirement.required
  );
}

/**
 * Safe startup/reload recovery scanner.
 * - Preserves all completed step results and artifacts.
 * - Expires overdue unfinished tasks cleanly.
 * - Never auto-replays uncertain mutating/sensitive operations after a reload.
 */
export async function recoverUnfinishedTasks(params: {
  store: TaskStore;
  adapters: AdapterRegistry;
  permissions: PermissionChecker;
  now?: number;
}): Promise<RecoveryReport> {
  const now = params.now ?? Date.now();
  const allTasks = await params.store.listTasks();
  const unfinished = allTasks.filter(
    (t) =>
      t.status === TaskStatus.Validating ||
      t.status === TaskStatus.AwaitingApproval ||
      t.status === TaskStatus.Ready ||
      t.status === TaskStatus.Running ||
      t.status === TaskStatus.Paused
  );

  const recoveredTasks: RecoveredTaskSummary[] = [];

  for (const task of unfinished) {
    const steps = await params.store.listTaskSteps(task.taskId);
    const completedSteps = steps.filter((s) => s.status === TaskStatus.Completed).map((s) => s.stepId);
    const uncertainSensitiveSteps: string[] = [];
    const reconciledFromIdempotency: string[] = [];
    const unavailableCapabilities: string[] = [];

    // 1. Check task expiry first
    if (task.expiresAt <= now) {
      const transition = buildTransitionRecord({
        taskId: task.taskId,
        from: task.status,
        to: TaskStatus.Failed,
        reason: 'Task expired before execution could recover.',
        eventType: ExecutionEventType.TaskFailed,
        metadata: { recoveryExpired: true },
        options: { now },
      });
      await params.store.commitTaskWithEvent(
        task.taskId,
        {
          status: TaskStatus.Failed,
          errorSummary: {
            code: ExecutionErrorCode.TASK_EXPIRED,
            message: 'Task expired prior to recovery.',
            retryable: false,
          },
          currentStepId: null,
          updatedAt: now,
        },
        transition.event
      );
      recoveredTasks.push({
        taskId: task.taskId,
        previousStatus: task.status,
        newStatus: TaskStatus.Failed,
        action: 'expired',
        completedSteps,
        uncertainSensitiveSteps,
        reconciledFromIdempotency,
        unavailableCapabilities,
        reason: 'Task expired and was marked failed.',
      });
      continue;
    }

    // 2. Inspect capability availability for remaining steps
    for (const step of steps) {
      if (step.status === TaskStatus.Completed || step.status === TaskStatus.Cancelled) continue;
      const adapter = params.adapters.get(step.capabilityId);
      const avail = adapter ? await adapter.isAvailable().catch(() => false) : false;
      if (!avail) {
        unavailableCapabilities.push(step.capabilityId);
      }
    }

    // 3. Reconcile steps that were mid-flight during reload/tab close
    if (task.status === TaskStatus.Running) {
      for (const step of steps) {
        if (step.status !== TaskStatus.Running) continue;

        const idem = await params.store.getIdempotencyRecord(
          task.taskId,
          step.stepId,
          step.idempotencyKey
        );

        if (idem && idem.status === 'completed') {
          await params.store.updateStep(task.taskId, step.stepId, {
            status: TaskStatus.Completed,
            completedAt: step.completedAt ?? now,
            updatedAt: now,
          });
          reconciledFromIdempotency.push(step.stepId);
          completedSteps.push(step.stepId);
          continue;
        }

        if (isSensitiveOrUncertainWrite(step)) {
          uncertainSensitiveSteps.push(step.stepId);
          await params.store.updateStep(task.taskId, step.stepId, {
            status: TaskStatus.Failed,
            error: {
              code: ExecutionErrorCode.RECOVERY_REQUIRED,
              message:
                'Browser reloaded while a sensitive or mutating step was in progress. Manual verification required before retrying.',
              retryable: false,
            },
            updatedAt: now,
          });
          if (idem) {
            await params.store.recordIdempotency({
              ...idem,
              status: 'uncertain',
              updatedAt: now,
            });
          }
        } else {
          // Safe read-only interrupted step returns to ready for explicit resume
          await params.store.updateStep(task.taskId, step.stepId, {
            status: TaskStatus.Ready,
            updatedAt: now,
          });
        }
      }

      const needsReview = uncertainSensitiveSteps.length > 0;
      const nextStatus = needsReview ? TaskStatus.AwaitingApproval : TaskStatus.Paused;
      const reason = needsReview
        ? `Reload interrupted sensitive step(s) (${uncertainSensitiveSteps.join(', ')}); automatic replay blocked pending review.`
        : 'Reload interrupted execution; task paused safely with completed results preserved.';

      const transition = buildTransitionRecord({
        taskId: task.taskId,
        from: task.status,
        to: nextStatus,
        reason,
        eventType: needsReview ? ExecutionEventType.RecoveryRequired : ExecutionEventType.TaskPaused,
        metadata: {
          completedCount: completedSteps.length,
          uncertainCount: uncertainSensitiveSteps.length,
          reconciledCount: reconciledFromIdempotency.length,
        },
        options: { now },
      });

      await params.store.commitTaskWithEvent(
        task.taskId,
        {
          status: nextStatus,
          currentStepId: null,
          errorSummary: needsReview
            ? {
                code: ExecutionErrorCode.RECOVERY_REQUIRED,
                message: reason,
                retryable: false,
              }
            : null,
          updatedAt: now,
        },
        transition.event
      );

      recoveredTasks.push({
        taskId: task.taskId,
        previousStatus: task.status,
        newStatus: nextStatus,
        action: needsReview ? 'requires_manual_review' : 'paused_safe_resume',
        completedSteps,
        uncertainSensitiveSteps,
        reconciledFromIdempotency,
        unavailableCapabilities: Array.from(new Set(unavailableCapabilities)),
        reason,
      });
      continue;
    }

    // 4. Non-running unfinished tasks stay in their persisted state; record notice if capabilities disappeared
    if (unavailableCapabilities.length > 0) {
      await params.store.recordTaskEvent(
        createExecutionEvent({
          taskId: task.taskId,
          type: ExecutionEventType.RecoveryRequired,
          previousState: task.status,
          nextState: task.status,
          reason: `Unavailable capability detected during recovery: ${Array.from(new Set(unavailableCapabilities)).join(', ')}`,
          timestamp: now,
        })
      );
    }

    recoveredTasks.push({
      taskId: task.taskId,
      previousStatus: task.status,
      newStatus: task.status,
      action: unavailableCapabilities.length > 0 ? 'requires_manual_review' : 'unchanged',
      completedSteps,
      uncertainSensitiveSteps,
      reconciledFromIdempotency,
      unavailableCapabilities: Array.from(new Set(unavailableCapabilities)),
      reason:
        unavailableCapabilities.length > 0
          ? 'Unfinished task references currently unavailable capability.'
          : 'Unfinished task verified intact.',
    });
  }

  return {
    scannedAt: now,
    inspectedCount: unfinished.length,
    recoveredTasks,
  };
}
