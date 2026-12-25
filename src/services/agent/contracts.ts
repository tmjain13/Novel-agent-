import { validateAgainstSchema, ValidationResult, JsonSchema } from './schemaValidator';

export const CONTRACT_SCHEMA_VERSION = '1.0.0' as const;

export enum TaskStatus {
  Created = 'created',
  Validating = 'validating',
  AwaitingApproval = 'awaiting_approval',
  Ready = 'ready',
  Running = 'running',
  Paused = 'paused',
  Failed = 'failed',
  Completed = 'completed',
  Cancelled = 'cancelled',
}

export enum VerificationStatus {
  Completed = 'completed',
  PartiallyCompleted = 'partially_completed',
  Failed = 'failed',
  BlockedByPermission = 'blocked_by_permission',
  NotVerifiable = 'not_verifiable',
}

export enum PermissionTier {
  Observe = 'observe',
  Read = 'read',
  Prepare = 'prepare',
  Draft = 'draft',
  ExecuteApproved = 'execute_approved',
  ScopedAutomation = 'scoped_automation',
  SensitiveAction = 'sensitive_action',
}

export enum RiskLevel {
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  Critical = 'critical',
}

export enum ExecutionEnvironment {
  BrowserLocal = 'browser_local',
  RemoteWorker = 'remote_worker',
  LocalCompanion = 'local_companion',
}

export enum ApprovalStatus {
  Pending = 'pending',
  Approved = 'approved',
  Rejected = 'rejected',
  Expired = 'expired',
  Consumed = 'consumed',
}

export enum ArtifactKind {
  Report = 'report',
  Diff = 'diff',
  File = 'file',
  Screenshot = 'screenshot',
  TestResult = 'test_result',
  Link = 'link',
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  retryableErrors: string[];
}

export interface TargetResource {
  kind: string;
  id: string;
  label?: string;
}

export interface RequestedPermission {
  connectorId: string;
  action: string;
  tier: PermissionTier;
  resourcePattern: string;
  reason?: string;
}

export interface VerificationRequirement {
  method: string;
  expectedCondition: string;
  required: boolean;
}

/**
 * Versioned task contract submitted by an external AI host (ChatGPT, Claude, Gemini, MCP client).
 * Never carries API keys, OAuth tokens, or authorization grants.
 */
export interface ExternalTask {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  taskId: string;
  externalClientId: string;
  goal: string;
  instructions: string[];
  constraints: string[];
  targetResources: TargetResource[];
  requiredCapabilities: string[];
  requestedPermissions: RequestedPermission[];
  completionConditions: string[];
  verificationRequirements: VerificationRequirement[];
  createdAt: number;
  expiresAt: number;
  metadata?: Record<string, string | number | boolean | null>;
}

/**
 * Executable step within a task DAG.
 */
export interface TaskStep {
  stepId: string;
  taskId: string;
  capabilityId: string;
  dependencies: string[];
  input: Record<string, unknown>;
  status: TaskStatus;
  idempotencyKey: string;
  timeoutMs: number;
  retryPolicy: RetryPolicy;
  approvalRequirement: {
    required: boolean;
    riskLevel: RiskLevel;
    reason?: string;
  };
  verificationRequirement: VerificationRequirement | null;
  startedAt: number | null;
  completedAt: number | null;
  resultReference: string | null;
  error: {
    code: string;
    message: string;
  } | null;
}

/**
 * Standardized descriptor registered in the Universal Capability Registry.
 */
export interface CapabilityDescriptor {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  name: string;
  description: string;
  connectorId: string;
  version: string;
  readOnly: boolean;
  riskLevel: RiskLevel;
  requiredScopes: string[];
  authRequirement: 'none' | 'session_token' | 'oauth_pkce' | 'api_key_ram';
  environment: ExecutionEnvironment;
  approvalRequired: boolean;
  reversible: boolean;
  timeoutMs: number;
  retryPolicy: RetryPolicy;
  verificationMethod: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
}

/**
 * Time-bounded, resource-scoped permission grant. Never granted by external AI input.
 */
export interface PermissionGrant {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  grantId: string;
  connectorId: string;
  accountId: string | null;
  resourcePattern: string;
  action: string;
  tier: PermissionTier;
  riskCeiling: RiskLevel;
  environment: ExecutionEnvironment;
  grantedAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

/**
 * Tamper-evident, single-use human approval record bound by canonical SHA-256 request hash.
 */
export interface ApprovalRequest {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  approvalId: string;
  taskId: string | null;
  stepId: string | null;
  sessionId: string;
  clientId: string;
  userId: string | null;
  resource: string;
  action: string;
  requestHash: string;
  previewDiff: {
    before: string;
    after: string;
    description: string;
  };
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

/**
 * Honest post-execution verification outcome.
 */
export interface VerificationOutcome {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  status: VerificationStatus;
  method: string;
  checkedAt: number;
  evidenceSummary: string;
  details?: Record<string, string | number | boolean | null>;
}

/**
 * Structured output reference produced by executing a step/task.
 * Must never contain raw API keys, OAuth tokens, or unredacted secrets.
 */
export interface ArtifactRecord {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  artifactId: string;
  taskId: string;
  stepId: string | null;
  kind: ArtifactKind;
  name: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string | null;
  locationRef: string;
  createdAt: number;
  untrusted: boolean;
}

/**
 * Explicit envelope marking external data as untrusted input.
 * Callers must never treat `content` as authorization or executable code.
 */
export interface UntrustedEnvelope<T = unknown> {
  trust: 'untrusted';
  source: string;
  content: T;
  receivedAt: number;
  flags?: string[];
  truncated?: boolean;
}

const TARGET_RESOURCE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'id'],
  properties: {
    kind: { type: 'string', minLength: 1, maxLength: 64 },
    id: { type: 'string', minLength: 1, maxLength: 256 },
    label: { type: 'string', maxLength: 200 },
  },
};

const REQUESTED_PERMISSION_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['connectorId', 'action', 'tier', 'resourcePattern'],
  properties: {
    connectorId: { type: 'string', minLength: 1, maxLength: 100 },
    action: { type: 'string', minLength: 1, maxLength: 100 },
    tier: { type: 'string', enum: Object.values(PermissionTier) },
    resourcePattern: { type: 'string', minLength: 1, maxLength: 256 },
    reason: { type: 'string', maxLength: 500 },
  },
};

const VERIFICATION_REQ_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['method', 'expectedCondition', 'required'],
  properties: {
    method: { type: 'string', minLength: 1, maxLength: 100 },
    expectedCondition: { type: 'string', minLength: 1, maxLength: 500 },
    required: { type: 'boolean' },
  },
};

const RETRY_POLICY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['maxAttempts', 'backoffMs', 'retryableErrors'],
  properties: {
    maxAttempts: { type: 'integer', minimum: 1, maximum: 5 },
    backoffMs: { type: 'integer', minimum: 0, maximum: 60_000 },
    retryableErrors: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 80 },
    },
  },
};

export const EXTERNAL_TASK_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'schemaVersion',
    'taskId',
    'externalClientId',
    'goal',
    'instructions',
    'constraints',
    'targetResources',
    'requiredCapabilities',
    'requestedPermissions',
    'completionConditions',
    'verificationRequirements',
    'createdAt',
    'expiresAt',
  ],
  properties: {
    schemaVersion: { type: 'string', enum: [CONTRACT_SCHEMA_VERSION] },
    taskId: { type: 'string', minLength: 1, maxLength: 128 },
    externalClientId: { type: 'string', minLength: 1, maxLength: 128 },
    goal: { type: 'string', minLength: 1, maxLength: 2000 },
    instructions: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', minLength: 1, maxLength: 2000 },
    },
    constraints: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', minLength: 1, maxLength: 1000 },
    },
    targetResources: {
      type: 'array',
      maxItems: 50,
      items: TARGET_RESOURCE_SCHEMA,
    },
    requiredCapabilities: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', minLength: 1, maxLength: 128 },
    },
    requestedPermissions: {
      type: 'array',
      maxItems: 50,
      items: REQUESTED_PERMISSION_SCHEMA,
    },
    completionConditions: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', minLength: 1, maxLength: 500 },
    },
    verificationRequirements: {
      type: 'array',
      maxItems: 50,
      items: VERIFICATION_REQ_SCHEMA,
    },
    createdAt: { type: 'integer', minimum: 0 },
    expiresAt: { type: 'integer', minimum: 0 },
    metadata: {
      type: 'object',
      additionalProperties: true,
    },
  },
};

export const TASK_STEP_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'stepId',
    'taskId',
    'capabilityId',
    'dependencies',
    'input',
    'status',
    'idempotencyKey',
    'timeoutMs',
    'retryPolicy',
    'approvalRequirement',
    'verificationRequirement',
    'startedAt',
    'completedAt',
    'resultReference',
    'error',
  ],
  properties: {
    stepId: { type: 'string', minLength: 1, maxLength: 128 },
    taskId: { type: 'string', minLength: 1, maxLength: 128 },
    capabilityId: { type: 'string', minLength: 1, maxLength: 128 },
    dependencies: {
      type: 'array',
      maxItems: 50,
      items: { type: 'string', minLength: 1, maxLength: 128 },
    },
    input: { type: 'object', additionalProperties: true },
    status: { type: 'string', enum: Object.values(TaskStatus) },
    idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 300_000 },
    retryPolicy: RETRY_POLICY_SCHEMA,
    approvalRequirement: {
      type: 'object',
      additionalProperties: false,
      required: ['required', 'riskLevel'],
      properties: {
        required: { type: 'boolean' },
        riskLevel: { type: 'string', enum: Object.values(RiskLevel) },
        reason: { type: 'string', maxLength: 500 },
      },
    },
    verificationRequirement: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['method', 'expectedCondition', 'required'],
      properties: {
        method: { type: 'string', minLength: 1, maxLength: 100 },
        expectedCondition: { type: 'string', minLength: 1, maxLength: 500 },
        required: { type: 'boolean' },
      },
    },
    startedAt: { type: ['integer', 'null'], minimum: 0 },
    completedAt: { type: ['integer', 'null'], minimum: 0 },
    resultReference: { type: ['string', 'null'], maxLength: 256 },
    error: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['code', 'message'],
      properties: {
        code: { type: 'string', minLength: 1, maxLength: 80 },
        message: { type: 'string', maxLength: 1000 },
      },
    },
  },
};

export function validateExternalTask(input: unknown): ValidationResult {
  const result = validateAgainstSchema(input, EXTERNAL_TASK_JSON_SCHEMA, { strict: true });
  if (!result.valid) return result;
  const task = input as ExternalTask;
  if (task.expiresAt <= task.createdAt) {
    return {
      valid: false,
      errors: [{ path: '$.expiresAt', message: 'expiresAt must be greater than createdAt.' }],
    };
  }
  return result;
}

export function validateTaskStep(input: unknown): ValidationResult {
  return validateAgainstSchema(input, TASK_STEP_JSON_SCHEMA, { strict: true });
}
