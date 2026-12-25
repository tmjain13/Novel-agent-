import { RiskLevel } from './contracts';
import {
  CapabilityAccessMode,
  PermissionLevel,
  POLICY_VERSION,
  RISK_LEVEL_RANK,
} from './permissionTypes';

export interface PolicyClassificationInput {
  capabilityId: string;
  operation: string;
  accessMode: CapabilityAccessMode;
  declaredRiskLevel?: RiskLevel;
  reversible?: boolean;
  externalResource?: boolean;
  tags?: string[];
}

export interface PolicyClassificationResult {
  policyVersion: typeof POLICY_VERSION;
  effectiveRiskLevel: RiskLevel;
  requiredPermission: PermissionLevel;
  alwaysRequiresHumanApproval: boolean;
  rationale: string;
}

const CRITICAL_PATTERNS =
  /(payment|billing|transfer_funds|financial|dns|auth_policy|security_rule|firestore_rules|deploy_prod|production_deploy|credential|secret|api_key|oauth_token|drop_database|wipe_all|destroy|irreversible_delete|account_delete)/i;

const HIGH_PATTERNS =
  /(send_email|send_message|publish|delete|remove_data|account_settings|change_settings|modify_prod|production|external_write|push_main|merge_pr|revoke_all|export_external|upload_external)/i;

const MEDIUM_PATTERNS =
  /(create_draft|draft|prepare|create_chapter|update_chapter|save_chapter|update_character|update_story_guide|update_timeline|create_project|edit|write|modify|update)/i;

function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_LEVEL_RANK[a] >= RISK_LEVEL_RANK[b] ? a : b;
}

/**
 * Deterministic central policy evaluator.
 * Never lets connector metadata or external AI requests downgrade risk below policy baseline.
 */
export function classifyOperationRisk(input: PolicyClassificationInput): PolicyClassificationResult {
  const signalText = `${input.capabilityId} ${input.operation} ${(input.tags || []).join(' ')}`;

  let baselineRisk = RiskLevel.Low;
  let rationale = 'Read-only or metadata inspection operation.';

  if (CRITICAL_PATTERNS.test(signalText)) {
    baselineRisk = RiskLevel.Critical;
    rationale = 'Matches critical-risk security, financial, credential, deployment, or destructive pattern.';
  } else if (HIGH_PATTERNS.test(signalText) || (input.accessMode !== CapabilityAccessMode.Read && input.reversible === false)) {
    baselineRisk = RiskLevel.High;
    rationale = 'Matches high-risk external side-effect, publish, delete, or irreversible mutation policy.';
  } else if (input.externalResource && input.accessMode !== CapabilityAccessMode.Read) {
    baselineRisk = RiskLevel.High;
    rationale = 'Mutating an external resource defaults to high risk.';
  } else if (input.accessMode !== CapabilityAccessMode.Read || MEDIUM_PATTERNS.test(signalText)) {
    baselineRisk = RiskLevel.Medium;
    rationale = 'Write, execute, or local draft mutation requires medium-risk policy controls.';
  }

  // Connector-provided risk may only RAISE risk, never lower it.
  const effectiveRiskLevel = input.declaredRiskLevel
    ? maxRisk(baselineRisk, input.declaredRiskLevel)
    : baselineRisk;

  let requiredPermission: PermissionLevel;
  let alwaysRequiresHumanApproval = false;

  if (effectiveRiskLevel === RiskLevel.Critical || effectiveRiskLevel === RiskLevel.High) {
    requiredPermission = PermissionLevel.SensitiveAction;
    alwaysRequiresHumanApproval = true;
  } else if (input.accessMode === CapabilityAccessMode.Execute) {
    requiredPermission = PermissionLevel.ExecuteApproved;
    alwaysRequiresHumanApproval = true;
  } else if (input.accessMode === CapabilityAccessMode.Write) {
    requiredPermission = input.reversible === false ? PermissionLevel.SensitiveAction : PermissionLevel.Draft;
    alwaysRequiresHumanApproval = true;
  } else if (/(list_capabilities|discover|metadata|status|health)/i.test(signalText)) {
    requiredPermission = PermissionLevel.Observe;
  } else {
    requiredPermission = PermissionLevel.Read;
  }

  return {
    policyVersion: POLICY_VERSION,
    effectiveRiskLevel,
    requiredPermission,
    alwaysRequiresHumanApproval,
    rationale,
  };
}

export function isRiskWithinCeiling(requested: RiskLevel, ceiling: RiskLevel): boolean {
  return RISK_LEVEL_RANK[requested] <= RISK_LEVEL_RANK[ceiling];
}

export function isWildcardPattern(pattern: string): boolean {
  return pattern.trim() === '*' || pattern.trim().endsWith(':*');
}

/**
 * Matches a concrete resource (e.g. "project:abc") against a granted scope pattern.
 * Supports exact match or bounded prefix wildcard (e.g. "project:*").
 * Empty patterns fail closed.
 */
export function matchesResourceScope(grantScope: string, requestedResource: string): boolean {
  const scope = (grantScope || '').trim();
  const target = (requestedResource || '').trim();
  if (!scope || !target) return false;
  if (scope === target) return true;
  if (scope.endsWith(':*')) {
    const prefix = scope.slice(0, -1); // retains trailing ':'
    return target.startsWith(prefix) && target.length > prefix.length;
  }
  return false;
}
