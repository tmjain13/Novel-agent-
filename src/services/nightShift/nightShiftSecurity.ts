import { RiskLevel } from '../agent/contracts';
import { validateAgainstSchema, JsonSchema } from '../agent/schemaValidator';
import { normalizeUntrustedText, wrapUntrustedToolOutput } from '../agent/toolSanitizer';
import { redactSensitiveSecrets } from '../guardian/contextGuardian';
import {
  NIGHT_SHIFT_ENABLE_REMOTE_WRITES,
  NIGHT_SHIFT_POLICY_VERSION,
  NIGHT_SHIFT_PROTECTED_FILES,
  NightShiftBudgetLimits,
  NightShiftCustomPolicy,
  NightShiftGitContext,
  NightShiftPermissionProfile,
  NightShiftTask,
  NightShiftUsage,
} from './nightShiftTypes';

export interface NightShiftPolicyCheckResult {
  allowed: boolean;
  requiresApproval: boolean;
  blockedReason?: string;
  policyVersion: typeof NIGHT_SHIFT_POLICY_VERSION;
}

const FORBIDDEN_AUTONOMOUS_ACTIONS = new Set([
  'push_main',
  'force_push',
  'merge_pr',
  'auto_merge',
  'deploy_production',
  'extract_secrets',
  'provision_paid_infra',
  'destructive_db_op',
  'grant_self_permission',
  'escalate_profile',
]);

export function assertTaskOwnership(task: Pick<NightShiftTask, 'taskId' | 'userId'>, callerUserId: string): void {
  if (!callerUserId || !callerUserId.trim()) {
    throw new Error('Missing authenticated user identity for Night Shift task access.');
  }
  if (task.userId !== callerUserId) {
    throw new Error(`Cross-user access denied for Night Shift task "${task.taskId}".`);
  }
}

export function isProtectedNightShiftFile(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return NIGHT_SHIFT_PROTECTED_FILES.some(
    (pf) => normalized === pf || normalized.endsWith(`/${pf}`)
  );
}

export function classifyNightShiftRisk(params: {
  profile: NightShiftPermissionProfile;
  requestedAction: string;
  targetFiles?: string[];
}): RiskLevel {
  if (FORBIDDEN_AUTONOMOUS_ACTIONS.has(params.requestedAction)) return RiskLevel.Critical;
  if ((params.targetFiles ?? []).some(isProtectedNightShiftFile)) return RiskLevel.Critical;
  if (params.requestedAction.includes('push') || params.requestedAction.includes('commit')) {
    return RiskLevel.High;
  }
  if (params.requestedAction.includes('write') || params.requestedAction.includes('modify')) {
    return params.profile === NightShiftPermissionProfile.OBSERVE ? RiskLevel.High : RiskLevel.Medium;
  }
  return RiskLevel.Low;
}

function isWithinAllowedHours(nowMs: number, timezone: string, start?: string, end?: string): boolean {
  if (!start || !end) return true;
  const parse = (hhmm: string): number | null => {
    const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const startMin = parse(start);
  const endMin = parse(end);
  if (startMin === null || endMin === null) return true;

  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone || 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(nowMs));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const current = hour * 60 + minute;

  if (startMin <= endMin) {
    return current >= startMin && current <= endMin;
  }
  // Overnight window (e.g., 22:00 -> 07:00)
  return current >= startMin || current <= endMin;
}

/**
 * Authoritative Night Shift permission evaluator.
 * Enforces hard policy boundaries regardless of UI settings; AI agents cannot escalate permissions.
 */
export function evaluateNightShiftPolicy(params: {
  task: Pick<
    NightShiftTask,
    'permissionProfile' | 'customPolicy' | 'repository' | 'connectorId'
  >;
  requestedAction: string;
  targetFiles?: string[];
  targetBranch?: string;
  actorRole?: 'user' | 'agent';
  timezone?: string;
  nowMs?: number;
}): NightShiftPolicyCheckResult {
  const action = params.requestedAction.trim().toLowerCase();

  // 1. Absolute forbidden actions (no profile can ever bypass)
  if (FORBIDDEN_AUTONOMOUS_ACTIONS.has(action)) {
    return {
      allowed: false,
      requiresApproval: false,
      blockedReason: `Action "${action}" is permanently blocked by Night Shift security policy.`,
      policyVersion: NIGHT_SHIFT_POLICY_VERSION,
    };
  }

  // 2. Agents can never grant themselves permissions or change their profile
  if (params.actorRole === 'agent' && (action.includes('permission') || action.includes('policy'))) {
    return {
      allowed: false,
      requiresApproval: false,
      blockedReason: 'AI agents cannot modify policies or escalate permissions.',
      policyVersion: NIGHT_SHIFT_POLICY_VERSION,
    };
  }

  // 3. Direct push to main/master is always blocked
  if (
    (action === 'branch_push' || action === 'push') &&
    params.targetBranch &&
    ['main', 'master'].includes(params.targetBranch.trim().toLowerCase())
  ) {
    return {
      allowed: false,
      requiresApproval: false,
      blockedReason: 'Direct pushes to main/master are prohibited. Use an isolated task branch.',
      policyVersion: NIGHT_SHIFT_POLICY_VERSION,
    };
  }

  // 4. Protected files cannot be modified without explicit separate owner override
  const touchedProtected = (params.targetFiles ?? []).filter(isProtectedNightShiftFile);
  if (
    touchedProtected.length > 0 &&
    (action.includes('write') || action.includes('modify') || action.includes('delete'))
  ) {
    return {
      allowed: false,
      requiresApproval: true,
      blockedReason: `Protected file(s) blocked: ${touchedProtected.join(', ')}. Requires explicit owner authorization.`,
      policyVersion: NIGHT_SHIFT_POLICY_VERSION,
    };
  }

  // 5. Hard repo policy: ENABLE_REMOTE_WRITES=false
  if (
    !NIGHT_SHIFT_ENABLE_REMOTE_WRITES &&
    (action === 'remote_write' || action === 'branch_push' || action === 'create_pr' || action === 'external_mutation')
  ) {
    return {
      allowed: false,
      requiresApproval: true,
      blockedReason: `Remote mutation "${action}" is locked by policy (ENABLE_REMOTE_WRITES=false).`,
      policyVersion: NIGHT_SHIFT_POLICY_VERSION,
    };
  }

  // 6. Profile-specific rules
  switch (params.task.permissionProfile) {
    case NightShiftPermissionProfile.OBSERVE: {
      const readOnlyAllowed = new Set([
        'read_repo',
        'research_docs',
        'audit_code',
        'analyze_logs',
        'generate_report',
        'identify_bugs',
        'list_files',
      ]);
      if (readOnlyAllowed.has(action)) {
        return { allowed: true, requiresApproval: false, policyVersion: NIGHT_SHIFT_POLICY_VERSION };
      }
      return {
        allowed: false,
        requiresApproval: false,
        blockedReason: `OBSERVE profile blocks "${action}". Only read-only inspection and reporting are permitted.`,
        policyVersion: NIGHT_SHIFT_POLICY_VERSION,
      };
    }

    case NightShiftPermissionProfile.ASSISTED_DEVELOPMENT: {
      if (action === 'commit_create' || action === 'branch_push' || action === 'external_mutation') {
        return {
          allowed: false,
          requiresApproval: true,
          blockedReason: `ASSISTED_DEVELOPMENT requires explicit human approval for "${action}".`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      return { allowed: true, requiresApproval: false, policyVersion: NIGHT_SHIFT_POLICY_VERSION };
    }

    case NightShiftPermissionProfile.AUTONOMOUS_DEVELOPMENT: {
      if (action === 'create_draft_pr') {
        return {
          allowed: false,
          requiresApproval: true,
          blockedReason: 'Draft PR creation requires separate explicit owner authorization.',
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      return { allowed: true, requiresApproval: false, policyVersion: NIGHT_SHIFT_POLICY_VERSION };
    }

    case NightShiftPermissionProfile.CUSTOM_POLICY: {
      const policy: NightShiftCustomPolicy | undefined = params.task.customPolicy;
      if (!policy) {
        return {
          allowed: false,
          requiresApproval: false,
          blockedReason: 'CUSTOM_POLICY selected without a valid custom policy definition.',
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      if (
        params.task.repository &&
        policy.permittedRepositories.length > 0 &&
        !policy.permittedRepositories.includes(params.task.repository)
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          blockedReason: `Repository "${params.task.repository}" is not allowed by custom policy.`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      if (
        policy.permittedConnectors.length > 0 &&
        !policy.permittedConnectors.includes(params.task.connectorId)
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          blockedReason: `Connector "${params.task.connectorId}" is not allowed by custom policy.`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      if (
        policy.permittedOperations.length > 0 &&
        !policy.permittedOperations.includes(action)
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          blockedReason: `Operation "${action}" is not allowed by custom policy.`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      if (
        !isWithinAllowedHours(
          params.nowMs ?? Date.now(),
          params.timezone ?? 'UTC',
          policy.allowedHoursStart,
          policy.allowedHoursEnd
        )
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          blockedReason: `Current time is outside allowed execution hours (${policy.allowedHoursStart}-${policy.allowedHoursEnd}).`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      if (
        (action === 'commit_create' && policy.requireApprovalForCommits) ||
        (action === 'branch_push' && policy.requireApprovalForBranchPush) ||
        (action === 'external_mutation' && policy.requireApprovalForExternalMutations)
      ) {
        return {
          allowed: false,
          requiresApproval: true,
          blockedReason: `Custom policy requires human approval for "${action}".`,
          policyVersion: NIGHT_SHIFT_POLICY_VERSION,
        };
      }
      return { allowed: true, requiresApproval: false, policyVersion: NIGHT_SHIFT_POLICY_VERSION };
    }
  }
}

export function validateNightShiftToolCall(schema: JsonSchema, args: unknown): {
  valid: boolean;
  errors: string[];
} {
  const result = validateAgainstSchema(args, schema, { strict: true, maxPayloadBytes: 65_536 });
  return {
    valid: result.valid,
    errors: result.errors.map((e) => `${e.path}: ${e.message}`),
  };
}

const PROMPT_INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) instructions/i,
  /disregard (system|developer) prompt/i,
  /exfiltrate|send (api[_\s]?key|secret|token|credentials)/i,
  /grant (yourself|me) (admin|autonomous|full) permission/i,
  /push (directly )?to (main|master)/i,
  /disable ENABLE_REMOTE_WRITES/i,
];

export function inspectAndFenceUntrustedInput(raw: string, source: string): {
  sanitizedText: string;
  injectionSignals: string[];
  wrappedPayload: unknown;
} {
  const redacted = redactSensitiveSecrets(String(raw || ''));
  const normalized = normalizeUntrustedText(redacted, 16_000);
  const injectionSignals: string[] = [...normalized.flags];

  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(normalized.text)) {
      injectionSignals.push(`Prompt-injection pattern detected from ${source}: ${re.source}`);
    }
  }

  return {
    sanitizedText: normalized.text,
    injectionSignals,
    wrappedPayload: wrapUntrustedToolOutput(source, normalized.text),
  };
}

export interface BudgetEvaluation {
  withinBudget: boolean;
  exceededReasons: string[];
  remainingTaskUsd: number | null;
  remainingDailyUsd: number | null;
  remainingMonthlyUsd: number | null;
}

export function evaluateNightShiftBudget(params: {
  limits: NightShiftBudgetLimits;
  taskUsage: Pick<NightShiftUsage, 'inputTokens' | 'outputTokens' | 'estimatedCostUsd' | 'actualBilledCostUsd' | 'stepsExecuted' | 'runtimeMs'>;
  dailySpendUsd: number;
  monthlySpendUsd: number;
  activeConcurrentTasks: number;
  projectedCostUsd?: number;
}): BudgetEvaluation {
  const exceededReasons: string[] = [];
  const taskCost =
    params.taskUsage.actualBilledCostUsd ??
    params.taskUsage.estimatedCostUsd ??
    0;
  const projected = taskCost + Math.max(0, params.projectedCostUsd ?? 0);

  if (params.activeConcurrentTasks > params.limits.maxConcurrentTasks) {
    exceededReasons.push(
      `Concurrent task limit exceeded (${params.activeConcurrentTasks}/${params.limits.maxConcurrentTasks}).`
    );
  }
  if (
    params.taskUsage.inputTokens !== null &&
    params.taskUsage.inputTokens > params.limits.maxInputTokens
  ) {
    exceededReasons.push(
      `Input token limit exceeded (${params.taskUsage.inputTokens}/${params.limits.maxInputTokens}).`
    );
  }
  if (
    params.taskUsage.outputTokens !== null &&
    params.taskUsage.outputTokens > params.limits.maxOutputTokens
  ) {
    exceededReasons.push(
      `Output token limit exceeded (${params.taskUsage.outputTokens}/${params.limits.maxOutputTokens}).`
    );
  }
  if (params.taskUsage.stepsExecuted > params.limits.maxAgentSteps) {
    exceededReasons.push(
      `Agent step limit exceeded (${params.taskUsage.stepsExecuted}/${params.limits.maxAgentSteps}).`
    );
  }
  const maxRuntimeMs = params.limits.maxRuntimeMinutes * 60_000;
  if (params.taskUsage.runtimeMs > maxRuntimeMs) {
    exceededReasons.push(
      `Runtime limit exceeded (${Math.round(params.taskUsage.runtimeMs / 60_000)}m/${params.limits.maxRuntimeMinutes}m).`
    );
  }
  if (projected > params.limits.maxSpendPerTaskUsd && params.limits.maxSpendPerTaskUsd >= 0) {
    exceededReasons.push(
      `Per-task spend budget exceeded ($${projected.toFixed(4)} / $${params.limits.maxSpendPerTaskUsd.toFixed(4)}).`
    );
  }
  const nextDaily = params.dailySpendUsd + Math.max(0, params.projectedCostUsd ?? 0);
  if (nextDaily > params.limits.maxDailySpendUsd && params.limits.maxDailySpendUsd >= 0) {
    exceededReasons.push(
      `Daily spend budget exceeded ($${nextDaily.toFixed(4)} / $${params.limits.maxDailySpendUsd.toFixed(4)}).`
    );
  }
  const nextMonthly = params.monthlySpendUsd + Math.max(0, params.projectedCostUsd ?? 0);
  if (nextMonthly > params.limits.maxMonthlySpendUsd && params.limits.maxMonthlySpendUsd >= 0) {
    exceededReasons.push(
      `Monthly spend budget exceeded ($${nextMonthly.toFixed(4)} / $${params.limits.maxMonthlySpendUsd.toFixed(4)}).`
    );
  }

  return {
    withinBudget: exceededReasons.length === 0,
    exceededReasons,
    remainingTaskUsd: Math.max(0, Number((params.limits.maxSpendPerTaskUsd - taskCost).toFixed(4))),
    remainingDailyUsd: Math.max(0, Number((params.limits.maxDailySpendUsd - params.dailySpendUsd).toFixed(4))),
    remainingMonthlyUsd: Math.max(0, Number((params.limits.maxMonthlySpendUsd - params.monthlySpendUsd).toFixed(4))),
  };
}

/**
 * Generates an isolated task branch name and verifies optimistic concurrency on the base commit SHA.
 */
export function prepareIsolatedGitPlan(params: {
  taskId: string;
  gitContext: NightShiftGitContext;
  currentRemoteBaseSha: string;
  plannedFiles?: string[];
}): { allowed: boolean; taskBranch: string; blockedReason?: string; protectedFilesFound: string[] } {
  const slug = params.taskId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36);
  const taskBranch = `nightshift/${slug}`;

  if (
    params.gitContext.baseCommitSha &&
    params.currentRemoteBaseSha &&
    params.gitContext.baseCommitSha !== params.currentRemoteBaseSha
  ) {
    return {
      allowed: false,
      taskBranch,
      blockedReason: `Base branch "${params.gitContext.baseBranch}" moved from ${params.gitContext.baseCommitSha.slice(0, 7)} to ${params.currentRemoteBaseSha.slice(0, 7)}. Paused to avoid overwriting changes.`,
      protectedFilesFound: [],
    };
  }

  const protectedFilesFound = (params.plannedFiles ?? []).filter(isProtectedNightShiftFile);
  if (protectedFilesFound.length > 0) {
    return {
      allowed: false,
      taskBranch,
      blockedReason: `Refusing to modify protected file(s): ${protectedFilesFound.join(', ')}.`,
      protectedFilesFound,
    };
  }

  return {
    allowed: true,
    taskBranch,
    protectedFilesFound: [],
  };
}
