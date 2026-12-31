import { NightShiftFailureKind, NightShiftState } from './nightShiftTypes';

/**
 * Strict legal transition graph for Night Shift's 17 explicit lifecycle states.
 * Terminal states (COMPLETED, PARTIALLY_COMPLETED, CANCELLED, EXPIRED) cannot reopen silently.
 */
export const NIGHT_SHIFT_LEGAL_TRANSITIONS: Readonly<Record<NightShiftState, ReadonlySet<NightShiftState>>> = {
  [NightShiftState.DRAFT]: new Set([
    NightShiftState.VALIDATING,
    NightShiftState.SCHEDULED,
    NightShiftState.QUEUED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.SCHEDULED]: new Set([
    NightShiftState.QUEUED,
    NightShiftState.VALIDATING,
    NightShiftState.PAUSED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.QUEUED]: new Set([
    NightShiftState.VALIDATING,
    NightShiftState.SCHEDULED,
    NightShiftState.PAUSED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.VALIDATING]: new Set([
    NightShiftState.PLANNING,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.PAUSED,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.PLANNING]: new Set([
    NightShiftState.WAITING_FOR_PROVIDER,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.RUNNING,
    NightShiftState.PAUSED,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.WAITING_FOR_PROVIDER]: new Set([
    NightShiftState.RUNNING,
    NightShiftState.CHECKPOINTING,
    NightShiftState.VERIFYING,
    NightShiftState.RETRYING,
    NightShiftState.PAUSED,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.RUNNING]: new Set([
    NightShiftState.CHECKPOINTING,
    NightShiftState.VERIFYING,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.WAITING_FOR_PROVIDER,
    NightShiftState.RETRYING,
    NightShiftState.PAUSED,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.CHECKPOINTING]: new Set([
    NightShiftState.RUNNING,
    NightShiftState.WAITING_FOR_PROVIDER,
    NightShiftState.VERIFYING,
    NightShiftState.PAUSED,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.VERIFYING]: new Set([
    NightShiftState.COMPLETED,
    NightShiftState.PARTIALLY_COMPLETED,
    NightShiftState.RETRYING,
    NightShiftState.PAUSED,
    NightShiftState.WAITING_FOR_APPROVAL,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.RETRYING]: new Set([
    NightShiftState.WAITING_FOR_PROVIDER,
    NightShiftState.RUNNING,
    NightShiftState.PAUSED,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.PAUSED]: new Set([
    NightShiftState.QUEUED,
    NightShiftState.VALIDATING,
    NightShiftState.WAITING_FOR_PROVIDER,
    NightShiftState.RUNNING,
    NightShiftState.CHECKPOINTING,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.WAITING_FOR_APPROVAL]: new Set([
    NightShiftState.QUEUED,
    NightShiftState.PLANNING,
    NightShiftState.RUNNING,
    NightShiftState.PAUSED,
    NightShiftState.FAILED,
    NightShiftState.CANCELLED,
    NightShiftState.EXPIRED,
  ]),
  [NightShiftState.FAILED]: new Set([
    NightShiftState.RETRYING,
    NightShiftState.QUEUED,
    NightShiftState.CANCELLED,
  ]),
  [NightShiftState.COMPLETED]: new Set([]),
  [NightShiftState.PARTIALLY_COMPLETED]: new Set([]),
  [NightShiftState.CANCELLED]: new Set([]),
  [NightShiftState.EXPIRED]: new Set([]),
};

export const NIGHT_SHIFT_TERMINAL_STATES: ReadonlySet<NightShiftState> = new Set([
  NightShiftState.COMPLETED,
  NightShiftState.PARTIALLY_COMPLETED,
  NightShiftState.CANCELLED,
  NightShiftState.EXPIRED,
]);

export function isTerminalNightShiftState(state: NightShiftState): boolean {
  return NIGHT_SHIFT_TERMINAL_STATES.has(state);
}

export function canTransitionNightShiftState(
  from: NightShiftState,
  to: NightShiftState,
  options?: { explicitRetry?: boolean; verificationPassed?: boolean }
): { allowed: boolean; reason?: string } {
  const allowedTargets = NIGHT_SHIFT_LEGAL_TRANSITIONS[from];
  if (!allowedTargets || !allowedTargets.has(to)) {
    return {
      allowed: false,
      reason: `Illegal Night Shift transition from "${from}" to "${to}".`,
    };
  }

  if (from === NightShiftState.FAILED && (to === NightShiftState.RETRYING || to === NightShiftState.QUEUED)) {
    if (!options?.explicitRetry) {
      return {
        allowed: false,
        reason: 'Re-queueing or retrying a FAILED task requires explicitRetry authorization.',
      };
    }
  }

  // Never allow entering COMPLETED without explicit verification confirmation.
  if (to === NightShiftState.COMPLETED && options?.verificationPassed === false) {
    return {
      allowed: false,
      reason: 'Cannot transition to COMPLETED when independent verification failed or was skipped.',
    };
  }

  return { allowed: true };
}

export function assertValidNightShiftTransition(
  from: NightShiftState,
  to: NightShiftState,
  options?: { explicitRetry?: boolean; verificationPassed?: boolean }
): void {
  const check = canTransitionNightShiftState(from, to, options);
  if (!check.allowed) {
    throw new Error(check.reason ?? `Illegal Night Shift transition: ${from} -> ${to}`);
  }
}

export interface FailureRecoveryDecision {
  kind: NightShiftFailureKind;
  retryable: boolean;
  recommendedNextState: NightShiftState;
  requiresHumanInput: boolean;
  userMessage: string;
}

const NON_RETRYABLE_FAILURES: ReadonlySet<NightShiftFailureKind> = new Set([
  'invalid_credentials',
  'budget_exhausted',
  'repo_conflict',
  'verification_failed',
  'invalid_model_output',
  'context_exhausted',
]);

export function classifyNightShiftFailure(
  kind: NightShiftFailureKind,
  options: { attemptCount: number; maxRetries: number; isDestructive?: boolean }
): FailureRecoveryDecision {
  if (options.isDestructive) {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.PAUSED,
      requiresHumanInput: true,
      userMessage: `Paused after ${kind}: destructive operations are never automatically retried.`,
    };
  }

  if (kind === 'invalid_credentials') {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.WAITING_FOR_APPROVAL,
      requiresHumanInput: true,
      userMessage: 'Credentials are missing, expired, or rejected. Re-authorize securely before resuming.',
    };
  }

  if (kind === 'budget_exhausted') {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.PAUSED,
      requiresHumanInput: true,
      userMessage: 'Budget limit reached. Checkpoint saved and task paused to prevent unapproved spend.',
    };
  }

  if (kind === 'repo_conflict') {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.WAITING_FOR_APPROVAL,
      requiresHumanInput: true,
      userMessage: 'Base branch commit drifted unexpectedly. Task paused for manual diff/base review.',
    };
  }

  if (kind === 'context_exhausted') {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.CHECKPOINTING,
      requiresHumanInput: false,
      userMessage: 'Context window exhausted. Save secret-redacted Smart Handoff checkpoint before continuing.',
    };
  }

  if (kind === 'verification_failed') {
    return {
      kind,
      retryable: false,
      recommendedNextState: NightShiftState.FAILED,
      requiresHumanInput: true,
      userMessage: 'Independent verification did not confirm task output. Completion withheld honestly.',
    };
  }

  const canRetry = !NON_RETRYABLE_FAILURES.has(kind) && options.attemptCount < options.maxRetries;
  if (canRetry) {
    return {
      kind,
      retryable: true,
      recommendedNextState: NightShiftState.RETRYING,
      requiresHumanInput: false,
      userMessage: `Transient failure (${kind}). Safe bounded retry ${options.attemptCount + 1}/${options.maxRetries} scheduled with backoff.`,
    };
  }

  return {
    kind,
    retryable: false,
    recommendedNextState: NightShiftState.FAILED,
    requiresHumanInput: true,
    userMessage: `Stopped after ${kind} (attempts ${options.attemptCount}/${options.maxRetries}). Checkpoint preserved for manual recovery.`,
  };
}

/**
 * Deterministic exponential backoff with bounded jitter for safe retries.
 */
export function computeNightShiftBackoffMs(
  attempt: number,
  baseMs = 5_000,
  capMs = 300_000,
  jitterSeed = Math.random()
): number {
  const safeAttempt = Math.max(1, Math.min(attempt, 10));
  const raw = Math.min(capMs, baseMs * Math.pow(2, safeAttempt - 1));
  const clampedJitter = Math.max(0, Math.min(1, jitterSeed));
  // Full jitter bounded between 50% and 100% of computed backoff
  return Math.round(raw * (0.5 + clampedJitter * 0.5));
}
