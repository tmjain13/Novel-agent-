import { RiskLevel } from '../agent/contracts';

export const NIGHT_SHIFT_POLICY_VERSION = '2026-12-night-shift.1' as const;

export const NIGHT_SHIFT_PROTECTED_FILES: readonly string[] = [
  'worker/mcpWorker.ts',
  'wrangler.jsonc',
  'package.json',
  'bun.lock',
];

export const NIGHT_SHIFT_ENABLE_REMOTE_WRITES = false as const;

export enum NightShiftState {
  DRAFT = 'DRAFT',
  QUEUED = 'QUEUED',
  SCHEDULED = 'SCHEDULED',
  VALIDATING = 'VALIDATING',
  PLANNING = 'PLANNING',
  WAITING_FOR_PROVIDER = 'WAITING_FOR_PROVIDER',
  RUNNING = 'RUNNING',
  CHECKPOINTING = 'CHECKPOINTING',
  VERIFYING = 'VERIFYING',
  RETRYING = 'RETRYING',
  PAUSED = 'PAUSED',
  WAITING_FOR_APPROVAL = 'WAITING_FOR_APPROVAL',
  COMPLETED = 'COMPLETED',
  PARTIALLY_COMPLETED = 'PARTIALLY_COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
}

export enum NightShiftPermissionProfile {
  OBSERVE = 'OBSERVE',
  ASSISTED_DEVELOPMENT = 'ASSISTED_DEVELOPMENT',
  AUTONOMOUS_DEVELOPMENT = 'AUTONOMOUS_DEVELOPMENT',
  CUSTOM_POLICY = 'CUSTOM_POLICY',
}

export type NightShiftExecutionMode = 'remote_background' | 'local_companion';

export type NightShiftPriority = 'low' | 'normal' | 'high';

export type NightShiftScheduleKind =
  | 'start_immediately'
  | 'start_tonight'
  | 'specific_time'
  | 'recurring_nightly'
  | 'after_task'
  | 'repository_event';

export type NightShiftAgentRole =
  | 'planner'
  | 'researcher'
  | 'developer'
  | 'security_auditor'
  | 'test_engineer'
  | 'documentation'
  | 'reviewer';

export type NightShiftFailureKind =
  | 'provider_timeout'
  | 'rate_limit'
  | 'invalid_credentials'
  | 'network_interruption'
  | 'context_exhausted'
  | 'worker_interruption'
  | 'browser_crash'
  | 'sandbox_failure'
  | 'github_api_error'
  | 'repo_conflict'
  | 'budget_exhausted'
  | 'invalid_model_output'
  | 'verification_failed';

export type NightShiftCostSource = 'actual' | 'estimated' | 'unknown';

export type ProviderSupportStatus =
  | 'documented'
  | 'implemented'
  | 'locally_tested'
  | 'live_verified'
  | 'unsupported';

export interface NightShiftCustomPolicy {
  permittedRepositories: string[];
  permittedFolders: string[];
  permittedConnectors: string[];
  permittedOperations: string[];
  maxRuntimeMinutes: number;
  maxTaskCount: number;
  maxSpendUsd: number;
  requireApprovalForCommits: boolean;
  requireApprovalForBranchPush: boolean;
  requireApprovalForExternalMutations: boolean;
  allowedHoursStart?: string; // HH:MM in user timezone
  allowedHoursEnd?: string; // HH:MM in user timezone
}

export interface NightShiftBudgetLimits {
  maxSpendPerTaskUsd: number;
  maxDailySpendUsd: number;
  maxMonthlySpendUsd: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxAgentSteps: number;
  maxRuntimeMinutes: number;
  maxRetries: number;
  maxConcurrentTasks: number;
}

export interface NightShiftGitContext {
  repository: string;
  baseBranch: string;
  baseCommitSha: string;
  taskBranch?: string;
  latestCommitSha?: string;
  draftPrRequested?: boolean;
  draftPrUrl?: string;
}

export interface NightShiftVerificationSummary {
  verified: boolean;
  method: string;
  checkedAt: number;
  evidenceRefs: string[];
  testsPassed: number;
  testsFailed: number;
  buildStatus: 'passed' | 'failed' | 'not_run' | 'unknown';
  securityFindings: string[];
  explanation: string;
}

export interface NightShiftTask {
  taskId: string;
  userId: string;
  title: string;
  prompt: string;
  state: NightShiftState;
  executionMode: NightShiftExecutionMode;
  providerId: string;
  modelId: string;
  permissionProfile: NightShiftPermissionProfile;
  customPolicy?: NightShiftCustomPolicy;
  connectorId: string;
  repository?: string;
  gitContext?: NightShiftGitContext;
  expectedDeliverables: string[];
  priority: NightShiftPriority;
  riskLevel: RiskLevel;
  budgetLimits: NightShiftBudgetLimits;
  multiAgentRoles: NightShiftAgentRole[]; // Empty or ['developer'] by default; multi-agent explicit opt-in
  idempotencyKey: string;
  currentPhase: string;
  currentStep: string;
  attemptCount: number;
  maxRetries: number;
  externalInteractionId?: string;
  lastCheckpointId?: string;
  filesAccessed: string[];
  filesModified: string[];
  protectedFilesTouched: string[];
  lastError?: {
    kind: NightShiftFailureKind;
    message: string;
    retryable: boolean;
    at: number;
  };
  verification?: NightShiftVerificationSummary;
  scheduleId?: string;
  dependsOnTaskId?: string;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  retentionDays: number;
  version: number;
}

export interface NightShiftSchedule {
  scheduleId: string;
  userId: string;
  taskId: string;
  kind: NightShiftScheduleKind;
  timezone: string;
  scheduledForMs: number | null;
  nightlyHour?: number; // 0-23 in timezone
  nightlyMinute?: number; // 0-59
  afterTaskId?: string;
  repositoryEvent?: string;
  enabled: boolean;
  duplicateGuardKey: string;
  lastTriggeredAt?: number;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface NightShiftExecution {
  executionId: string;
  taskId: string;
  userId: string;
  providerId: string;
  modelId: string;
  mode: NightShiftExecutionMode;
  state: NightShiftState;
  externalInteractionId?: string;
  environmentId?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  stepsCompleted: number;
  outputSummary?: string;
  rawResultVerified: boolean;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface NightShiftCheckpoint {
  checkpointId: string;
  taskId: string;
  userId: string;
  sequence: number;
  phase: string;
  stepSummary: string;
  externalInteractionId?: string;
  environmentId?: string;
  completedStepKeys: string[];
  pendingStepKeys: string[];
  decisions: string[];
  constraints: string[];
  protectedFiles: string[];
  filesAccessed: string[];
  filesModified: string[];
  smartHandoffText: string; // Secret-redacted Smart Handoff payload
  contextSourceLabel: 'Reported by Host' | 'Estimated' | 'Unknown';
  contextUtilizationPercent: number | null;
  createdAt: number;
  version: number;
}

export interface NightShiftApproval {
  approvalId: string;
  taskId: string;
  userId: string;
  action: string;
  resourceScope: string;
  riskLevel: RiskLevel;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  requestedAt: number;
  decidedAt?: number;
  expiresAt: number;
  version: number;
}

export interface NightShiftUsage {
  usageId: string;
  taskId: string;
  executionId?: string;
  userId: string;
  providerId: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  usageSource: NightShiftCostSource;
  estimatedCostUsd: number | null;
  actualBilledCostUsd: number | null;
  costSource: NightShiftCostSource;
  stepsExecuted: number;
  runtimeMs: number;
  recordedAt: number;
  version: number;
}

export interface NightShiftArtifact {
  artifactId: string;
  taskId: string;
  userId: string;
  kind: 'morning_report_md' | 'morning_report_json' | 'patch' | 'audit_log' | 'handoff_package' | 'other';
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256?: string;
  contentPreview: string;
  createdAt: number;
  retentionDays: number;
  version: number;
}

export interface NightShiftAuditEvent {
  eventId: string;
  taskId: string;
  userId: string;
  type: string;
  previousState?: NightShiftState;
  nextState?: NightShiftState;
  actor: 'user' | 'engine' | 'provider' | 'policy' | 'scheduler';
  reason: string;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: number;
  version: number;
}

export interface NightShiftMorningReport {
  generatedAt: string;
  taskId: string;
  title: string;
  executiveSummary: string;
  status: NightShiftState;
  workCompleted: string[];
  filesAccessed: string[];
  filesChanged: string[];
  protectedFilesTouched: string[];
  gitInfo: {
    repository: string | null;
    baseBranch: string | null;
    baseCommitSha: string | null;
    taskBranch: string | null;
    latestCommitSha: string | null;
    remoteWritesPolicy: 'ENABLE_REMOTE_WRITES=false';
  };
  verification: {
    status: 'verified' | 'unverified' | 'failed';
    testsPassed: number | null;
    testsFailed: number | null;
    buildStatus: string;
    explanation: string;
  };
  securityFindings: string[];
  failuresAndRecovery: Array<{
    kind: NightShiftFailureKind;
    message: string;
    retryable: boolean;
    at: string;
  }>;
  usageAndCost: {
    provider: string;
    model: string;
    inputTokens: number | null;
    outputTokens: number | null;
    usageSource: NightShiftCostSource;
    estimatedCostUsd: number | null;
    actualBilledCostUsd: number | null;
    costSource: NightShiftCostSource;
    budgetRemainingUsd: number | null;
  };
  pendingApprovals: Array<{
    approvalId: string;
    action: string;
    resourceScope: string;
    reason: string;
  }>;
  remainingIssues: string[];
  suggestedNextSteps: string[];
  honestyDisclaimer: string;
}

export interface ProviderCapabilityEntry {
  providerId: string;
  displayName: string;
  productDistinction: string;
  backgroundExecution: ProviderSupportStatus;
  longRunningTasks: ProviderSupportStatus;
  codeExecution: ProviderSupportStatus;
  filesystemAccess: ProviderSupportStatus;
  networkAccess: ProviderSupportStatus;
  toolCalling: ProviderSupportStatus;
  taskPersistence: ProviderSupportStatus;
  taskContinuation: ProviderSupportStatus;
  cancellation: ProviderSupportStatus;
  usageReporting: ProviderSupportStatus;
  billingVisibility: ProviderSupportStatus;
  maxExecutionDuration: string;
  authMethod: string;
  knownLimitations: string[];
  configuredInRuntime: boolean;
  requiresPaidTier: boolean;
  remoteExecutionAvailable: boolean;
}

export interface ProviderTaskHandle {
  externalId: string;
  providerId: string;
  modelId: string;
  environmentId?: string;
  state: 'queued' | 'in_progress' | 'requires_action' | 'completed' | 'failed' | 'cancelled';
  createdAt: number;
  honestyNote: string;
}

export interface ProviderUsageReport {
  providerId: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  usageSource: NightShiftCostSource;
  estimatedCostUsd: number | null;
  actualBilledCostUsd: number | null;
  costSource: NightShiftCostSource;
}

export interface ProviderValidationResult {
  ready: boolean;
  configured: boolean;
  supportedFeatures: string[];
  unsupportedFeatures: string[];
  missingRequirements: string[];
  connectionState: 'connected' | 'disconnected' | 'unconfigured' | 'unsupported';
  message: string;
}

/**
 * Provider-agnostic interface for autonomous background execution adapters.
 * Implementations must honestly report unsupported capabilities and never fake execution.
 */
export interface BackgroundAgentProvider {
  readonly providerId: string;
  readonly displayName: string;
  getCapabilityEntry(): ProviderCapabilityEntry;
  validateProviderCapabilities(): Promise<ProviderValidationResult>;
  createTask(task: NightShiftTask): Promise<ProviderTaskHandle>;
  startTask(handle: ProviderTaskHandle, task: NightShiftTask): Promise<ProviderTaskHandle>;
  getTaskStatus(externalId: string, ownerUserId: string): Promise<ProviderTaskHandle>;
  continueTask(
    externalId: string,
    ownerUserId: string,
    instruction: string,
    checkpoint?: NightShiftCheckpoint
  ): Promise<ProviderTaskHandle>;
  cancelTask(externalId: string, ownerUserId: string): Promise<{ cancelled: boolean; message: string }>;
  retrieveResult(
    externalId: string,
    ownerUserId: string
  ): Promise<{ summary: string; rawOutput: string; filesAccessed: string[]; filesModified: string[]; verified: boolean }>;
  retrieveArtifacts(externalId: string, ownerUserId: string): Promise<NightShiftArtifact[]>;
  getUsage(externalId: string, ownerUserId: string): Promise<ProviderUsageReport>;
}

export const DEFAULT_NIGHT_SHIFT_BUDGET: NightShiftBudgetLimits = {
  maxSpendPerTaskUsd: 0.0, // Zero recurring spend default until user explicitly raises budget
  maxDailySpendUsd: 0.0,
  maxMonthlySpendUsd: 0.0,
  maxInputTokens: 100_000,
  maxOutputTokens: 25_000,
  maxAgentSteps: 12,
  maxRuntimeMinutes: 30,
  maxRetries: 2,
  maxConcurrentTasks: 1,
};
