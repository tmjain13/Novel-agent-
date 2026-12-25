import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import { ApprovalStatus, RiskLevel } from './contracts';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import { POLICY_VERSION } from './permissionTypes';
import { ApprovalReferenceRecord, TaskStore, TaskStoreService } from './taskStore';

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;

export interface CanonicalApprovalBinding {
  userId: string;
  clientId: string;
  sessionId: string | null;
  taskId: string;
  stepId: string;
  connectorId: string;
  capabilityId: string;
  action: string;
  resource: string;
  input: Record<string, unknown>;
  resourceVersion?: string | null;
  policyVersion?: string;
}

export interface ExtendedApprovalRecord extends ApprovalReferenceRecord {
  userId: string;
  sessionId: string | null;
  connectorId: string;
  capabilityId: string;
  resourceVersion: string | null;
  policyVersion: string;
  reversible: boolean;
  consequences: string;
  singleUse: true;
  consumedAt: number | null;
  revokedAt: number | null;
  clientName: string;
}

/**
 * Unforgeable RAM-only human approval proof issued exclusively by trusted UI interaction.
 * Cannot be constructed from plain JSON or forged by an external MCP/AI caller.
 */
const humanContextRegistry = new WeakSet<HumanApprovalContext>();
const validApprovalProofRegistry = new WeakMap<HumanApprovalProof, { approvalId: string; requestHash: string; userId: string; clientId: string; taskId: string; stepId: string }>();

export class HumanApprovalContext {
  readonly userId: string;
  readonly issuedAt: number;
  private constructor(userId: string) {
    this.userId = userId;
    this.issuedAt = Date.now();
  }
  static _issue(userId: string): HumanApprovalContext {
    const ctx = new HumanApprovalContext(userId);
    humanContextRegistry.add(ctx);
    return ctx;
  }
}

export class HumanApprovalProof {
  readonly approvalId: string;
  readonly issuedAt: number;
  private constructor(approvalId: string) {
    this.approvalId = approvalId;
    this.issuedAt = Date.now();
  }
  static _issue(
    approvalId: string,
    binding: { requestHash: string; userId: string; clientId: string; taskId: string; stepId: string }
  ): HumanApprovalProof {
    const proof = new HumanApprovalProof(approvalId);
    validApprovalProofRegistry.set(proof, { approvalId, ...binding });
    return proof;
  }
}

/**
 * Issues a trusted human-interaction context.
 * Call ONLY inside authenticated local user UI event handlers (never from MCP/AI payloads).
 */
export function createHumanApprovalContext(userId: string): HumanApprovalContext {
  if (!userId || !userId.trim()) {
    throw new ExecutionError(
      ExecutionErrorCode.PERMISSION_REQUIRED,
      'Authenticated userId is required for human approval context.',
      { retryable: false }
    );
  }
  return HumanApprovalContext._issue(userId.trim());
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

export async function computeCanonicalApprovalHash(binding: CanonicalApprovalBinding): Promise<string> {
  const canonical = canonicalStringify({
    userId: binding.userId,
    clientId: binding.clientId,
    sessionId: binding.sessionId ?? null,
    taskId: binding.taskId,
    stepId: binding.stepId,
    connectorId: binding.connectorId,
    capabilityId: binding.capabilityId,
    action: binding.action,
    resource: binding.resource,
    input: binding.input ?? {},
    resourceVersion: binding.resourceVersion ?? null,
    policyVersion: binding.policyVersion ?? POLICY_VERSION,
  });
  const bytes = new TextEncoder().encode(canonical);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateApprovalId(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  }
  return `appr_${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * Independent Human Approval Service.
 * - External AI cannot approve its own requests.
 * - Every approval is single-use and SHA-256 hash-bound to exact user, client, session,
 *   task, step, connector, capability, action, resource, input, version, and policy.
 * - Never stores OAuth tokens or API keys.
 */
export class ApprovalService {
  private readonly store: TaskStore;
  private readonly audit: AgentAuditLog;
  private readonly nowFn: () => number;
  // Extended metadata cache synced with ApprovalReferenceRecord in novel_agent_exec_db v1
  private readonly extendedCache = new Map<string, ExtendedApprovalRecord>();
  private readonly proofsByApprovalId = new Map<string, HumanApprovalProof>();
  private readonly consumingIds = new Set<string>();

  constructor(options?: {
    store?: TaskStore;
    audit?: AgentAuditLog;
    now?: () => number;
  }) {
    this.store = options?.store ?? TaskStoreService;
    this.audit = options?.audit ?? defaultAgentAuditLog;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  async createApprovalRequest(input: {
    approvalId?: string;
    binding: CanonicalApprovalBinding;
    riskLevel: RiskLevel;
    reversible: boolean;
    consequences: string;
    clientName?: string;
    reason?: string;
    ttlMs?: number;
  }): Promise<ExtendedApprovalRecord> {
    const now = this.nowFn();
    const approvalId = input.approvalId ?? generateApprovalId();
    const requestHash = await computeCanonicalApprovalHash(input.binding);
    const ttl = Math.max(30_000, Math.min(input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS, 60 * 60 * 1000));

    const record: ExtendedApprovalRecord = {
      approvalId,
      taskId: input.binding.taskId,
      stepId: input.binding.stepId,
      clientId: input.binding.clientId,
      resource: input.binding.resource,
      action: input.binding.action,
      requestHash,
      riskLevel: input.riskLevel,
      status: ApprovalStatus.Pending,
      createdAt: now,
      expiresAt: now + ttl,
      decidedAt: null,
      reason: input.reason ?? input.consequences,
      userId: input.binding.userId,
      sessionId: input.binding.sessionId ?? null,
      connectorId: input.binding.connectorId,
      capabilityId: input.binding.capabilityId,
      resourceVersion: input.binding.resourceVersion ?? null,
      policyVersion: input.binding.policyVersion ?? POLICY_VERSION,
      reversible: input.reversible,
      consequences: input.consequences,
      singleUse: true,
      consumedAt: null,
      revokedAt: null,
      clientName: input.clientName || input.binding.clientId,
    };

    await this.store.saveApprovalRef(this.toBaseRecord(record));
    this.extendedCache.set(approvalId, record);

    await this.audit.record({
      auditType: AgentAuditEventType.ApprovalRequested,
      userId: record.userId,
      clientId: record.clientId,
      taskId: record.taskId,
      stepId: record.stepId,
      connectorId: record.connectorId,
      capabilityId: record.capabilityId,
      decision: 'pending',
      metadata: {
        approvalId: record.approvalId,
        riskLevel: record.riskLevel,
        resource: record.resource,
        expiresAt: record.expiresAt,
      },
    });
    return { ...record };
  }

  async getApproval(approvalId: string): Promise<ExtendedApprovalRecord | null> {
    const cached = this.extendedCache.get(approvalId);
    const base = await this.store.getApprovalRef(approvalId);
    if (!base) return null;
    if (cached) {
      return { ...cached, status: base.status, decidedAt: base.decidedAt };
    }
    // Reconstruct minimal metadata from persisted v1 ApprovalReferenceRecord after reload
    return {
      ...base,
      userId: 'local_user',
      sessionId: null,
      connectorId: 'unknown',
      capabilityId: base.action,
      resourceVersion: null,
      policyVersion: POLICY_VERSION,
      reversible: false,
      consequences: base.reason || 'Human approval required.',
      singleUse: true,
      consumedAt: base.status === ApprovalStatus.Consumed ? base.decidedAt : null,
      revokedAt: null,
      clientName: base.clientId,
    };
  }

  async getPendingApprovals(filter?: {
    userId?: string;
    clientId?: string;
    taskId?: string;
  }): Promise<ExtendedApprovalRecord[]> {
    const now = this.nowFn();
    let list: ExtendedApprovalRecord[] = [];
    if (filter?.taskId) {
      const refs = await this.store.listTaskApprovalRefs(filter.taskId);
      for (const r of refs) {
        const ext = await this.getApproval(r.approvalId);
        if (ext) list.push(ext);
      }
    } else {
      for (const id of this.extendedCache.keys()) {
        const ext = await this.getApproval(id);
        if (ext) list.push(ext);
      }
    }

    const active: ExtendedApprovalRecord[] = [];
    for (const item of list) {
      if (item.status !== ApprovalStatus.Pending) continue;
      if (item.expiresAt <= now) {
        await this.markExpired(item);
        continue;
      }
      if (filter?.userId && item.userId !== filter.userId) continue;
      if (filter?.clientId && item.clientId !== filter.clientId) continue;
      active.push(item);
    }
    active.sort((a, b) => b.createdAt - a.createdAt);
    return active;
  }

  async getApprovalHistory(filter?: { userId?: string; clientId?: string; taskId?: string }): Promise<ExtendedApprovalRecord[]> {
    const list: ExtendedApprovalRecord[] = [];
    if (filter?.taskId) {
      const refs = await this.store.listTaskApprovalRefs(filter.taskId);
      for (const r of refs) {
        const ext = await this.getApproval(r.approvalId);
        if (ext) list.push(ext);
      }
    } else {
      for (const id of this.extendedCache.keys()) {
        const ext = await this.getApproval(id);
        if (ext) list.push(ext);
      }
    }
    return list
      .filter((item) => {
        if (filter?.userId && item.userId !== filter.userId) return false;
        if (filter?.clientId && item.clientId !== filter.clientId) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Accepts a pending approval ONLY with an unforgeable HumanApprovalContext.
   */
  async acceptApproval(
    approvalId: string,
    humanContext: HumanApprovalContext
  ): Promise<{ approval: ExtendedApprovalRecord; proof: HumanApprovalProof }> {
    this.assertHumanContext(humanContext);
    const record = await this.getApproval(approvalId);
    if (!record) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" not found.`,
        { retryable: false }
      );
    }
    if (record.userId !== humanContext.userId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Cannot approve a request belonging to another user.',
        { retryable: false }
      );
    }
    const now = this.nowFn();
    if (record.expiresAt <= now) {
      await this.markExpired(record);
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_EXPIRED,
        `Approval "${approvalId}" has expired.`,
        { retryable: false }
      );
    }
    if (record.revokedAt !== null || record.status === ApprovalStatus.Rejected) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" was rejected or revoked.`,
        { retryable: false }
      );
    }
    if (record.status === ApprovalStatus.Consumed) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" has already been consumed (single-use).`,
        { retryable: false }
      );
    }
    if (record.status !== ApprovalStatus.Pending) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" is not pending (status: ${record.status}).`,
        { retryable: false }
      );
    }

    const updated: ExtendedApprovalRecord = {
      ...record,
      status: ApprovalStatus.Approved,
      decidedAt: now,
    };
    await this.store.updateApprovalRef(approvalId, {
      status: ApprovalStatus.Approved,
      decidedAt: now,
    });
    this.extendedCache.set(approvalId, updated);

    const proof = HumanApprovalProof._issue(approvalId, {
      requestHash: updated.requestHash,
      userId: updated.userId,
      clientId: updated.clientId,
      taskId: updated.taskId,
      stepId: updated.stepId ?? '',
    });
    this.proofsByApprovalId.set(approvalId, proof);

    await this.audit.record({
      auditType: AgentAuditEventType.ApprovalAccepted,
      userId: humanContext.userId,
      clientId: updated.clientId,
      taskId: updated.taskId,
      stepId: updated.stepId,
      connectorId: updated.connectorId,
      capabilityId: updated.capabilityId,
      decision: 'approved',
      metadata: { approvalId, riskLevel: updated.riskLevel, resource: updated.resource },
    });

    return { approval: { ...updated }, proof };
  }

  async rejectApproval(
    approvalId: string,
    humanContext: HumanApprovalContext,
    reason = 'Rejected by user.'
  ): Promise<ExtendedApprovalRecord> {
    this.assertHumanContext(humanContext);
    const record = await this.getApproval(approvalId);
    if (!record) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" not found.`,
        { retryable: false }
      );
    }
    if (record.userId !== humanContext.userId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Cannot reject a request belonging to another user.',
        { retryable: false }
      );
    }
    const now = this.nowFn();
    const updated: ExtendedApprovalRecord = {
      ...record,
      status: ApprovalStatus.Rejected,
      decidedAt: now,
      reason,
    };
    await this.store.updateApprovalRef(approvalId, {
      status: ApprovalStatus.Rejected,
      decidedAt: now,
      reason,
    });
    this.proofsByApprovalId.delete(approvalId);
    this.extendedCache.set(approvalId, updated);

    await this.audit.record({
      auditType: AgentAuditEventType.ApprovalRejected,
      userId: humanContext.userId,
      clientId: updated.clientId,
      taskId: updated.taskId,
      stepId: updated.stepId,
      connectorId: updated.connectorId,
      capabilityId: updated.capabilityId,
      decision: 'rejected',
      metadata: { approvalId, reason },
    });
    return { ...updated };
  }

  async revokeApproval(
    approvalId: string,
    humanContext: HumanApprovalContext
  ): Promise<ExtendedApprovalRecord> {
    this.assertHumanContext(humanContext);
    const record = await this.getApproval(approvalId);
    if (!record) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" not found.`,
        { retryable: false }
      );
    }
    if (record.userId !== humanContext.userId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Cannot revoke an approval belonging to another user.',
        { retryable: false }
      );
    }
    const now = this.nowFn();
    const updated: ExtendedApprovalRecord = {
      ...record,
      status: ApprovalStatus.Rejected,
      revokedAt: now,
      decidedAt: now,
      reason: 'Revoked by user.',
    };
    await this.store.updateApprovalRef(approvalId, {
      status: ApprovalStatus.Rejected,
      decidedAt: now,
      reason: 'Revoked by user.',
    });
    this.proofsByApprovalId.delete(approvalId);
    this.extendedCache.set(approvalId, updated);

    await this.audit.record({
      auditType: AgentAuditEventType.ApprovalRevoked,
      userId: humanContext.userId,
      clientId: updated.clientId,
      taskId: updated.taskId,
      stepId: updated.stepId,
      connectorId: updated.connectorId,
      capabilityId: updated.capabilityId,
      decision: 'revoked',
      metadata: { approvalId },
    });
    return { ...updated };
  }

  hasIssuedHumanProof(approvalId: string): boolean {
    const proof = this.proofsByApprovalId.get(approvalId);
    return Boolean(proof && validApprovalProofRegistry.has(proof));
  }

  verifyHumanProof(
    proof: HumanApprovalProof | undefined,
    expected: { approvalId: string; requestHash: string; clientId: string; taskId: string; stepId: string }
  ): boolean {
    if (!proof || typeof proof !== 'object') return false;
    const entry = validApprovalProofRegistry.get(proof);
    if (!entry) return false;
    return (
      entry.approvalId === expected.approvalId &&
      entry.requestHash === expected.requestHash &&
      entry.clientId === expected.clientId &&
      entry.taskId === expected.taskId &&
      entry.stepId === expected.stepId
    );
  }

  /**
   * Validates that an approval matches the exact canonical request hash, identity, session,
   * resource, version, and expiry, AND that it originated from a genuine human approval.
   */
  async validateApprovalForExecution(
    approvalId: string,
    binding: CanonicalApprovalBinding,
    proof?: HumanApprovalProof
  ): Promise<ExtendedApprovalRecord> {
    const record = await this.getApproval(approvalId);
    if (!record) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" not found.`,
        { retryable: false }
      );
    }
    const now = this.nowFn();
    if (record.expiresAt <= now) {
      await this.markExpired(record);
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_EXPIRED,
        `Approval "${approvalId}" has expired.`,
        { retryable: false }
      );
    }
    if (record.status === ApprovalStatus.Consumed) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" has already been consumed.`,
        { retryable: false }
      );
    }
    if (record.revokedAt !== null || record.status !== ApprovalStatus.Approved) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" is not approved (status: ${record.status}).`,
        { retryable: false }
      );
    }
    if (record.clientId !== binding.clientId || record.userId !== binding.userId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Approval "${approvalId}" belongs to a different user or client.`,
        { retryable: false }
      );
    }
    if (record.sessionId !== (binding.sessionId ?? null)) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Approval "${approvalId}" is bound to a different session.`,
        { retryable: false }
      );
    }
    if (record.resource !== binding.resource || record.action !== binding.action) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" does not match target resource or action.`,
        { retryable: false }
      );
    }
    const expectedHash = await computeCanonicalApprovalHash(binding);
    if (record.requestHash !== expectedHash) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" request hash mismatch (payload changed after approval).`,
        { retryable: false }
      );
    }

    const storedProof = proof ?? this.proofsByApprovalId.get(approvalId);
    if (
      !this.verifyHumanProof(storedProof, {
        approvalId,
        requestHash: expectedHash,
        clientId: binding.clientId,
        taskId: binding.taskId,
        stepId: binding.stepId,
      })
    ) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" lacks a verified human authorization proof.`,
        { retryable: false }
      );
    }

    return record;
  }

  /**
   * Validates and immediately consumes a single-use human approval before execution.
   */
  async consumeApproval(
    approvalId: string,
    binding: CanonicalApprovalBinding,
    proof?: HumanApprovalProof
  ): Promise<ExtendedApprovalRecord> {
    if (this.consumingIds.has(approvalId)) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        `Approval "${approvalId}" is already being consumed.`,
        { retryable: false }
      );
    }
    this.consumingIds.add(approvalId);
    try {
      const validated = await this.validateApprovalForExecution(approvalId, binding, proof);
      const now = this.nowFn();
      const updated: ExtendedApprovalRecord = {
        ...validated,
        status: ApprovalStatus.Consumed,
        decidedAt: now,
        consumedAt: now,
      };
      // Invalidate RAM proof immediately before async persistence to eliminate double-consume window
      this.proofsByApprovalId.delete(approvalId);
      this.extendedCache.set(approvalId, updated);
      await this.store.updateApprovalRef(approvalId, {
        status: ApprovalStatus.Consumed,
        decidedAt: now,
      });

      await this.audit.record({
        auditType: AgentAuditEventType.ApprovalConsumed,
        userId: updated.userId,
        clientId: updated.clientId,
        taskId: updated.taskId,
        stepId: updated.stepId,
        connectorId: updated.connectorId,
        capabilityId: updated.capabilityId,
        decision: 'consumed',
        metadata: { approvalId, singleUse: true },
      });
      return updated;
    } finally {
      this.consumingIds.delete(approvalId);
    }
  }

  private async markExpired(record: ExtendedApprovalRecord): Promise<void> {
    const updated: ExtendedApprovalRecord = {
      ...record,
      status: ApprovalStatus.Expired,
      decidedAt: this.nowFn(),
    };
    await this.store.updateApprovalRef(record.approvalId, {
      status: ApprovalStatus.Expired,
      decidedAt: updated.decidedAt,
    });
    this.proofsByApprovalId.delete(record.approvalId);
    this.extendedCache.set(record.approvalId, updated);
    await this.audit.record({
      auditType: AgentAuditEventType.ApprovalExpired,
      userId: record.userId,
      clientId: record.clientId,
      taskId: record.taskId,
      stepId: record.stepId,
      connectorId: record.connectorId,
      capabilityId: record.capabilityId,
      decision: 'expired',
      metadata: { approvalId: record.approvalId },
    });
  }

  private assertHumanContext(ctx: HumanApprovalContext): void {
    if (!ctx || typeof ctx !== 'object' || !humanContextRegistry.has(ctx)) {
      throw new ExecutionError(
        ExecutionErrorCode.APPROVAL_REQUIRED,
        'Human approval action requires a verified human interaction context.',
        { retryable: false }
      );
    }
  }

  private toBaseRecord(record: ExtendedApprovalRecord): ApprovalReferenceRecord {
    return {
      approvalId: record.approvalId,
      taskId: record.taskId,
      stepId: record.stepId,
      clientId: record.clientId,
      resource: record.resource,
      action: record.action,
      requestHash: record.requestHash,
      riskLevel: record.riskLevel,
      status: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      decidedAt: record.decidedAt,
      reason: record.reason,
    };
  }
}

export const defaultApprovalService = new ApprovalService();
