import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import { RiskLevel, VerificationStatus } from './contracts';
import { PermissionChecker } from './executionAdapters';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import {
  CapabilityAccessMode,
  GranularPermissionGrant,
  PendingPermissionRequest,
  PERMISSION_LEVEL_RANK,
  PermissionDecisionOutcome,
  PermissionEvaluationInput,
  PermissionEvaluationResult,
  PermissionLevel,
  POLICY_VERSION,
} from './permissionTypes';
import {
  classifyOperationRisk,
  isRiskWithinCeiling,
  matchesResourceScope,
} from './policyEvaluator';
import { TaskStore, TaskStoreService } from './taskStore';

export const PERMISSION_GRANTS_BUCKET_ID = '__permission_grants__';
export const PERMISSION_REQUESTS_BUCKET_ID = '__permission_requests__';

function generateId(prefix: string): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${hex}`;
}

export interface GrantPermissionInput {
  grantId?: string;
  userId: string;
  clientId: string;
  connectorId: string;
  capabilityId: string;
  resourceScope: string;
  allowedActions: string[];
  permissionLevel: PermissionLevel;
  riskLevel: RiskLevel;
  durationMs: number;
  approvalReference?: string | null;
  maxUses?: number | null;
  sessionBinding?: string | null;
}

export interface RequestPermissionInput {
  userId: string;
  clientId: string;
  sessionId?: string | null;
  connectorId: string;
  capabilityId: string;
  action: string;
  resourceScope: string;
  requestedPermission: PermissionLevel;
  riskLevel: RiskLevel;
  reason: string;
  durationMs?: number;
}

/**
 * Granular, fail-closed Permission Engine.
 * Persists grants in novel_agent_exec_db v1 `artifacts` store using dedicated bucket IDs
 * so no IndexedDB schema migration is needed and zero credentials are ever persisted.
 */
export class PermissionEngine {
  private readonly store: TaskStore;
  private readonly audit: AgentAuditLog;
  private readonly nowFn: () => number;

  constructor(options?: {
    store?: TaskStore;
    audit?: AgentAuditLog;
    now?: () => number;
  }) {
    this.store = options?.store ?? TaskStoreService;
    this.audit = options?.audit ?? defaultAgentAuditLog;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  async grantPermission(input: GrantPermissionInput): Promise<GranularPermissionGrant> {
    if (!input.userId?.trim() || !input.clientId?.trim() || !input.connectorId?.trim() || !input.capabilityId?.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Permission grant requires userId, clientId, connectorId, and capabilityId.',
        { retryable: false }
      );
    }
    if (!input.resourceScope?.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Permission grant requires an explicit resourceScope.',
        { retryable: false }
      );
    }
    if (input.allowedActions.length === 0) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Permission grant must declare at least one allowed action.',
        { retryable: false }
      );
    }
    if (input.permissionLevel === PermissionLevel.SensitiveAction && (input.maxUses === null || input.maxUses === undefined)) {
      // Sensitive actions are never permanent broad permissions.
      input = { ...input, maxUses: 1 };
    }
    if (input.durationMs <= 0) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Permission grant durationMs must be positive.',
        { retryable: false }
      );
    }

    const now = this.nowFn();
    const cappedDuration =
      input.permissionLevel === PermissionLevel.SensitiveAction
        ? Math.min(input.durationMs, 15 * 60 * 1000)
        : Math.min(input.durationMs, 30 * 24 * 60 * 60 * 1000);

    const grant: GranularPermissionGrant = {
      grantId: input.grantId ?? generateId('grant'),
      userId: input.userId.trim(),
      clientId: input.clientId.trim(),
      connectorId: input.connectorId.trim(),
      capabilityId: input.capabilityId.trim(),
      resourceScope: input.resourceScope.trim(),
      allowedActions: Array.from(new Set(input.allowedActions.map((a) => a.trim()).filter(Boolean))),
      permissionLevel: input.permissionLevel,
      riskLevel: input.riskLevel,
      grantedAt: now,
      expiresAt: now + cappedDuration,
      revokedAt: null,
      approvalReference: input.approvalReference ?? null,
      maxUses: input.maxUses ?? null,
      useCount: 0,
      sessionBinding: input.sessionBinding ?? null,
    };

    await this.persistGrant(grant);
    await this.audit.record({
      auditType: AgentAuditEventType.PermissionGranted,
      userId: grant.userId,
      clientId: grant.clientId,
      connectorId: grant.connectorId,
      capabilityId: grant.capabilityId,
      decision: 'allow',
      metadata: {
        grantId: grant.grantId,
        permissionLevel: grant.permissionLevel,
        resourceScope: grant.resourceScope,
        riskLevel: grant.riskLevel,
        expiresAt: grant.expiresAt,
        maxUses: grant.maxUses,
      },
    });
    return { ...grant, allowedActions: [...grant.allowedActions] };
  }

  async revokePermission(grantId: string, actorUserId: string): Promise<GranularPermissionGrant> {
    const grant = await this.getGrant(grantId);
    if (!grant) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Permission grant "${grantId}" not found.`,
        { retryable: false }
      );
    }
    if (grant.userId !== actorUserId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        'Cannot revoke a permission grant owned by another user.',
        { retryable: false }
      );
    }
    const updated: GranularPermissionGrant = {
      ...grant,
      revokedAt: this.nowFn(),
    };
    await this.persistGrant(updated);
    await this.audit.record({
      auditType: AgentAuditEventType.PermissionRevoked,
      userId: actorUserId,
      clientId: grant.clientId,
      connectorId: grant.connectorId,
      capabilityId: grant.capabilityId,
      decision: 'revoked',
      metadata: { grantId: grant.grantId },
    });
    return updated;
  }

  async getGrant(grantId: string): Promise<GranularPermissionGrant | null> {
    const record = await this.store.getArtifact(grantId);
    if (!record || record.taskId !== PERMISSION_GRANTS_BUCKET_ID) return null;
    try {
      return JSON.parse(record.contentRef) as GranularPermissionGrant;
    } catch {
      return null;
    }
  }

  async listGrants(filter?: {
    userId?: string;
    clientId?: string;
    connectorId?: string;
    capabilityId?: string;
    activeOnly?: boolean;
  }): Promise<GranularPermissionGrant[]> {
    const artifacts = await this.store.listTaskArtifacts(PERMISSION_GRANTS_BUCKET_ID);
    const now = this.nowFn();
    const out: GranularPermissionGrant[] = [];
    for (const art of artifacts) {
      if (art.artifactType !== 'permission_grant') continue;
      try {
        const g = JSON.parse(art.contentRef) as GranularPermissionGrant;
        if (filter?.userId && g.userId !== filter.userId) continue;
        if (filter?.clientId && g.clientId !== filter.clientId) continue;
        if (filter?.connectorId && g.connectorId !== filter.connectorId) continue;
        if (filter?.capabilityId && g.capabilityId !== filter.capabilityId) continue;
        if (filter?.activeOnly && (g.revokedAt !== null || g.expiresAt <= now)) continue;
        out.push(g);
      } catch {
        // skip corrupted entry
      }
    }
    out.sort((a, b) => b.grantedAt - a.grantedAt);
    return out;
  }

  async requestPermission(input: RequestPermissionInput): Promise<PendingPermissionRequest> {
    const now = this.nowFn();
    const policy = classifyOperationRisk({
      capabilityId: input.capabilityId,
      operation: input.action,
      accessMode:
        input.requestedPermission === PermissionLevel.Read ||
        input.requestedPermission === PermissionLevel.Observe
          ? CapabilityAccessMode.Read
          : CapabilityAccessMode.Write,
      declaredRiskLevel: input.riskLevel,
    });
    const req: PendingPermissionRequest = {
      requestId: generateId('permreq'),
      userId: input.userId,
      clientId: input.clientId,
      sessionId: input.sessionId ?? null,
      connectorId: input.connectorId,
      capabilityId: input.capabilityId,
      action: input.action,
      resourceScope: input.resourceScope,
      requestedPermission: policy.requiredPermission,
      riskLevel: policy.effectiveRiskLevel,
      reason: input.reason.slice(0, 360),
      requestedAt: now,
      expiresAt: now + Math.min(input.durationMs ?? 15 * 60 * 1000, 60 * 60 * 1000),
      status: 'pending',
    };
    await this.store.saveArtifact({
      artifactId: req.requestId,
      taskId: PERMISSION_REQUESTS_BUCKET_ID,
      stepId: null,
      artifactType: 'permission_request',
      title: `Permission Request: ${req.capabilityId}`,
      description: req.reason,
      contentRef: JSON.stringify(req),
      mimeType: 'application/json',
      sizeBytes: 0,
      checksumSha256: null,
      createdAt: now,
      verificationStatus: VerificationStatus.NotVerifiable,
      untrusted: true,
    });
    await this.audit.record({
      auditType: AgentAuditEventType.PermissionRequested,
      userId: req.userId,
      clientId: req.clientId,
      connectorId: req.connectorId,
      capabilityId: req.capabilityId,
      decision: 'pending',
      metadata: {
        requestId: req.requestId,
        resourceScope: req.resourceScope,
        riskLevel: req.riskLevel,
      },
    });
    return req;
  }

  async listPermissionRequests(filter?: {
    userId?: string;
    clientId?: string;
    status?: PendingPermissionRequest['status'];
  }): Promise<PendingPermissionRequest[]> {
    const artifacts = await this.store.listTaskArtifacts(PERMISSION_REQUESTS_BUCKET_ID);
    const out: PendingPermissionRequest[] = [];
    for (const art of artifacts) {
      if (art.artifactType !== 'permission_request') continue;
      try {
        const req = JSON.parse(art.contentRef) as PendingPermissionRequest;
        if (filter?.userId && req.userId !== filter.userId) continue;
        if (filter?.clientId && req.clientId !== filter.clientId) continue;
        if (filter?.status && req.status !== filter.status) continue;
        out.push(req);
      } catch {
        // skip
      }
    }
    out.sort((a, b) => b.requestedAt - a.requestedAt);
    return out;
  }

  async recordGrantUse(grantId: string): Promise<GranularPermissionGrant | null> {
    const grant = await this.getGrant(grantId);
    if (!grant) return null;
    const updated: GranularPermissionGrant = {
      ...grant,
      useCount: grant.useCount + 1,
    };
    await this.persistGrant(updated);
    return updated;
  }

  /**
   * Default fail-closed permission evaluation.
   * Checks user, client, session, connector, capability, action, resource scope,
   * expiry, revocation, use limit, risk ceiling, and human approval requirements.
   */
  async evaluatePermission(input: PermissionEvaluationInput): Promise<PermissionEvaluationResult> {
    const now = input.now ?? this.nowFn();
    const policy = classifyOperationRisk({
      capabilityId: input.capabilityId,
      operation: input.action,
      accessMode: input.accessMode,
      declaredRiskLevel: input.requestedRiskLevel,
      reversible: input.reversible,
      externalResource: input.externalResource,
    });

    const baseFail = (
      decision: PermissionDecisionOutcome,
      reason: string,
      matchedGrant: GranularPermissionGrant | null = null
    ): PermissionEvaluationResult => ({
      decision,
      reason,
      matchedGrant,
      requiredPermission: policy.requiredPermission,
      requestedCapability: input.capabilityId,
      riskLevel: policy.effectiveRiskLevel,
      expiresAt: matchedGrant?.expiresAt ?? null,
      approvalReference: input.approvalReference ?? matchedGrant?.approvalReference ?? null,
      policyVersion: POLICY_VERSION,
    });

    const allGrants = await this.listGrants();
    // Filter candidates matching identity + capability first so error messages stay truthful.
    const identityMatches = allGrants.filter(
      (g) =>
        g.userId === input.userId &&
        g.clientId === input.clientId &&
        g.connectorId === input.connectorId &&
        g.capabilityId === input.capabilityId
    );

    if (identityMatches.length === 0) {
      return baseFail(
        policy.alwaysRequiresHumanApproval
          ? PermissionDecisionOutcome.ApprovalRequired
          : PermissionDecisionOutcome.Deny,
        `No permission grant found for client "${input.clientId}" on capability "${input.capabilityId}".`
      );
    }

    let bestFailureReason = `No valid grant permits "${input.action}" on "${input.resource}".`;

    for (const grant of identityMatches) {
      if (grant.revokedAt !== null) {
        bestFailureReason = `Permission grant "${grant.grantId}" has been revoked.`;
        continue;
      }
      if (grant.expiresAt <= now) {
        bestFailureReason = `Permission grant "${grant.grantId}" has expired.`;
        continue;
      }
      if (grant.sessionBinding && grant.sessionBinding !== (input.sessionId ?? null)) {
        bestFailureReason = `Permission grant "${grant.grantId}" is bound to a different session.`;
        continue;
      }
      if (!matchesResourceScope(grant.resourceScope, input.resource)) {
        bestFailureReason = `Resource "${input.resource}" is outside granted scope "${grant.resourceScope}".`;
        continue;
      }
      if (!grant.allowedActions.includes(input.action) && !grant.allowedActions.includes('*')) {
        bestFailureReason = `Action "${input.action}" is not allowed by grant "${grant.grantId}".`;
        continue;
      }
      if (grant.maxUses !== null && grant.useCount >= grant.maxUses) {
        bestFailureReason = `Permission grant "${grant.grantId}" has exhausted its use limit (${grant.maxUses}).`;
        continue;
      }
      if (!isRiskWithinCeiling(policy.effectiveRiskLevel, grant.riskLevel)) {
        bestFailureReason = `Effective risk "${policy.effectiveRiskLevel}" exceeds grant ceiling "${grant.riskLevel}".`;
        continue;
      }
      if (
        PERMISSION_LEVEL_RANK[grant.permissionLevel] <
        PERMISSION_LEVEL_RANK[policy.requiredPermission]
      ) {
        bestFailureReason = `Granted level "${grant.permissionLevel}" is below required "${policy.requiredPermission}".`;
        continue;
      }

      // Sensitive, high-risk, critical, or mutating actions ALWAYS require explicit human approval ref
      if (policy.alwaysRequiresHumanApproval && !input.approvalReference && !grant.approvalReference) {
        return baseFail(
          PermissionDecisionOutcome.ApprovalRequired,
          `Explicit human approval required for "${input.capabilityId}" (${policy.effectiveRiskLevel} risk).`,
          grant
        );
      }

      return baseFail(
        PermissionDecisionOutcome.Allow,
        `Authorized by grant "${grant.grantId}".`,
        grant
      );
    }

    return baseFail(PermissionDecisionOutcome.Deny, bestFailureReason);
  }

  /**
   * Adapts this PermissionEngine to the Phase 2 TaskEngine `PermissionChecker` contract.
   */
  createPermissionCheckerAdapter(options: {
    userId: string;
    connectorIdResolver: (capabilityId: string) => string;
    sessionIdResolver?: (taskId: string) => string | null;
  }): PermissionChecker {
    return {
      check: async (req) => {
        const connectorId = options.connectorIdResolver(req.capabilityId);
        const evalRes = await this.evaluatePermission({
          userId: options.userId,
          clientId: req.externalClientId,
          sessionId: options.sessionIdResolver?.(req.taskId) ?? null,
          connectorId,
          capabilityId: req.capabilityId,
          action: req.capabilityId,
          accessMode: req.readOnly ? CapabilityAccessMode.Read : CapabilityAccessMode.Write,
          resource: req.resourcePattern,
          requestedRiskLevel: req.riskLevel,
          reversible: req.readOnly,
        });
        const expired = evalRes.reason.toLowerCase().includes('expired');
        return {
          allowed: evalRes.decision === PermissionDecisionOutcome.Allow,
          requiresApproval: evalRes.decision === PermissionDecisionOutcome.ApprovalRequired,
          expired,
          reason: evalRes.reason,
        };
      },
    };
  }

  private async persistGrant(grant: GranularPermissionGrant): Promise<void> {
    await this.store.saveArtifact({
      artifactId: grant.grantId,
      taskId: PERMISSION_GRANTS_BUCKET_ID,
      stepId: null,
      artifactType: 'permission_grant',
      title: `Grant: ${grant.capabilityId}`,
      description: `${grant.permissionLevel} on ${grant.resourceScope}`,
      contentRef: JSON.stringify(grant),
      mimeType: 'application/json',
      sizeBytes: 0,
      checksumSha256: null,
      createdAt: grant.grantedAt,
      verificationStatus: VerificationStatus.Completed,
      untrusted: false,
    });
  }
}

export const defaultPermissionEngine = new PermissionEngine();
