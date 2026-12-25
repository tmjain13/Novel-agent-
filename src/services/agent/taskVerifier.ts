import { TaskStatus, VerificationStatus } from './contracts';
import { AdapterExecutionContext, ExecutionAdapter, NormalizedAdapterOutput } from './executionAdapters';
import { SerializedExecutionError, ExecutionErrorCode } from './executionErrors';
import { StepRecord, StoredArtifactRecord, TaskRecord, VerificationRecord } from './taskStore';

let verifyCounter = 0;

function generateVerificationId(): string {
  verifyCounter += 1;
  const rand =
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `ver-${Date.now().toString(36)}-${rand}-${verifyCounter.toString(36)}`;
}

/**
 * Independently verifies a single step's output after execution.
 * Never invents evidence or marks a step verified solely from an executor success flag.
 */
export async function verifyStepExecution(params: {
  task: TaskRecord;
  step: StepRecord;
  adapter: ExecutionAdapter | undefined;
  ctx: AdapterExecutionContext;
  output?: NormalizedAdapterOutput;
  executionError?: SerializedExecutionError | null;
}): Promise<VerificationRecord> {
  const { task, step, adapter, ctx, output, executionError } = params;
  const checkedAt = Date.now();

  if (executionError) {
    const blocked =
      executionError.code === ExecutionErrorCode.PERMISSION_REQUIRED ||
      executionError.code === ExecutionErrorCode.PERMISSION_EXPIRED ||
      executionError.code === ExecutionErrorCode.APPROVAL_REQUIRED;

    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: step.stepId,
      outcome: blocked ? VerificationStatus.BlockedByPermission : VerificationStatus.Failed,
      method: 'execution_error_inspection',
      evidenceRefs: [`error:${executionError.code}`],
      checkedAt,
      explanation: blocked
        ? `Step "${step.stepId}" was blocked by permission/approval (${executionError.code}).`
        : `Step "${step.stepId}" failed execution (${executionError.code}).`,
    };
  }

  if (adapter?.verify && output) {
    try {
      const adapterCheck = await adapter.verify(ctx, output);
      return {
        verificationId: generateVerificationId(),
        taskId: task.taskId,
        stepId: step.stepId,
        outcome: adapterCheck.outcome,
        method: adapterCheck.method,
        evidenceRefs: adapterCheck.evidenceRefs,
        checkedAt,
        explanation: adapterCheck.explanation,
      };
    } catch {
      return {
        verificationId: generateVerificationId(),
        taskId: task.taskId,
        stepId: step.stepId,
        outcome: VerificationStatus.NotVerifiable,
        method: 'adapter_verify_error',
        evidenceRefs: [],
        checkedAt,
        explanation: `Adapter verification threw an error for step "${step.stepId}"; outcome cannot be verified.`,
      };
    }
  }

  if (!output) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: step.stepId,
      outcome: VerificationStatus.NotVerifiable,
      method: 'missing_output_evidence',
      evidenceRefs: [],
      checkedAt,
      explanation: `No output evidence was captured for step "${step.stepId}".`,
    };
  }

  if (step.verificationRequirement) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: step.stepId,
      outcome: VerificationStatus.NotVerifiable,
      method: step.verificationRequirement.method,
      evidenceRefs: [`source:${output.envelope.source}`],
      checkedAt,
      explanation: `No independent verifier is implemented for "${step.verificationRequirement.method}" on step "${step.stepId}".`,
    };
  }

  return {
    verificationId: generateVerificationId(),
    taskId: task.taskId,
    stepId: step.stepId,
    outcome: output.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
    method: 'envelope_evidence_check',
    evidenceRefs: [`source:${output.envelope.source}`],
    checkedAt,
    explanation: output.schemaValid
      ? `Output envelope recorded for step "${step.stepId}" with valid structure.`
      : `Output envelope recorded for step "${step.stepId}" with schema warnings.`,
  };
}

/**
 * Independently evaluates whole-task completion against step statuses,
 * dependencies, artifacts, and per-step verification records.
 */
export function verifyTaskCompletion(params: {
  task: TaskRecord;
  steps: StepRecord[];
  artifacts: StoredArtifactRecord[];
  stepVerifications: VerificationRecord[];
}): VerificationRecord {
  const { task, steps, artifacts, stepVerifications } = params;
  const checkedAt = Date.now();
  const evidenceRefs: string[] = [];

  if (steps.length === 0) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome: VerificationStatus.NotVerifiable,
      method: 'task_completion_audit',
      evidenceRefs: [],
      checkedAt,
      explanation: 'Task contains zero steps; no execution evidence exists.',
    };
  }

  const latestByStep = new Map<string, VerificationRecord>();
  for (const rec of stepVerifications) {
    if (rec.stepId) {
      latestByStep.set(rec.stepId, rec);
    }
  }

  const completedSteps = steps.filter((s) => s.status === TaskStatus.Completed);
  const failedSteps = steps.filter((s) => s.status === TaskStatus.Failed);
  const blockedSteps = steps.filter(
    (s) =>
      s.error?.code === ExecutionErrorCode.PERMISSION_REQUIRED ||
      s.error?.code === ExecutionErrorCode.PERMISSION_EXPIRED ||
      s.error?.code === ExecutionErrorCode.APPROVAL_REQUIRED ||
      latestByStep.get(s.stepId)?.outcome === VerificationStatus.BlockedByPermission
  );
  const notVerifiableSteps = steps.filter(
    (s) =>
      s.status === TaskStatus.Completed &&
      latestByStep.get(s.stepId)?.outcome === VerificationStatus.NotVerifiable
  );
  const partialSteps = steps.filter(
    (s) =>
      s.status === TaskStatus.Completed &&
      latestByStep.get(s.stepId)?.outcome === VerificationStatus.PartiallyCompleted
  );

  // Check dependency integrity among completed steps
  const completedIds = new Set(completedSteps.map((s) => s.stepId));
  const unsatisfiedDeps = completedSteps.filter((s) =>
    s.dependencies.some((dep) => !completedIds.has(dep))
  );

  for (const s of completedSteps) evidenceRefs.push(`step_done:${s.stepId}`);
  for (const a of artifacts) evidenceRefs.push(`artifact:${a.artifactId}`);

  if (unsatisfiedDeps.length > 0) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome: VerificationStatus.Failed,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `Dependency integrity violation on completed step(s): ${unsatisfiedDeps
        .map((s) => s.stepId)
        .join(', ')}.`,
    };
  }

  if (blockedSteps.length > 0 && completedSteps.length === 0) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome: VerificationStatus.BlockedByPermission,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `All executable steps were blocked by missing permission or approval (${blockedSteps
        .map((s) => s.stepId)
        .join(', ')}).`,
    };
  }

  if (failedSteps.length > 0 || blockedSteps.length > 0) {
    const outcome =
      completedSteps.length > 0 ? VerificationStatus.PartiallyCompleted : VerificationStatus.Failed;
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `${completedSteps.length}/${steps.length} steps completed; ${failedSteps.length} failed; ${blockedSteps.length} blocked by permission.`,
    };
  }

  if (completedSteps.length < steps.length) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome:
        completedSteps.length > 0 ? VerificationStatus.PartiallyCompleted : VerificationStatus.NotVerifiable,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `${completedSteps.length}/${steps.length} steps completed; remaining steps have not finished.`,
    };
  }

  // All steps completed — check independent verification outcomes
  if (partialSteps.length > 0) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome: VerificationStatus.PartiallyCompleted,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `All steps completed, but ${partialSteps.length} step(s) verified as partially_completed.`,
    };
  }

  if (notVerifiableSteps.length > 0) {
    return {
      verificationId: generateVerificationId(),
      taskId: task.taskId,
      stepId: null,
      outcome: VerificationStatus.NotVerifiable,
      method: 'task_completion_audit',
      evidenceRefs,
      checkedAt,
      explanation: `All steps completed, but ${notVerifiableSteps.length} step(s) could not be independently verified.`,
    };
  }

  return {
    verificationId: generateVerificationId(),
    taskId: task.taskId,
    stepId: null,
    outcome: VerificationStatus.Completed,
    method: 'task_completion_audit',
    evidenceRefs,
    checkedAt,
    explanation: `All ${steps.length} step(s) completed with verified evidence (${artifacts.length} artifact(s)).`,
  };
}
