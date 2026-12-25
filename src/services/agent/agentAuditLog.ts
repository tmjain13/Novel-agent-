import { ExecutionEventType } from './executionEvents';
import { POLICY_VERSION } from './permissionTypes';
import { TaskStore, TaskStoreService } from './taskStore';
import { formatSafeToolError } from './toolSanitizer';

export const AUDIT_TASK_BUCKET_ID = '__agent_security_audit__';

export enum AgentAuditEventType {
  PermissionGranted = 'permission_granted',
  PermissionDenied = 'permission_denied',
  PermissionRevoked = 'permission_revoked',
  PermissionRequested = 'permission_requested',
  ApprovalRequested = 'approval_requested',
  ApprovalAccepted = 'approval_accepted',
  ApprovalRejected = 'approval_rejected',
  ApprovalExpired = 'approval_expired',
  ApprovalRevoked = 'approval_revoked',
  ApprovalConsumed = 'approval_consumed',
  ConnectorRegistered = 'connector_registered',
  ConnectorDisconnected = 'connector_disconnected',
  CapabilityEnabled = 'capability_enabled',
  CapabilityDisabled = 'capability_disabled',
  CapabilityExecuted = 'capability_executed',
  ExecutionBlocked = 'execution_blocked',
}

export interface AgentAuditRecord {
  eventId: string;
  auditType: AgentAuditEventType;
  userId: string;
  clientId: string;
  taskId: string | null;
  stepId: string | null;
  connectorId: string | null;
  capabilityId: string | null;
  timestamp: number;
  decision: string;
  policyVersion: string;
  metadata: Record<string, string | number | boolean | null>;
}

const SENSITIVE_AUDIT_KEYS =
  /(api[_-]?key|oauth[_-]?token|access[_-]?token|refresh[_-]?token|password|secret|authorization|cookie|bearer|private[_-]?content|manuscript|chapter[_-]?content|prose|body|raw[_-]?payload|content[_-]?diff|token)/i;

const MAX_AUDIT_METADATA_BYTES = 1536;

function generateAuditEventId(timestamp: number): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  }
  const suffix = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `audit_${timestamp.toString(36)}_${suffix}`;
}

export function sanitizeAuditMetadata(
  raw?: Record<string, unknown>
): Record<string, string | number | boolean | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_AUDIT_KEYS.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      out[key] = Number.isFinite(value as number) || typeof value !== 'number' ? (value as number | boolean | null) : null;
    } else if (typeof value === 'string') {
      out[key] = formatSafeToolError(value, 240);
    } else if (value !== undefined) {
      out[key] = formatSafeToolError(JSON.stringify(value), 240);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(out)).byteLength > MAX_AUDIT_METADATA_BYTES) {
    return { truncated: true };
  }
  return out;
}

/**
 * Append-only security & permission audit log backed by novel_agent_exec_db v1 `events` store.
 * Note: Browser-local IndexedDB is append-only by application policy, NOT cryptographically
 * tamper-proof against a user or script with full browser dev-tools control over IndexedDB.
 */
export class AgentAuditLog {
  private readonly store: TaskStore;
  private readonly nowFn: () => number;

  constructor(options?: { store?: TaskStore; now?: () => number }) {
    this.store = options?.store ?? TaskStoreService;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  async record(input: {
    auditType: AgentAuditEventType;
    userId: string;
    clientId: string;
    taskId?: string | null;
    stepId?: string | null;
    connectorId?: string | null;
    capabilityId?: string | null;
    decision: string;
    policyVersion?: string;
    metadata?: Record<string, unknown>;
  }): Promise<AgentAuditRecord> {
    const timestamp = this.nowFn();
    const eventId = generateAuditEventId(timestamp);
    const safeMetadata = sanitizeAuditMetadata(input.metadata);
    const policyVersion = input.policyVersion ?? POLICY_VERSION;
    const safeDecision = formatSafeToolError(input.decision, 180);

    const record: AgentAuditRecord = {
      eventId,
      auditType: input.auditType,
      userId: input.userId || 'local_user',
      clientId: input.clientId || 'local_ui',
      taskId: input.taskId ?? null,
      stepId: input.stepId ?? null,
      connectorId: input.connectorId ?? null,
      capabilityId: input.capabilityId ?? null,
      timestamp,
      decision: safeDecision,
      policyVersion,
      metadata: safeMetadata,
    };

    const eventType = this.mapToExecutionEventType(input.auditType);

    await this.store.recordTaskEvent({
      eventId,
      taskId: AUDIT_TASK_BUCKET_ID,
      stepId: record.stepId,
      type: eventType,
      timestamp,
      previousState: null,
      nextState: null,
      reason: safeDecision,
      metadata: {
        auditRecord: true,
        auditType: record.auditType,
        userId: record.userId,
        clientId: record.clientId,
        subjectTaskId: record.taskId,
        connectorId: record.connectorId,
        capabilityId: record.capabilityId,
        decision: record.decision,
        policyVersion: record.policyVersion,
        ...safeMetadata,
      },
    });

    return record;
  }

  async list(filter?: {
    userId?: string;
    clientId?: string;
    taskId?: string;
    auditType?: AgentAuditEventType;
    limit?: number;
  }): Promise<AgentAuditRecord[]> {
    const events = await this.store.getTaskEvents(AUDIT_TASK_BUCKET_ID, 200);
    const records: AgentAuditRecord[] = [];
    for (const evt of events) {
      const m = evt.metadata as Record<string, unknown> | undefined;
      if (!m || m.auditRecord !== true) continue;
      const item: AgentAuditRecord = {
        eventId: evt.eventId,
        auditType: String(m.auditType) as AgentAuditEventType,
        userId: String(m.userId || 'local_user'),
        clientId: String(m.clientId || 'local_ui'),
        taskId: typeof m.subjectTaskId === 'string' ? m.subjectTaskId : null,
        stepId: evt.stepId ?? null,
        connectorId: typeof m.connectorId === 'string' ? m.connectorId : null,
        capabilityId: typeof m.capabilityId === 'string' ? m.capabilityId : null,
        timestamp: evt.timestamp,
        decision: String(m.decision || evt.reason),
        policyVersion: String(m.policyVersion || POLICY_VERSION),
        metadata: sanitizeAuditMetadata(
          Object.fromEntries(
            Object.entries(m).filter(
              ([k]) =>
                ![
                  'auditRecord',
                  'auditType',
                  'userId',
                  'clientId',
                  'subjectTaskId',
                  'connectorId',
                  'capabilityId',
                  'decision',
                  'policyVersion',
                ].includes(k)
            )
          )
        ),
      };
      if (filter?.userId && item.userId !== filter.userId) continue;
      if (filter?.clientId && item.clientId !== filter.clientId) continue;
      if (filter?.taskId && item.taskId !== filter.taskId) continue;
      if (filter?.auditType && item.auditType !== filter.auditType) continue;
      records.push(item);
    }
    records.sort((a, b) => b.timestamp - a.timestamp);
    if (filter?.limit && filter.limit > 0) {
      return records.slice(0, filter.limit);
    }
    return records;
  }

  private mapToExecutionEventType(auditType: AgentAuditEventType): ExecutionEventType {
    switch (auditType) {
      case AgentAuditEventType.ExecutionBlocked:
      case AgentAuditEventType.PermissionDenied:
      case AgentAuditEventType.ApprovalRejected:
        return ExecutionEventType.StepFailed;
      case AgentAuditEventType.CapabilityExecuted:
        return ExecutionEventType.StepCompleted;
      case AgentAuditEventType.ApprovalRequested:
      case AgentAuditEventType.PermissionRequested:
        return ExecutionEventType.TaskPaused;
      case AgentAuditEventType.ApprovalExpired:
      case AgentAuditEventType.ApprovalRevoked:
      case AgentAuditEventType.PermissionRevoked:
      case AgentAuditEventType.ConnectorDisconnected:
      case AgentAuditEventType.CapabilityDisabled:
        return ExecutionEventType.TaskCancelled;
      default:
        return ExecutionEventType.VerificationCompleted;
    }
  }
}

export const defaultAgentAuditLog = new AgentAuditLog();
