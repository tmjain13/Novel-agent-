import { PermissionTier, RiskLevel } from './contracts';

export const POLICY_VERSION = '2026-12.1' as const;

export const PermissionLevel = PermissionTier;
export type PermissionLevel = PermissionTier;

export enum CapabilityAccessMode {
  Read = 'read',
  Write = 'write',
  Execute = 'execute',
}

export enum CapabilityExecutionEnvironment {
  BrowserLocal = 'browser_local',
  CloudWorker = 'cloud_worker',
  LocalCompanion = 'local_companion',
  ExternalService = 'external_service',
}

export enum CapabilityAvailability {
  Available = 'available',
  Unavailable = 'unavailable',
  Disconnected = 'disconnected',
  RequiresAuthentication = 'requires_authentication',
  RequiresPermission = 'requires_permission',
  Disabled = 'disabled',
}

export enum PermissionDecisionOutcome {
  Allow = 'allow',
  Deny = 'deny',
  ApprovalRequired = 'approval_required',
}

export interface GranularPermissionGrant {
  grantId: string;
  userId: string;
  clientId: string;
  connectorId: string;
  capabilityId: string;
  resourceScope: string;
  allowedActions: string[];
  permissionLevel: PermissionLevel;
  riskLevel: RiskLevel;
  grantedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  approvalReference: string | null;
  maxUses: number | null;
  useCount: number;
  sessionBinding: string | null;
}

export interface PermissionEvaluationInput {
  userId: string;
  clientId: string;
  sessionId?: string | null;
  connectorId: string;
  capabilityId: string;
  action: string;
  accessMode: CapabilityAccessMode;
  resource: string;
  requestedRiskLevel?: RiskLevel;
  reversible?: boolean;
  externalResource?: boolean;
  approvalReference?: string | null;
  now?: number;
}

export interface PermissionEvaluationResult {
  decision: PermissionDecisionOutcome;
  reason: string;
  matchedGrant: GranularPermissionGrant | null;
  requiredPermission: PermissionLevel;
  requestedCapability: string;
  riskLevel: RiskLevel;
  expiresAt: number | null;
  approvalReference: string | null;
  policyVersion: typeof POLICY_VERSION;
}

export interface PendingPermissionRequest {
  requestId: string;
  userId: string;
  clientId: string;
  sessionId: string | null;
  connectorId: string;
  capabilityId: string;
  action: string;
  resourceScope: string;
  requestedPermission: PermissionLevel;
  riskLevel: RiskLevel;
  reason: string;
  requestedAt: number;
  expiresAt: number;
  status: 'pending' | 'granted' | 'denied' | 'expired';
}

export const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  [RiskLevel.Low]: 1,
  [RiskLevel.Medium]: 2,
  [RiskLevel.High]: 3,
  [RiskLevel.Critical]: 4,
};

export const PERMISSION_LEVEL_RANK: Record<PermissionLevel, number> = {
  [PermissionLevel.Observe]: 1,
  [PermissionLevel.Read]: 2,
  [PermissionLevel.Prepare]: 3,
  [PermissionLevel.Draft]: 4,
  [PermissionLevel.ExecuteApproved]: 5,
  [PermissionLevel.ScopedAutomation]: 6,
  [PermissionLevel.SensitiveAction]: 7,
};
