import { formatSafeToolError } from './toolSanitizer';

/**
 * Standardized execution runtime error codes returned to internal callers
 * and external AI hosts. Never carries raw credentials or stack traces.
 */
export enum ExecutionErrorCode {
  INVALID_TASK = 'INVALID_TASK',
  TASK_ALREADY_EXISTS = 'TASK_ALREADY_EXISTS',
  TASK_EXPIRED = 'TASK_EXPIRED',
  INVALID_TRANSITION = 'INVALID_TRANSITION',
  DEPENDENCY_CYCLE = 'DEPENDENCY_CYCLE',
  DEPENDENCY_NOT_COMPLETED = 'DEPENDENCY_NOT_COMPLETED',
  CAPABILITY_UNAVAILABLE = 'CAPABILITY_UNAVAILABLE',
  PERMISSION_REQUIRED = 'PERMISSION_REQUIRED',
  PERMISSION_EXPIRED = 'PERMISSION_EXPIRED',
  APPROVAL_REQUIRED = 'APPROVAL_REQUIRED',
  EXECUTION_TIMEOUT = 'EXECUTION_TIMEOUT',
  EXECUTION_CANCELLED = 'EXECUTION_CANCELLED',
  IDEMPOTENCY_CONFLICT = 'IDEMPOTENCY_CONFLICT',
  VERIFICATION_FAILED = 'VERIFICATION_FAILED',
  RECOVERY_REQUIRED = 'RECOVERY_REQUIRED',
  STORAGE_ERROR = 'STORAGE_ERROR',
  INTERNAL_EXECUTION_ERROR = 'INTERNAL_EXECUTION_ERROR',
}

export interface SerializedExecutionError {
  code: ExecutionErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, string | number | boolean | null>;
}

const DEFAULT_RETRYABLE_CODES = new Set<ExecutionErrorCode>([
  ExecutionErrorCode.EXECUTION_TIMEOUT,
  ExecutionErrorCode.STORAGE_ERROR,
]);

const NON_RETRYABLE_CODES = new Set<ExecutionErrorCode>([
  ExecutionErrorCode.INVALID_TASK,
  ExecutionErrorCode.TASK_ALREADY_EXISTS,
  ExecutionErrorCode.TASK_EXPIRED,
  ExecutionErrorCode.INVALID_TRANSITION,
  ExecutionErrorCode.DEPENDENCY_CYCLE,
  ExecutionErrorCode.DEPENDENCY_NOT_COMPLETED,
  ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
  ExecutionErrorCode.PERMISSION_REQUIRED,
  ExecutionErrorCode.PERMISSION_EXPIRED,
  ExecutionErrorCode.APPROVAL_REQUIRED,
  ExecutionErrorCode.EXECUTION_CANCELLED,
  ExecutionErrorCode.IDEMPOTENCY_CONFLICT,
  ExecutionErrorCode.VERIFICATION_FAILED,
  ExecutionErrorCode.RECOVERY_REQUIRED,
]);

const MAX_DETAIL_STRING_LEN = 240;

function sanitizeErrorDetails(
  raw?: Record<string, string | number | boolean | null>
): Record<string, string | number | boolean | null> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(raw).slice(0, 12)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey.includes('token') ||
      lowerKey.includes('key') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('password') ||
      lowerKey.includes('authorization')
    ) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (typeof value === 'string') {
      out[key] = formatSafeToolError(value, MAX_DETAIL_STRING_LEN);
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class ExecutionError extends Error {
  readonly code: ExecutionErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, string | number | boolean | null>;

  constructor(
    code: ExecutionErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      details?: Record<string, string | number | boolean | null>;
    }
  ) {
    const safeMessage = formatSafeToolError(message, 400);
    super(safeMessage);
    this.name = 'ExecutionError';
    this.code = code;
    this.retryable =
      options?.retryable !== undefined ? options.retryable : DEFAULT_RETRYABLE_CODES.has(code);
    this.details = sanitizeErrorDetails(options?.details);
  }

  toJSON(): SerializedExecutionError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isRetryableExecutionError(
  err: unknown,
  explicitRetryableCodes: readonly string[] = []
): boolean {
  if (err instanceof ExecutionError) {
    if (NON_RETRYABLE_CODES.has(err.code)) return false;
    if (explicitRetryableCodes.length > 0) {
      return err.retryable || explicitRetryableCodes.includes(err.code);
    }
    return err.retryable;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return false;
  }
  return false;
}

export function toExecutionError(
  err: unknown,
  fallbackCode: ExecutionErrorCode = ExecutionErrorCode.INTERNAL_EXECUTION_ERROR
): ExecutionError {
  if (err instanceof ExecutionError) {
    return err;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return new ExecutionError(ExecutionErrorCode.EXECUTION_CANCELLED, 'Execution was cancelled.', {
      retryable: false,
    });
  }
  const safeMsg = formatSafeToolError(err, 400);
  return new ExecutionError(fallbackCode, safeMsg || 'Execution failed.');
}

export function serializeExecutionError(
  err: unknown,
  fallbackCode: ExecutionErrorCode = ExecutionErrorCode.INTERNAL_EXECUTION_ERROR
): SerializedExecutionError {
  return toExecutionError(err, fallbackCode).toJSON();
}
