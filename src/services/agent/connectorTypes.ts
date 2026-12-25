import { RiskLevel, UntrustedEnvelope, VerificationStatus } from './contracts';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionEvaluationResult,
} from './permissionTypes';
import { JsonSchema } from './schemaValidator';

export enum ConnectorAuthStatus {
  NotRequired = 'not_required',
  Connected = 'connected',
  RequiresAuth = 'requires_auth',
  Expired = 'expired',
  Revoked = 'revoked',
}

export enum ConnectorStatus {
  Registered = 'registered',
  Connected = 'connected',
  Disconnected = 'disconnected',
  Degraded = 'degraded',
  Error = 'error',
  Disposed = 'disposed',
}

export interface ConnectorHealthReport {
  connectorId: string;
  healthy: boolean;
  status: ConnectorStatus;
  authenticationStatus: ConnectorAuthStatus;
  checkedAt: number;
  message: string;
  details?: Record<string, string | number | boolean>;
}

export interface ConnectorCapabilitySpec {
  id: string;
  name: string;
  description: string;
  version: string;
  category: string;
  operation: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  riskLevel: RiskLevel;
  accessMode: CapabilityAccessMode;
  requiredScopes: string[];
  requiresAuthentication: boolean;
  requiresApproval: boolean;
  reversible: boolean;
  idempotent: boolean;
  supportsCancellation: boolean;
  timeoutMs: number;
  retryPolicy: {
    maxAttempts: number;
    backoffMs: number;
    retryableErrors: string[];
  };
  verificationMethod: string;
  availability: CapabilityAvailability;
  limitations: string[];
  tags: string[];
}

export interface ConnectorExecutionRequest {
  taskId: string;
  stepId: string;
  userId: string;
  clientId: string;
  sessionId?: string | null;
  capabilityId: string;
  operation: string;
  resource: string;
  input: Record<string, unknown>;
  permissionDecision: PermissionEvaluationResult;
  approvalId?: string | null;
  signal: AbortSignal;
  timeoutMs: number;
  idempotencyKey: string;
}

export interface ConnectorVerificationRef {
  outcome: VerificationStatus;
  method: string;
  evidenceRefs: string[];
  explanation: string;
}

export interface ConnectorExecutionResult<T = unknown> {
  raw: T;
  envelope: UntrustedEnvelope<T | string>;
  schemaValid: boolean;
  verificationRef?: ConnectorVerificationRef;
}

export interface ConnectorMetadata {
  connectorId: string;
  name: string;
  version: string;
  provider: string;
  namespace: string;
  trusted: boolean;
  executionEnvironment: CapabilityExecutionEnvironment;
  status: ConnectorStatus;
  authenticationStatus: ConnectorAuthStatus;
  capabilityIds: string[];
  limitations: string[];
  lastHealthCheckAt: number | null;
  lastError: string | null;
}

/**
 * Standardized Universal Connector SDK interface.
 * Unsupported lifecycle methods must declare limitations explicitly instead of simulating support.
 */
export interface UniversalConnector {
  readonly connectorId: string;
  readonly name: string;
  readonly version: string;
  readonly provider: string;
  readonly namespace: string;
  readonly trusted: boolean;
  readonly executionEnvironment: CapabilityExecutionEnvironment;
  readonly capabilities: readonly ConnectorCapabilitySpec[];
  readonly limitations?: readonly string[];

  getAuthenticationStatus(): ConnectorAuthStatus;
  initialize(): Promise<void>;
  healthCheck(): Promise<ConnectorHealthReport>;
  connect(): Promise<ConnectorHealthReport>;
  disconnect(): Promise<void>;
  execute(request: ConnectorExecutionRequest): Promise<ConnectorExecutionResult>;
  verify?(
    request: ConnectorExecutionRequest,
    result: ConnectorExecutionResult
  ): Promise<ConnectorVerificationRef>;
  cancel?(taskId: string, stepId: string): Promise<boolean>;
  dispose(): Promise<void>;
}
