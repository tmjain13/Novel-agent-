import { RiskLevel, TaskStatus } from './contracts';
import {
  ExecutionError,
  ExecutionErrorCode,
  isRetryableExecutionError,
  toExecutionError,
} from './executionErrors';
import { StepRecord } from './taskStore';

export const DEFAULT_MAX_CONCURRENT_STEPS = 3;
export const HARD_MAX_CONCURRENT_STEPS = 10;
export const MAX_RETRY_BACKOFF_MS = 30_000;

export interface DagValidationResult {
  valid: boolean;
  order: string[];
  error?: ExecutionError;
}

/**
 * Validates step uniqueness, dependency references, and acyclicity via 3-color DFS.
 * Returns a deterministic topological order when valid.
 */
export function validateStepDag(
  steps: ReadonlyArray<Pick<StepRecord, 'stepId' | 'dependencies' | 'sequence'>>
): DagValidationResult {
  const byId = new Map<string, Pick<StepRecord, 'stepId' | 'dependencies' | 'sequence'>>();
  for (const step of steps) {
    if (!step.stepId || !step.stepId.trim()) {
      return {
        valid: false,
        order: [],
        error: new ExecutionError(ExecutionErrorCode.INVALID_TASK, 'Step ID must be non-empty.', {
          retryable: false,
        }),
      };
    }
    if (byId.has(step.stepId)) {
      return {
        valid: false,
        order: [],
        error: new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Duplicate stepId "${step.stepId}" in task.`,
          { retryable: false }
        ),
      };
    }
    byId.set(step.stepId, step);
  }

  for (const step of steps) {
    const seenDeps = new Set<string>();
    for (const dep of step.dependencies) {
      if (dep === step.stepId) {
        return {
          valid: false,
          order: [],
          error: new ExecutionError(
            ExecutionErrorCode.DEPENDENCY_CYCLE,
            `Step "${step.stepId}" cannot depend on itself.`,
            { retryable: false, details: { stepId: step.stepId } }
          ),
        };
      }
      if (!byId.has(dep)) {
        return {
          valid: false,
          order: [],
          error: new ExecutionError(
            ExecutionErrorCode.DEPENDENCY_NOT_COMPLETED,
            `Step "${step.stepId}" references missing dependency "${dep}".`,
            { retryable: false, details: { stepId: step.stepId, dependencyId: dep } }
          ),
        };
      }
      if (seenDeps.has(dep)) {
        return {
          valid: false,
          order: [],
          error: new ExecutionError(
            ExecutionErrorCode.INVALID_TASK,
            `Step "${step.stepId}" lists duplicate dependency "${dep}".`,
            { retryable: false }
          ),
        };
      }
      seenDeps.add(dep);
    }
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const order: string[] = [];
  const stack: string[] = [];
  const sortedInputs = [...steps].sort((a, b) => a.sequence - b.sequence || a.stepId.localeCompare(b.stepId));

  const dfs = (id: string): ExecutionError | null => {
    state.set(id, 1);
    stack.push(id);
    const node = byId.get(id)!;
    for (const dep of node.dependencies) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const cycleStart = stack.indexOf(dep);
        const cyclePath = [...stack.slice(cycleStart), dep].join(' -> ');
        return new ExecutionError(
          ExecutionErrorCode.DEPENDENCY_CYCLE,
          `Dependency cycle detected: ${cyclePath}`,
          { retryable: false }
        );
      }
      if (depState === 0) {
        const err = dfs(dep);
        if (err) return err;
      }
    }
    stack.pop();
    state.set(id, 2);
    order.push(id);
    return null;
  };

  for (const step of sortedInputs) {
    if ((state.get(step.stepId) ?? 0) === 0) {
      const err = dfs(step.stepId);
      if (err) return { valid: false, order: [], error: err };
    }
  }

  return { valid: true, order };
}

export function computeRetryDelayMs(attempt: number, baseBackoffMs: number): number {
  const safeBase = Math.max(0, Math.min(baseBackoffMs, MAX_RETRY_BACKOFF_MS));
  if (safeBase === 0 || attempt <= 1) return safeBase;
  return Math.min(safeBase * 2 ** (attempt - 1), MAX_RETRY_BACKOFF_MS);
}

export function canAutoRetryStep(
  step: Pick<StepRecord, 'readOnly' | 'approvalRequirement' | 'retryPolicy'>,
  supportsIdempotency: boolean,
  err: unknown
): boolean {
  // Never automatically retry high-risk, critical, or non-idempotent mutating operations
  if (
    !step.readOnly &&
    (step.approvalRequirement.riskLevel === RiskLevel.High ||
      step.approvalRequirement.riskLevel === RiskLevel.Critical ||
      !supportsIdempotency)
  ) {
    return false;
  }
  return isRetryableExecutionError(err, step.retryPolicy.retryableErrors);
}

export interface StepExecutionHooks {
  executeStep: (
    step: StepRecord,
    signal: AbortSignal,
    attempt: number
  ) => Promise<{
    output: unknown;
    supportsIdempotency: boolean;
  }>;
  canParallelize?: (step: StepRecord) => boolean;
  canAutoRetry?: (step: StepRecord, err: unknown, attempt: number) => boolean;
  shouldStop?: () => 'pause' | 'cancel' | 'expired' | null;
  onStepBlocked?: (step: StepRecord, reason: string) => Promise<void>;
  onStepFailed?: (step: StepRecord, error: ExecutionError, attempt: number) => Promise<void>;
  onStepSkippedByStop?: (step: StepRecord, stopReason: 'pause' | 'cancel' | 'expired') => Promise<void>;
  delayFn?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface ScheduledDagResult {
  completedStepIds: string[];
  failedStepIds: string[];
  blockedStepIds: string[];
  stepErrors: Record<string, ExecutionError>;
  stoppedReason: 'pause' | 'cancel' | 'expired' | null;
  activeUnfinishedStepIds: string[];
}

function defaultDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(50, timeoutMs));

  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<T>((_resolve, reject) => {
        const onAbort = () => {
          if (timedOut) {
            reject(
              new ExecutionError(
                ExecutionErrorCode.EXECUTION_TIMEOUT,
                `Step timed out after ${timeoutMs}ms.`,
                { retryable: true }
              )
            );
          } else {
            reject(
              new ExecutionError(
                ExecutionErrorCode.EXECUTION_CANCELLED,
                'Step execution cancelled.',
                { retryable: false }
              )
            );
          }
        };
        if (controller.signal.aborted) {
          onAbort();
        } else {
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Runs a validated DAG of steps with bounded concurrency, safe parallelization
 * (read-only/parallelSafe steps only), timeouts, retries, and failure propagation.
 */
export async function runScheduledDag(params: {
  steps: StepRecord[];
  maxConcurrentSteps?: number;
  signal: AbortSignal;
  hooks: StepExecutionHooks;
}): Promise<ScheduledDagResult> {
  const dag = validateStepDag(params.steps);
  if (!dag.valid) {
    throw dag.error!;
  }

  const maxConcurrency = Math.max(
    1,
    Math.min(params.maxConcurrentSteps ?? DEFAULT_MAX_CONCURRENT_STEPS, HARD_MAX_CONCURRENT_STEPS)
  );
  const delayFn = params.hooks.delayFn ?? defaultDelay;

  const byId = new Map<string, StepRecord>(params.steps.map((s) => [s.stepId, s]));
  const completed = new Set<string>(
    params.steps.filter((s) => s.status === TaskStatus.Completed).map((s) => s.stepId)
  );
  const failed = new Set<string>(
    params.steps.filter((s) => s.status === TaskStatus.Failed).map((s) => s.stepId)
  );
  const blocked = new Set<string>();
  const stepErrors: Record<string, ExecutionError> = {};
  const pending = new Set<string>(
    params.steps
      .filter((s) => s.status !== TaskStatus.Completed && s.status !== TaskStatus.Failed && s.status !== TaskStatus.Cancelled)
      .map((s) => s.stepId)
  );
  const inFlight = new Map<string, Promise<void>>();
  let hasExclusiveRunning = false;
  let stoppedReason: 'pause' | 'cancel' | 'expired' | null = null;

  const checkStop = () => {
    if (stoppedReason) return stoppedReason;
    if (params.signal.aborted) {
      stoppedReason = 'cancel';
      return stoppedReason;
    }
    const reason = params.hooks.shouldStop?.() ?? null;
    if (reason) stoppedReason = reason;
    return stoppedReason;
  };

  const launchStep = (step: StepRecord) => {
    const canPar = params.hooks.canParallelize ? params.hooks.canParallelize(step) : step.parallelSafe && step.readOnly;
    if (!canPar) {
      hasExclusiveRunning = true;
    }

    const work = (async () => {
      try {
        const maxAttempts = Math.max(1, Math.min(step.retryPolicy.maxAttempts || 1, 5));
        let attempt = Math.max(0, step.attemptCount || 0);
        let succeeded = false;

        while (attempt < maxAttempts) {
          const stop = checkStop();
          if (stop) {
            await params.hooks.onStepSkippedByStop?.(step, stop);
            return;
          }

          attempt += 1;
          try {
            await runWithTimeout(
              (stepSignal) => params.hooks.executeStep(step, stepSignal, attempt),
              step.timeoutMs,
              params.signal
            );
            completed.add(step.stepId);
            succeeded = true;
            break;
          } catch (err) {
            const execErr = toExecutionError(err);
            if (execErr.code === ExecutionErrorCode.EXECUTION_CANCELLED) {
              checkStop();
              await params.hooks.onStepSkippedByStop?.(step, stoppedReason ?? 'cancel');
              return;
            }
            const retryAllowed = params.hooks.canAutoRetry
              ? params.hooks.canAutoRetry(step, execErr, attempt)
              : canAutoRetryStep(step, step.readOnly, execErr);

            if (!retryAllowed || attempt >= maxAttempts) {
              failed.add(step.stepId);
              stepErrors[step.stepId] = execErr;
              await params.hooks.onStepFailed?.(step, execErr, attempt);
              break;
            }
            const waitMs = computeRetryDelayMs(attempt, step.retryPolicy.backoffMs);
            if (waitMs > 0) {
              await delayFn(waitMs, params.signal);
            }
          }
        }

        if (!succeeded && !completed.has(step.stepId) && !stoppedReason) {
          failed.add(step.stepId);
        }
      } finally {
        if (!canPar) {
          hasExclusiveRunning = false;
        }
        inFlight.delete(step.stepId);
      }
    })();

    inFlight.set(step.stepId, work);
  };

  while (pending.size > 0 || inFlight.size > 0) {
    // Propagate failure/blockage to dependent pending steps
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const stepId of Array.from(pending)) {
        const step = byId.get(stepId)!;
        const badDep = step.dependencies.find((d) => failed.has(d) || blocked.has(d));
        if (badDep) {
          pending.delete(stepId);
          blocked.add(stepId);
          propagated = true;
          await params.hooks.onStepBlocked?.(
            step,
            `Dependency "${badDep}" failed or was blocked.`
          );
        }
      }
    }

    const stop = checkStop();
    if (stop) {
      for (const stepId of Array.from(pending)) {
        const step = byId.get(stepId)!;
        pending.delete(stepId);
        await params.hooks.onStepSkippedByStop?.(step, stop);
      }
      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight.values()));
      }
      break;
    }

    const readySteps = Array.from(pending)
      .map((id) => byId.get(id)!)
      .filter((s) => s.dependencies.every((d) => completed.has(d)))
      .sort((a, b) => a.sequence - b.sequence || a.stepId.localeCompare(b.stepId));

    for (const step of readySteps) {
      if (inFlight.size >= maxConcurrency) break;
      const canPar = params.hooks.canParallelize
        ? params.hooks.canParallelize(step)
        : step.parallelSafe && step.readOnly;

      if (hasExclusiveRunning) break;
      if (!canPar && inFlight.size > 0) continue;

      pending.delete(step.stepId);
      launchStep(step);
    }

    if (inFlight.size === 0) {
      // No steps running and none launchable (all remaining either done or blocked)
      break;
    }

    await Promise.race(Array.from(inFlight.values()));
  }

  return {
    completedStepIds: Array.from(completed),
    failedStepIds: Array.from(failed),
    blockedStepIds: Array.from(blocked),
    stepErrors,
    stoppedReason,
    activeUnfinishedStepIds: Array.from(inFlight.keys()),
  };
}
