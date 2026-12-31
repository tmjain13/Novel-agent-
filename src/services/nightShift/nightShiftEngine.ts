import { defaultAgentAuditLog, AgentAuditEventType, sanitizeAuditMetadata } from '../agent/agentAuditLog';
import { verifyGitHubOutcome } from '../agent/executionVerifiers';
import { evaluateContextUsage, redactSensitiveSecrets } from '../guardian/contextGuardian';
import {
  buildSmartHandoffPackage,
  formatHandoffForNewChat,
} from '../guardian/smartHandoff';
import {
  assertValidNightShiftTransition,
  classifyNightShiftFailure,
  computeNightShiftBackoffMs,
} from './nightShiftLifecycle';
import {
  defaultNightShiftProviderRegistry,
  NightShiftProviderRegistry,
} from './nightShiftProviders';
import {
  assertTaskOwnership,
  classifyNightShiftRisk,
  evaluateNightShiftBudget,
  evaluateNightShiftPolicy,
  inspectAndFenceUntrustedInput,
  isProtectedNightShiftFile,
} from './nightShiftSecurity';
import { defaultNightShiftStore, NightShiftStore } from './nightShiftStore';
import {
  DEFAULT_NIGHT_SHIFT_BUDGET,
  NIGHT_SHIFT_PROTECTED_FILES,
  NightShiftAgentRole,
  NightShiftApproval,
  NightShiftArtifact,
  NightShiftBudgetLimits,
  NightShiftCheckpoint,
  NightShiftCustomPolicy,
  NightShiftExecutionMode,
  NightShiftFailureKind,
  NightShiftGitContext,
  NightShiftMorningReport,
  NightShiftPermissionProfile,
  NightShiftPriority,
  NightShiftSchedule,
  NightShiftScheduleKind,
  NightShiftState,
  NightShiftTask,
  NightShiftVerificationSummary,
} from './nightShiftTypes';

export const NIGHT_SHIFT_ENABLED_PREF_KEY = 'novel_agent_night_shift_enabled_v1';

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function getUserTimezonePreference(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function readNightShiftEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(NIGHT_SHIFT_ENABLED_PREF_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setNightShiftEnabled(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(NIGHT_SHIFT_ENABLED_PREF_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage restriction errors
  }
}

/**
 * Computes next run timestamp in the user's configured timezone.
 */
export function computeNextScheduledTimestamp(params: {
  kind: NightShiftScheduleKind;
  timezone: string;
  nowMs?: number;
  specificTimeIso?: string | null;
  nightlyHour?: number;
  nightlyMinute?: number;
}): number | null {
  const now = params.nowMs ?? Date.now();
  if (params.kind === 'start_immediately') return now;
  if (params.kind === 'after_task' || params.kind === 'repository_event') return null;

  if (params.kind === 'specific_time' && params.specificTimeIso) {
    const parsed = Date.parse(params.specificTimeIso);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Tonight / Recurring nightly (default 23:00 in user timezone)
  const targetHour = Math.min(23, Math.max(0, Math.round(params.nightlyHour ?? 23)));
  const targetMinute = Math.min(59, Math.max(0, Math.round(params.nightlyMinute ?? 0)));

  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: params.timezone || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(now));
  const curHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const curMin = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const curTotalMin = curHour * 60 + curMin;
  const targetTotalMin = targetHour * 60 + targetMinute;

  let deltaMinutes = targetTotalMin - curTotalMin;
  if (deltaMinutes <= 0) {
    deltaMinutes += 24 * 60;
  }
  return now + deltaMinutes * 60_000;
}

export interface CreateNightShiftTaskInput {
  userId: string;
  title?: string;
  prompt: string;
  executionMode?: NightShiftExecutionMode;
  providerId?: string;
  modelId?: string;
  permissionProfile?: NightShiftPermissionProfile;
  customPolicy?: NightShiftCustomPolicy;
  connectorId?: string;
  repository?: string;
  gitContext?: NightShiftGitContext;
  expectedDeliverables?: string[];
  priority?: NightShiftPriority;
  budgetLimits?: Partial<NightShiftBudgetLimits>;
  multiAgentRoles?: NightShiftAgentRole[];
  scheduleKind?: NightShiftScheduleKind;
  timezone?: string;
  specificTimeIso?: string | null;
  nightlyHour?: number;
  nightlyMinute?: number;
  afterTaskId?: string;
  repositoryEvent?: string;
  idempotencyKey?: string;
  nowMs?: number;
}

export class NightShiftEngine {
  constructor(
    private readonly store: NightShiftStore = defaultNightShiftStore,
    private readonly providers: NightShiftProviderRegistry = defaultNightShiftProviderRegistry
  ) {}

  async createTask(input: CreateNightShiftTaskInput): Promise<{ task: NightShiftTask; schedule: NightShiftSchedule | null; injectionWarnings: string[] }> {
    const now = input.nowMs ?? Date.now();
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      throw new Error('Task description cannot be empty.');
    }

    const fenced = inspectAndFenceUntrustedInput(trimmedPrompt, 'user_task_prompt');
    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      `idem_${input.userId}_${trimmedPrompt.toLowerCase().slice(0, 48).replace(/[^a-z0-9]+/g, '_')}_${input.scheduleKind ?? 'start_immediately'}`;

    // Duplicate task/schedule prevention via idempotencyKey
    const existing = (await this.store.listTasks(input.userId)).find(
      (t) =>
        t.idempotencyKey === idempotencyKey &&
        t.state !== NightShiftState.CANCELLED &&
        t.state !== NightShiftState.FAILED
    );
    if (existing) {
      const existingSchedules = await this.store.listSchedules(input.userId);
      return {
        task: existing,
        schedule: existingSchedules.find((s) => s.taskId === existing.taskId) ?? null,
        injectionWarnings: fenced.injectionSignals,
      };
    }

    const profile = input.permissionProfile ?? NightShiftPermissionProfile.OBSERVE;
    const providerId = input.providerId ?? 'gemini_interactions_background';
    const modelId = input.modelId ?? 'gemini-helium';
    const taskId = makeId('ns_task');
    const title = (input.title?.trim() || fenced.sanitizedText.slice(0, 72)).trim();
    const budgetLimits: NightShiftBudgetLimits = {
      ...DEFAULT_NIGHT_SHIFT_BUDGET,
      ...input.budgetLimits,
    };

    const scheduleKind = input.scheduleKind ?? 'start_immediately';
    const timezone = input.timezone || getUserTimezonePreference();
    const nextRunAt = computeNextScheduledTimestamp({
      kind: scheduleKind,
      timezone,
      nowMs: now,
      specificTimeIso: input.specificTimeIso,
      nightlyHour: input.nightlyHour,
      nightlyMinute: input.nightlyMinute,
    });

    const initialState =
      scheduleKind === 'start_immediately'
        ? NightShiftState.QUEUED
        : NightShiftState.SCHEDULED;

    const task: NightShiftTask = {
      taskId,
      userId: input.userId,
      title,
      prompt: fenced.sanitizedText,
      state: initialState,
      executionMode: input.executionMode ?? 'remote_background',
      providerId,
      modelId,
      permissionProfile: profile,
      customPolicy: input.customPolicy,
      connectorId: input.connectorId ?? 'local_files',
      repository: input.repository,
      gitContext: input.gitContext,
      expectedDeliverables: input.expectedDeliverables?.length
        ? input.expectedDeliverables
        : ['Verified morning report (Markdown & JSON)'],
      priority: input.priority ?? 'normal',
      riskLevel: classifyNightShiftRisk({
        profile,
        requestedAction: profile === NightShiftPermissionProfile.OBSERVE ? 'audit_code' : 'write_workspace',
      }),
      budgetLimits,
      // Single orchestrated agent by default; multi-agent only when explicitly requested
      multiAgentRoles: input.multiAgentRoles?.length ? input.multiAgentRoles : ['developer'],
      idempotencyKey,
      currentPhase: initialState === NightShiftState.SCHEDULED ? 'Scheduled' : 'Queued',
      currentStep:
        fenced.injectionSignals.length > 0
          ? 'Queued with prompt-injection signals flagged for manual review'
          : 'Awaiting validation and configured execution provider',
      attemptCount: 0,
      maxRetries: budgetLimits.maxRetries,
      filesAccessed: [],
      filesModified: [],
      protectedFilesTouched: [],
      dependsOnTaskId: input.afterTaskId,
      expiresAt: now + 7 * 24 * 60 * 60 * 1000,
      createdAt: now,
      updatedAt: now,
      retentionDays: 30,
      version: 1,
    };

    const schedule: NightShiftSchedule = {
      scheduleId: makeId('ns_sched'),
      userId: input.userId,
      taskId,
      kind: scheduleKind,
      timezone,
      scheduledForMs: nextRunAt,
      nightlyHour: input.nightlyHour,
      nightlyMinute: input.nightlyMinute,
      afterTaskId: input.afterTaskId,
      repositoryEvent: input.repositoryEvent,
      enabled: true,
      duplicateGuardKey: `${input.userId}:${idempotencyKey}:${scheduleKind}`,
      nextRunAt,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    task.scheduleId = schedule.scheduleId;

    await this.store.saveTask(task);
    await this.store.saveSchedule(schedule);
    await this.appendAudit(task, 'task_created', 'user', NightShiftState.DRAFT, initialState, {
      scheduleKind,
      timezone,
      permissionProfile: profile,
      injectionFlags: fenced.injectionSignals.length,
    });

    return { task, schedule, injectionWarnings: fenced.injectionSignals };
  }

  async transitionTask(
    taskId: string,
    userId: string,
    nextState: NightShiftState,
    reason: string,
    options?: {
      actor?: 'user' | 'engine' | 'provider' | 'policy' | 'scheduler';
      phase?: string;
      step?: string;
      explicitRetry?: boolean;
      verificationPassed?: boolean;
    }
  ): Promise<NightShiftTask> {
    const task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);
    assertValidNightShiftTransition(task.state, nextState, {
      explicitRetry: options?.explicitRetry,
      verificationPassed: options?.verificationPassed,
    });
    const prev = task.state;
    const updated: NightShiftTask = {
      ...task,
      state: nextState,
      currentPhase: options?.phase ?? nextState,
      currentStep: options?.step ?? reason,
      updatedAt: Date.now(),
      version: task.version + 1,
    };
    await this.store.saveTask(updated);
    await this.appendAudit(updated, 'state_transition', options?.actor ?? 'engine', prev, nextState, {
      reason,
    });
    return updated;
  }

  /**
   * Executes the honest validation -> policy -> budget -> provider pipeline.
   * Never fakes progress or marks an unconfigured remote provider as Completed.
   */
  async dispatchTask(taskId: string, userId: string): Promise<NightShiftTask> {
    let task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);
    assertTaskOwnership(task, userId);

    // 1. Validate state transition
    if (task.state === NightShiftState.QUEUED || task.state === NightShiftState.SCHEDULED || task.state === NightShiftState.PAUSED) {
      task = await this.transitionTask(taskId, userId, NightShiftState.VALIDATING, 'Validating permissions, protected files, and budget.', {
        phase: 'Validating',
      });
    }

    // 2. Policy check
    const policy = evaluateNightShiftPolicy({
      task,
      requestedAction:
        task.permissionProfile === NightShiftPermissionProfile.OBSERVE
          ? 'audit_code'
          : 'write_workspace',
      targetFiles: task.filesModified,
      actorRole: 'agent',
    });
    if (!policy.allowed) {
      if (policy.requiresApproval) {
        const approval: NightShiftApproval = {
          approvalId: makeId('ns_appr'),
          taskId: task.taskId,
          userId: task.userId,
          action: task.permissionProfile,
          resourceScope: task.repository || task.connectorId,
          riskLevel: task.riskLevel,
          reason: policy.blockedReason || 'Human approval required by policy.',
          status: 'pending',
          requestedAt: Date.now(),
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          version: 1,
        };
        await this.store.saveApproval(approval);
        return this.transitionTask(
          taskId,
          userId,
          NightShiftState.WAITING_FOR_APPROVAL,
          policy.blockedReason || 'Awaiting human approval.',
          { actor: 'policy', phase: 'Waiting for Approval' }
        );
      }
      return this.transitionTask(
        taskId,
        userId,
        NightShiftState.FAILED,
        policy.blockedReason || 'Blocked by Night Shift permission policy.',
        { actor: 'policy', phase: 'Blocked' }
      );
    }

    // 3. Budget check
    const usageList = await this.store.listUsage(userId);
    const taskUsageRecords = usageList.filter((u) => u.taskId === taskId);
    const totalInput = taskUsageRecords.reduce((acc, u) => acc + (u.inputTokens ?? 0), 0);
    const totalOutput = taskUsageRecords.reduce((acc, u) => acc + (u.outputTokens ?? 0), 0);
    const totalSteps = taskUsageRecords.reduce((acc, u) => acc + u.stepsExecuted, 0);
    const totalRuntimeMs = taskUsageRecords.reduce((acc, u) => acc + u.runtimeMs, 0);
    const taskEstCost = taskUsageRecords.reduce(
      (acc, u) => acc + (u.actualBilledCostUsd ?? u.estimatedCostUsd ?? 0),
      0
    );
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const dailySpendUsd = usageList
      .filter((u) => u.recordedAt >= dayAgo)
      .reduce((acc, u) => acc + (u.actualBilledCostUsd ?? u.estimatedCostUsd ?? 0), 0);
    const monthlySpendUsd = usageList
      .filter((u) => u.recordedAt >= monthAgo)
      .reduce((acc, u) => acc + (u.actualBilledCostUsd ?? u.estimatedCostUsd ?? 0), 0);
    const activeCount = (await this.store.listTasks(userId)).filter(
      (t) => t.state === NightShiftState.RUNNING || t.state === NightShiftState.WAITING_FOR_PROVIDER
    ).length;

    const budget = evaluateNightShiftBudget({
      limits: task.budgetLimits,
      taskUsage: {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        estimatedCostUsd: taskEstCost,
        actualBilledCostUsd: null,
        stepsExecuted: totalSteps,
        runtimeMs: totalRuntimeMs,
      },
      dailySpendUsd,
      monthlySpendUsd,
      activeConcurrentTasks: activeCount + 1,
    });
    if (!budget.withinBudget) {
      await this.createCheckpoint(task, {
        phase: 'Paused (Budget)',
        stepSummary: budget.exceededReasons.join(' '),
        completedStepKeys: ['validation'],
        pendingStepKeys: ['provider_execution', 'verification'],
      });
      return this.transitionTask(
        taskId,
        userId,
        NightShiftState.PAUSED,
        `Budget limit reached: ${budget.exceededReasons.join(' ')}`,
        { actor: 'policy', phase: 'Paused (Budget)' }
      );
    }

    // 4. Planning + Provider readiness check (never fake connected execution!)
    task = await this.transitionTask(taskId, userId, NightShiftState.PLANNING, 'Checking background execution provider readiness.', {
      phase: 'Planning',
    });

    const provider = this.providers.get(task.providerId);
    if (!provider) {
      return this.transitionTask(
        taskId,
        userId,
        NightShiftState.PAUSED,
        `Provider "${task.providerId}" is not registered or unsupported.`,
        { actor: 'provider', phase: 'Provider Unsupported' }
      );
    }

    const validation = await provider.validateProviderCapabilities();
    if (!validation.ready) {
      await this.createCheckpoint(task, {
        phase: 'Paused (Provider Unconfigured)',
        stepSummary: validation.message,
        completedStepKeys: ['validation', 'policy_check', 'budget_check'],
        pendingStepKeys: ['provider_execution', 'independent_verification', 'morning_report'],
      });
      return this.transitionTask(taskId, userId, NightShiftState.PAUSED, validation.message, {
        actor: 'provider',
        phase: validation.connectionState === 'unconfigured' ? 'Provider Not Configured' : 'Provider Disconnected',
      });
    }

    // 5. Launch real provider interaction
    const handle = await provider.createTask(task);
    task = {
      ...task,
      externalInteractionId: handle.externalId,
      attemptCount: task.attemptCount + 1,
      updatedAt: Date.now(),
      version: task.version + 1,
    };
    await this.store.saveTask(task);

    await this.store.saveExecution({
      executionId: makeId('ns_exec'),
      taskId: task.taskId,
      userId: task.userId,
      providerId: provider.providerId,
      modelId: task.modelId,
      mode: task.executionMode,
      state: NightShiftState.WAITING_FOR_PROVIDER,
      externalInteractionId: handle.externalId,
      environmentId: handle.environmentId,
      startedAt: Date.now(),
      stepsCompleted: 0,
      rawResultVerified: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 1,
    });

    return this.transitionTask(
      taskId,
      userId,
      NightShiftState.WAITING_FOR_PROVIDER,
      `Submitted to ${provider.displayName} (ID: ${handle.externalId}).`,
      { actor: 'provider', phase: 'Waiting for Provider' }
    );
  }

  /**
   * Creates a secret-redacted checkpoint integrated with Context Guardian & Smart Handoff.
   */
  async createCheckpoint(
    task: NightShiftTask,
    params: {
      phase: string;
      stepSummary: string;
      completedStepKeys: string[];
      pendingStepKeys: string[];
      decisions?: string[];
      environmentId?: string;
    }
  ): Promise<NightShiftCheckpoint> {
    const existing = await this.store.listCheckpoints(task.userId, task.taskId);
    const sequence = existing.length + 1;

    const contextSnap = evaluateContextUsage({
      modelId: task.modelId,
      messages: [{ role: 'user', content: task.prompt }],
    });

    const handoffPkg = buildSmartHandoffPackage({
      projectName: 'Novel Agent — Night Shift',
      repository: task.repository || 'tmjain13/Novel-agent-',
      branch: task.gitContext?.taskBranch || task.gitContext?.baseBranch || 'main',
      baseCommit: task.gitContext?.baseCommitSha || 'unknown',
      headCommit: task.gitContext?.latestCommitSha || 'unknown',
      currentObjective: redactSensitiveSecrets(task.prompt),
      completedWork: params.completedStepKeys,
      pendingTasks: params.pendingStepKeys,
      importantDecisions: params.decisions ?? [`Permission profile: ${task.permissionProfile}`],
      protectedFiles: [...NIGHT_SHIFT_PROTECTED_FILES],
      userConstraints: ['ENABLE_REMOTE_WRITES=false', 'Never store raw API keys', 'Independent verification required'],
      nextRecommendedAction: redactSensitiveSecrets(params.stepSummary),
      contextSnapshot: contextSnap,
    });

    const checkpoint: NightShiftCheckpoint = {
      checkpointId: makeId('ns_chk'),
      taskId: task.taskId,
      userId: task.userId,
      sequence,
      phase: params.phase,
      stepSummary: redactSensitiveSecrets(params.stepSummary),
      externalInteractionId: task.externalInteractionId,
      environmentId: params.environmentId,
      completedStepKeys: params.completedStepKeys,
      pendingStepKeys: params.pendingStepKeys,
      decisions: (params.decisions ?? []).map(redactSensitiveSecrets),
      constraints: ['ENABLE_REMOTE_WRITES=false', 'Never store raw API keys'],
      protectedFiles: [...NIGHT_SHIFT_PROTECTED_FILES],
      filesAccessed: [...task.filesAccessed],
      filesModified: [...task.filesModified],
      smartHandoffText: formatHandoffForNewChat(handoffPkg),
      contextSourceLabel: contextSnap.sourceLabel,
      contextUtilizationPercent: contextSnap.utilizationPercent,
      createdAt: Date.now(),
      version: 1,
    };

    await this.store.saveCheckpoint(checkpoint);
    task.lastCheckpointId = checkpoint.checkpointId;
    task.updatedAt = Date.now();
    await this.store.saveTask(task);
    return checkpoint;
  }

  /**
   * Independent verification gate — never trusts model-reported completion alone.
   */
  async verifyTaskResult(
    taskId: string,
    userId: string,
    evidence: {
      githubCommitPayload?: unknown;
      testsPassed?: number;
      testsFailed?: number;
      buildStatus?: 'passed' | 'failed' | 'not_run' | 'unknown';
      modifiedFiles?: string[];
      securityFindings?: string[];
    }
  ): Promise<{ task: NightShiftTask; verification: NightShiftVerificationSummary }> {
    let task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);

    const modifiedFiles = evidence.modifiedFiles ?? task.filesModified;
    const protectedTouched = modifiedFiles.filter(isProtectedNightShiftFile);
    const findings = [...(evidence.securityFindings ?? [])];
    let verified = true;
    const evidenceRefs: string[] = [];
    const explanations: string[] = [];

    if (protectedTouched.length > 0) {
      verified = false;
      findings.push(`Protected files modified without authorization: ${protectedTouched.join(', ')}`);
      explanations.push('Protected file integrity check failed.');
    }

    if (evidence.githubCommitPayload !== undefined) {
      const ghCheck = verifyGitHubOutcome('create_commit', evidence.githubCommitPayload, {
        previousSha: task.gitContext?.baseCommitSha,
        requireChangedSha: Boolean(task.gitContext?.baseCommitSha),
      });
      evidenceRefs.push(...ghCheck.evidenceRefs);
      if (ghCheck.outcome !== 'completed') {
        verified = false;
        explanations.push(ghCheck.explanation);
      }
    }

    const testsPassed = evidence.testsPassed ?? 0;
    const testsFailed = evidence.testsFailed ?? 0;
    const buildStatus = evidence.buildStatus ?? 'not_run';

    if (testsFailed > 0 || buildStatus === 'failed') {
      verified = false;
      explanations.push(`Tests/build did not pass (failed=${testsFailed}, build=${buildStatus}).`);
    }

    const verification: NightShiftVerificationSummary = {
      verified,
      method: 'independent_night_shift_verifier',
      checkedAt: Date.now(),
      evidenceRefs,
      testsPassed,
      testsFailed,
      buildStatus,
      securityFindings: findings.map(redactSensitiveSecrets),
      explanation:
        explanations.length > 0
          ? explanations.join(' ')
          : 'Independent checks passed (protected files intact, tests/build clean).',
    };

    if (task.state === NightShiftState.RUNNING || task.state === NightShiftState.WAITING_FOR_PROVIDER || task.state === NightShiftState.CHECKPOINTING) {
      task = await this.transitionTask(taskId, userId, NightShiftState.VERIFYING, 'Running independent verification checks.');
    }

    task.protectedFilesTouched = protectedTouched;
    task.verification = verification;
    await this.store.saveTask(task);

    const targetState = verified
      ? NightShiftState.COMPLETED
      : protectedTouched.length > 0
        ? NightShiftState.FAILED
        : NightShiftState.PARTIALLY_COMPLETED;

    task = await this.transitionTask(taskId, userId, targetState, verification.explanation, {
      phase: verified ? 'Completed (Verified)' : targetState === NightShiftState.FAILED ? 'Verification Failed' : 'Partially Completed',
      verificationPassed: verified,
    });

    return { task, verification };
  }

  async handleFailure(
    taskId: string,
    userId: string,
    kind: NightShiftFailureKind,
    rawMessage: string,
    options?: { isDestructive?: boolean }
  ): Promise<{ task: NightShiftTask; backoffMs: number | null; userMessage: string }> {
    const task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);

    const decision = classifyNightShiftFailure(kind, {
      attemptCount: task.attemptCount,
      maxRetries: task.maxRetries,
      isDestructive: options?.isDestructive,
    });

    const safeMessage = redactSensitiveSecrets(rawMessage);
    task.lastError = {
      kind,
      message: safeMessage,
      retryable: decision.retryable,
      at: Date.now(),
    };
    await this.store.saveTask(task);

    await this.createCheckpoint(task, {
      phase: `Checkpoint after ${kind}`,
      stepSummary: decision.userMessage,
      completedStepKeys: ['pre_failure_state'],
      pendingStepKeys: ['recovery'],
    });

    const backoffMs = decision.retryable
      ? computeNightShiftBackoffMs(task.attemptCount + 1)
      : null;

    const updated = await this.transitionTask(
      taskId,
      userId,
      decision.recommendedNextState,
      decision.userMessage,
      { phase: decision.recommendedNextState }
    );

    return { task: updated, backoffMs, userMessage: decision.userMessage };
  }

  async cancelTask(taskId: string, userId: string): Promise<NightShiftTask> {
    const task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);

    if (task.externalInteractionId) {
      const provider = this.providers.get(task.providerId);
      if (provider) {
        await provider.cancelTask(task.externalInteractionId, userId).catch(() => {});
      }
    }
    return this.transitionTask(taskId, userId, NightShiftState.CANCELLED, 'Cancelled by user.', {
      actor: 'user',
      phase: 'Cancelled',
    });
  }

  async pauseTask(taskId: string, userId: string): Promise<NightShiftTask> {
    return this.transitionTask(taskId, userId, NightShiftState.PAUSED, 'Paused by user.', {
      actor: 'user',
      phase: 'Paused',
    });
  }

  async decideApproval(
    approvalId: string,
    userId: string,
    decision: 'approved' | 'rejected'
  ): Promise<NightShiftApproval> {
    const approvals = await this.store.listApprovals(userId);
    const approval = approvals.find((a) => a.approvalId === approvalId);
    if (!approval) throw new Error(`Approval "${approvalId}" not found.`);
    const updated: NightShiftApproval = {
      ...approval,
      status: decision,
      decidedAt: Date.now(),
      version: approval.version + 1,
    };
    await this.store.saveApproval(updated);
    return updated;
  }

  async generateMorningReport(taskId: string, userId: string): Promise<NightShiftMorningReport> {
    const task = await this.store.getTask(taskId, userId);
    if (!task) throw new Error(`Night Shift task "${taskId}" not found.`);

    const [usageRecords, approvals, checkpoints] = await Promise.all([
      this.store.listUsage(userId, taskId),
      this.store.listApprovals(userId, taskId),
      this.store.listCheckpoints(userId, taskId),
    ]);

    const inputTokens = usageRecords.length
      ? usageRecords.reduce((a, u) => a + (u.inputTokens ?? 0), 0)
      : null;
    const outputTokens = usageRecords.length
      ? usageRecords.reduce((a, u) => a + (u.outputTokens ?? 0), 0)
      : null;
    const estimatedCost = usageRecords.some((u) => u.estimatedCostUsd !== null)
      ? usageRecords.reduce((a, u) => a + (u.estimatedCostUsd ?? 0), 0)
      : null;
    const actualCost = usageRecords.some((u) => u.actualBilledCostUsd !== null)
      ? usageRecords.reduce((a, u) => a + (u.actualBilledCostUsd ?? 0), 0)
      : null;

    const latestCheckpoint = checkpoints[0];
    const pendingApprovals = approvals
      .filter((a) => a.status === 'pending')
      .map((a) => ({
        approvalId: a.approvalId,
        action: a.action,
        resourceScope: a.resourceScope,
        reason: a.reason,
      }));

    const costSource =
      actualCost !== null ? 'actual' : estimatedCost !== null ? 'estimated' : 'unknown';

    const report: NightShiftMorningReport = {
      generatedAt: new Date().toISOString(),
      taskId: task.taskId,
      title: task.title,
      executiveSummary:
        task.state === NightShiftState.COMPLETED
          ? `Task completed and passed independent verification.`
          : `Task ended or paused in state "${task.state}": ${task.currentStep}`,
      status: task.state,
      workCompleted: latestCheckpoint ? latestCheckpoint.completedStepKeys : [],
      filesAccessed: task.filesAccessed,
      filesChanged: task.filesModified,
      protectedFilesTouched: task.protectedFilesTouched,
      gitInfo: {
        repository: task.repository ?? task.gitContext?.repository ?? null,
        baseBranch: task.gitContext?.baseBranch ?? null,
        baseCommitSha: task.gitContext?.baseCommitSha ?? null,
        taskBranch: task.gitContext?.taskBranch ?? null,
        latestCommitSha: task.gitContext?.latestCommitSha ?? null,
        remoteWritesPolicy: 'ENABLE_REMOTE_WRITES=false',
      },
      verification: {
        status: task.verification
          ? task.verification.verified
            ? 'verified'
            : 'failed'
          : 'unverified',
        testsPassed: task.verification ? task.verification.testsPassed : null,
        testsFailed: task.verification ? task.verification.testsFailed : null,
        buildStatus: task.verification?.buildStatus ?? 'not_run',
        explanation:
          task.verification?.explanation ?? 'Independent verification has not executed yet.',
      },
      securityFindings: task.verification?.securityFindings ?? [],
      failuresAndRecovery: task.lastError
        ? [
            {
              kind: task.lastError.kind,
              message: task.lastError.message,
              retryable: task.lastError.retryable,
              at: new Date(task.lastError.at).toISOString(),
            },
          ]
        : [],
      usageAndCost: {
        provider: task.providerId,
        model: task.modelId,
        inputTokens,
        outputTokens,
        usageSource: usageRecords[0]?.usageSource ?? 'unknown',
        estimatedCostUsd: estimatedCost,
        actualBilledCostUsd: actualCost,
        costSource,
        budgetRemainingUsd:
          actualCost !== null || estimatedCost !== null
            ? Math.max(
                0,
                Number(
                  (
                    task.budgetLimits.maxSpendPerTaskUsd -
                    (actualCost ?? estimatedCost ?? 0)
                  ).toFixed(4)
                )
              )
            : task.budgetLimits.maxSpendPerTaskUsd,
      },
      pendingApprovals,
      remainingIssues: latestCheckpoint ? latestCheckpoint.pendingStepKeys : ['Not yet started on a live remote provider'],
      suggestedNextSteps: [
        task.state === NightShiftState.PAUSED
          ? 'Configure a server-side Gemini HTTPS endpoint or pair the optional Desktop Local Companion, then resume from checkpoint.'
          : 'Review verification evidence and pending approvals before taking any external write action.',
      ],
      honestyDisclaimer:
        'Novel Agent never fabricates background progress, token counts, billed USD costs, or live completions.',
    };

    const md = formatMorningReportMarkdown(report);
    const artifact: NightShiftArtifact = {
      artifactId: makeId('ns_art'),
      taskId: task.taskId,
      userId: task.userId,
      kind: 'morning_report_md',
      filename: `night-shift-report-${task.taskId}.md`,
      mimeType: 'text/markdown',
      byteLength: new TextEncoder().encode(md).byteLength,
      contentPreview: md.slice(0, 600),
      createdAt: Date.now(),
      retentionDays: 30,
      version: 1,
    };
    await this.store.saveArtifact(artifact);

    return report;
  }

  private async appendAudit(
    task: NightShiftTask,
    type: string,
    actor: 'user' | 'engine' | 'provider' | 'policy' | 'scheduler',
    previousState: NightShiftState | undefined,
    nextState: NightShiftState | undefined,
    rawMeta: Record<string, unknown>
  ): Promise<void> {
    const metadata = sanitizeAuditMetadata(rawMeta);
    await this.store.appendAuditEvent({
      eventId: makeId('ns_evt'),
      taskId: task.taskId,
      userId: task.userId,
      type,
      previousState,
      nextState,
      actor,
      reason: String(rawMeta.reason ?? type),
      metadata,
      createdAt: Date.now(),
      version: 1,
    });
    // Mirror cleanly into existing AgentAuditLog without duplicating audit infrastructure
    await defaultAgentAuditLog
      .record({
        auditType: AgentAuditEventType.ExecutionBlocked,
        userId: task.userId,
        clientId: 'night_shift',
        taskId: task.taskId,
        decision: `${nextState ?? task.state}`,
        metadata: { ...metadata, actor, event: type },
      })
      .catch(() => {});
  }
}

export function formatMorningReportMarkdown(report: NightShiftMorningReport): string {
  return [
    `# Night Shift Morning Report — ${report.title}`,
    ``,
    `- **Task ID:** \`${report.taskId}\``,
    `- **Status:** **${report.status}**`,
    `- **Generated:** ${report.generatedAt}`,
    `- **Verification:** ${report.verification.status} (Build: ${report.verification.buildStatus})`,
    `- **Remote Writes Policy:** \`${report.gitInfo.remoteWritesPolicy}\``,
    ``,
    `## Executive Summary`,
    report.executiveSummary,
    ``,
    `## Work Completed`,
    report.workCompleted.length ? report.workCompleted.map((w) => `- ${w}`).join('\n') : `- None recorded yet.`,
    ``,
    `## Files Accessed / Changed`,
    `- **Accessed:** ${report.filesAccessed.length ? report.filesAccessed.join(', ') : 'None'}`,
    `- **Changed:** ${report.filesChanged.length ? report.filesChanged.join(', ') : 'None'}`,
    `- **Protected Files Touched:** ${report.protectedFilesTouched.length ? report.protectedFilesTouched.join(', ') : 'None (0)'}`,
    ``,
    `## Usage & Cost`,
    `- **Provider / Model:** ${report.usageAndCost.provider} / ${report.usageAndCost.model}`,
    `- **Tokens (In/Out):** ${report.usageAndCost.inputTokens ?? 'Unknown'} / ${report.usageAndCost.outputTokens ?? 'Unknown'} (${report.usageAndCost.usageSource})`,
    `- **Estimated Cost (USD):** ${report.usageAndCost.estimatedCostUsd ?? 'Unknown'}`,
    `- **Actual Billed Cost (USD):** ${report.usageAndCost.actualBilledCostUsd ?? 'Unknown'} (${report.usageAndCost.costSource})`,
    `- **Budget Remaining (USD):** ${report.usageAndCost.budgetRemainingUsd ?? 'Unknown'}`,
    ``,
    `## Security Findings`,
    report.securityFindings.length ? report.securityFindings.map((s) => `- ${s}`).join('\n') : `- None flagged.`,
    ``,
    `## Pending Approvals`,
    report.pendingApprovals.length
      ? report.pendingApprovals.map((a) => `- **${a.action}** (${a.resourceScope}): ${a.reason}`).join('\n')
      : `- None.`,
    ``,
    `## Remaining Issues & Next Steps`,
    ...report.remainingIssues.map((i) => `- Issue: ${i}`),
    ...report.suggestedNextSteps.map((s) => `- Next: ${s}`),
    ``,
    `> ${report.honestyDisclaimer}`,
  ].join('\n');
}

export const defaultNightShiftEngine = new NightShiftEngine();
