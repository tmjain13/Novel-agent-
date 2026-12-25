import { TaskStatus } from './contracts';
import { formatSafeToolError } from './toolSanitizer';

export enum ExecutionEventType {
  TaskCreated = 'task_created',
  TaskValidated = 'task_validated',
  TaskReady = 'task_ready',
  TaskStarted = 'task_started',
  StepStarted = 'step_started',
  StepCompleted = 'step_completed',
  StepFailed = 'step_failed',
  TaskPaused = 'task_paused',
  TaskResumed = 'task_resumed',
  TaskCancelRequested = 'task_cancel_requested',
  TaskCancelled = 'task_cancelled',
  TaskCompleted = 'task_completed',
  TaskFailed = 'task_failed',
  VerificationCompleted = 'verification_completed',
  RecoveryRequired = 'recovery_required',
}

export type SafeEventMetadata = Record<string, string | number | boolean | null>;

export interface ExecutionEvent {
  eventId: string;
  taskId: string;
  stepId: string | null;
  type: ExecutionEventType;
  timestamp: number;
  previousState: TaskStatus | null;
  nextState: TaskStatus | null;
  reason: string;
  metadata?: SafeEventMetadata;
}

const MAX_EVENT_REASON_CHARS = 360;
const MAX_EVENT_METADATA_KEYS = 16;
const MAX_EVENT_METADATA_STRING_CHARS = 240;
const MAX_EVENT_METADATA_BYTES = 2_048;

const SENSITIVE_KEY_PATTERN = /(api[_-]?key|oauth|access[_-]?token|refresh[_-]?token|bearer|token|password|secret|authorization|credential)/i;

let eventCounter = 0;

function generateEventId(): string {
  eventCounter += 1;
  const rand =
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `evt-${Date.now().toString(36)}-${rand}-${eventCounter.toString(36)}`;
}

/**
 * Strips credential-bearing keys, redacts secret-like strings, and enforces
 * bounded size so execution event logs can never leak secrets or manuscripts.
 */
export function sanitizeEventMetadata(raw?: Record<string, unknown>): SafeEventMetadata | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const sanitized: SafeEventMetadata = {};
  const entries = Object.entries(raw).slice(0, MAX_EVENT_METADATA_KEYS);

  for (const [key, value] of entries) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED]';
      continue;
    }
    if (typeof value === 'string') {
      sanitized[key] = formatSafeToolError(value, MAX_EVENT_METADATA_STRING_CHARS);
    } else if (typeof value === 'number') {
      sanitized[key] = Number.isFinite(value) ? value : null;
    } else if (typeof value === 'boolean' || value === null) {
      sanitized[key] = value;
    } else if (value !== undefined) {
      sanitized[key] = '[omitted_complex_value]';
    }
  }

  const keys = Object.keys(sanitized);
  if (keys.length === 0) return undefined;

  const serialized = JSON.stringify(sanitized);
  if (new TextEncoder().encode(serialized).byteLength > MAX_EVENT_METADATA_BYTES) {
    return { truncated: true, originalKeyCount: keys.length };
  }
  return sanitized;
}

export function createExecutionEvent(params: {
  taskId: string;
  stepId?: string | null;
  type: ExecutionEventType;
  previousState?: TaskStatus | null;
  nextState?: TaskStatus | null;
  reason: string;
  metadata?: Record<string, unknown>;
  timestamp?: number;
}): ExecutionEvent {
  const safeMetadata = sanitizeEventMetadata(params.metadata);
  return {
    eventId: generateEventId(),
    taskId: params.taskId,
    stepId: params.stepId ?? null,
    type: params.type,
    timestamp: params.timestamp ?? Date.now(),
    previousState: params.previousState ?? null,
    nextState: params.nextState ?? null,
    reason: formatSafeToolError(params.reason, MAX_EVENT_REASON_CHARS),
    ...(safeMetadata ? { metadata: safeMetadata } : {}),
  };
}
