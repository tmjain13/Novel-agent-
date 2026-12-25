import { StorageService } from '../../db/storage';
import { executeMCPTool, MCP_TOOL_DEFINITIONS } from '../mcp/mcpConnector';
import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import { ApprovalService, CanonicalApprovalBinding, defaultApprovalService, HumanApprovalProof } from './approvalService';
import { CapabilityRegistry, defaultCapabilityRegistry, UniversalCapabilityDescriptor } from './capabilityRegistry';
import { ConnectorRegistry, defaultConnectorRegistry } from './connectorRegistry';
import {
  ConnectorAuthStatus,
  ConnectorCapabilitySpec,
  ConnectorExecutionResult,
  ConnectorStatus,
  UniversalConnector,
} from './connectorTypes';
import { PermissionTier, RiskLevel, VerificationStatus } from './contracts';
import { AdapterRegistry, ExecutionAdapter } from './executionAdapters';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import { defaultPermissionEngine, PermissionEngine } from './permissionEngine';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionDecisionOutcome,
} from './permissionTypes';
import { JsonSchema, validateAgainstSchema } from './schemaValidator';
import { formatSafeToolError, wrapUntrustedToolOutput } from './toolSanitizer';

export const BUILT_IN_NOVEL_CONNECTOR_ID = 'novel.local';

function inferCategory(toolName: string): string {
  if (toolName.includes('project')) return 'project';
  if (toolName.includes('chapter') || toolName.includes('word_count') || toolName.includes('manuscript')) return 'manuscript';
  if (toolName.includes('character')) return 'characters';
  if (toolName.includes('story_guide') || toolName.includes('canon') || toolName.includes('plot')) return 'story_guide';
  if (toolName.includes('world')) return 'world';
  if (toolName.includes('timeline')) return 'timeline';
  if (toolName.includes('continuity')) return 'analysis';
  return 'workspace';
}

function buildInputSchema(def: (typeof MCP_TOOL_DEFINITIONS)[number]): JsonSchema {
  return {
    type: 'object',
    additionalProperties: false,
    required: def.inputSchema.required,
    properties: Object.fromEntries(
      Object.entries(def.inputSchema.properties).map(([key, prop]) => [
        key,
        {
          type: prop.type as JsonSchema['type'],
          ...(prop.type === 'object' ? { additionalProperties: true } : {}),
          ...(prop.type === 'string' && def.inputSchema.required?.includes(key)
            ? { minLength: 1 }
            : {}),
        },
      ])
    ),
  };
}

/**
 * Wraps genuinely implemented READ-ONLY local MCP tools under the `novel.local.*` namespace.
 * Mutating write tools are intentionally excluded so they can never execute without explicit
 * human approval and permission grants.
 */
export function createBuiltInLocalNovelConnector(): UniversalConnector {
  let connected = false;
  const readDefs = MCP_TOOL_DEFINITIONS.filter((d) => d.readOnly);
  const opByCapId = new Map<string, string>();

  const capabilities: ConnectorCapabilitySpec[] = readDefs.map((def) => {
    const capId = `${BUILT_IN_NOVEL_CONNECTOR_ID}.${def.name}`;
    opByCapId.set(capId, def.name);
    const category = inferCategory(def.name);
    return {
      id: capId,
      name: def.name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      description: def.description,
      version: '1.0.0',
      category,
      operation: def.name,
      inputSchema: buildInputSchema(def),
      outputSchema: { type: 'object', additionalProperties: true },
      riskLevel: RiskLevel.Low,
      accessMode: CapabilityAccessMode.Read,
      requiredScopes: [`${category}:read`],
      requiresAuthentication: false,
      requiresApproval: false,
      reversible: true,
      idempotent: true,
      supportsCancellation: true,
      timeoutMs: 10_000,
      retryPolicy: {
        maxAttempts: 2,
        backoffMs: 250,
        retryableErrors: ['EXECUTION_TIMEOUT'],
      },
      verificationMethod: 'local_mcp_read_envelope',
      availability: CapabilityAvailability.Available,
      limitations: ['Requires the Novel Agent browser tab to be open.', 'Read-only access only; mutating writes require separate approval.'],
      tags: ['local', 'read-only', category, def.name],
    };
  });

  return {
    connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
    name: 'Novel Agent Local Workspace (Read-Only)',
    version: '1.0.0',
    provider: 'Novel Agent',
    namespace: BUILT_IN_NOVEL_CONNECTOR_ID,
    trusted: true,
    executionEnvironment: CapabilityExecutionEnvironment.BrowserLocal,
    capabilities,
    limitations: [
      'Executes inside the user browser against local IndexedDB v3 (ai_novel_studio_db).',
      'Does not upload manuscripts to any server or cloud service.',
      'Mutating write tools are excluded from unrestricted discovery.',
    ],
    getAuthenticationStatus() {
      return ConnectorAuthStatus.NotRequired;
    },
    async initialize() {
      // No external network init; StorageService initializes on connect/execute.
    },
    async healthCheck() {
      const checkedAt = Date.now();
      try {
        await StorageService.ensureInitialized();
        return {
          connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
          healthy: connected,
          status: connected ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
          authenticationStatus: ConnectorAuthStatus.NotRequired,
          checkedAt,
          message: connected
            ? 'Local IndexedDB workspace is initialized and ready for authorized read-only access.'
            : 'Local workspace connector is currently disconnected.',
        };
      } catch (err) {
        return {
          connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
          healthy: false,
          status: ConnectorStatus.Error,
          authenticationStatus: ConnectorAuthStatus.NotRequired,
          checkedAt,
          message: formatSafeToolError(err),
        };
      }
    },
    async connect() {
      await StorageService.ensureInitialized();
      connected = true;
      return {
        connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
        healthy: true,
        status: ConnectorStatus.Connected,
        authenticationStatus: ConnectorAuthStatus.NotRequired,
        checkedAt: Date.now(),
        message: 'Connected to local Novel Agent workspace (read-only).',
      };
    },
    async disconnect() {
      connected = false;
    },
    async execute(request) {
      if (!connected) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          'Local workspace connector is disconnected.',
          { retryable: false }
        );
      }
      if (request.signal.aborted) {
        throw new ExecutionError(
          ExecutionErrorCode.EXECUTION_CANCELLED,
          `Step "${request.stepId}" was cancelled before execution.`,
          { retryable: false }
        );
      }
      const toolName = opByCapId.get(request.capabilityId);
      if (!toolName) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          `Unknown local capability "${request.capabilityId}".`,
          { retryable: false }
        );
      }
      await StorageService.ensureInitialized();
      if (request.signal.aborted) {
        throw new ExecutionError(
          ExecutionErrorCode.EXECUTION_CANCELLED,
          `Step "${request.stepId}" was cancelled before tool invocation.`,
          { retryable: false }
        );
      }
      const res = await executeMCPTool({ toolName, arguments: request.input });
      if (!res.success) {
        throw new ExecutionError(
          ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
          res.error || `Local capability "${toolName}" failed.`,
          { retryable: false }
        );
      }
      const wrapped = wrapUntrustedToolOutput(`connector:${request.capabilityId}`, res.data ?? null);
      return {
        raw: res.data ?? null,
        envelope: wrapped.envelope,
        schemaValid: wrapped.schemaValid,
      };
    },
    async verify(request, result) {
      if (result.raw === undefined) {
        return {
          outcome: VerificationStatus.Failed,
          method: 'local_mcp_read_envelope',
          evidenceRefs: [],
          explanation: `Capability "${request.capabilityId}" returned undefined output.`,
        };
      }
      return {
        outcome: result.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
        method: 'local_mcp_read_envelope',
        evidenceRefs: [`connector:${BUILT_IN_NOVEL_CONNECTOR_ID}`, `capability:${request.capabilityId}`],
        explanation: result.schemaValid
          ? `Verified read-only output from "${request.capabilityId}" in untrusted envelope.`
          : `Output from "${request.capabilityId}" triggered a schema warning.`,
      };
    },
    async dispose() {
      connected = false;
    },
  };
}

export interface ConnectorExecuteWithGuardsInput {
  taskId: string;
  stepId: string;
  userId: string;
  clientId: string;
  sessionId?: string | null;
  capabilityId: string;
  resource: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs: number;
  idempotencyKey: string;
  approvalId?: string | null;
  approvalProof?: HumanApprovalProof;
  resourceVersion?: string | null;
}

/**
 * Safe execution runtime wrapping any registered UniversalConnector.
 * Enforces: input schema, capability availability, connector connected status,
 * live permission evaluation, hash-bound single-use approval consumption, timeout,
 * untrusted output wrapping, and sanitized audit logging.
 */
export class ConnectorExecutionRuntime {
  private readonly capabilities: CapabilityRegistry;
  private readonly connectors: ConnectorRegistry;
  private readonly permissions: PermissionEngine;
  private readonly approvals: ApprovalService;
  private readonly audit: AgentAuditLog;

  constructor(options?: {
    capabilities?: CapabilityRegistry;
    connectors?: ConnectorRegistry;
    permissions?: PermissionEngine;
    approvals?: ApprovalService;
    audit?: AgentAuditLog;
  }) {
    this.capabilities = options?.capabilities ?? defaultCapabilityRegistry;
    this.connectors = options?.connectors ?? defaultConnectorRegistry;
    this.permissions = options?.permissions ?? defaultPermissionEngine;
    this.approvals = options?.approvals ?? defaultApprovalService;
    this.audit = options?.audit ?? defaultAgentAuditLog;
  }

  async execute(req: ConnectorExecuteWithGuardsInput): Promise<ConnectorExecutionResult> {
    const cap = this.capabilities.getCapability(req.capabilityId);
    if (!cap || !cap.enabled || !this.capabilities.isOperational(req.capabilityId)) {
      await this.recordBlocked(req, cap, 'CAPABILITY_UNAVAILABLE', `Capability "${req.capabilityId}" is unavailable or disabled.`);
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Capability "${req.capabilityId}" is unavailable or disabled.`,
        { retryable: false }
      );
    }

    const connector = this.connectors.getConnector(cap.connectorId);
    if (!connector || !this.connectors.isConnected(cap.connectorId)) {
      await this.recordBlocked(req, cap, 'CAPABILITY_UNAVAILABLE', `Connector "${cap.connectorId}" is disconnected.`);
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Connector "${cap.connectorId}" is disconnected.`,
        { retryable: false }
      );
    }

    // Strict input schema validation
    const inputCheck = validateAgainstSchema(req.input, cap.inputSchema, { strict: true });
    if (!inputCheck.valid) {
      const msg = `${inputCheck.errors[0].path}: ${inputCheck.errors[0].message}`;
      await this.recordBlocked(req, cap, 'INVALID_TASK', msg);
      throw new ExecutionError(ExecutionErrorCode.INVALID_TASK, `Invalid input: ${msg}`, {
        retryable: false,
      });
    }

    // Live permission check at execution time
    const permDecision = await this.permissions.evaluatePermission({
      userId: req.userId,
      clientId: req.clientId,
      sessionId: req.sessionId ?? null,
      connectorId: cap.connectorId,
      capabilityId: cap.id,
      action: cap.operation,
      accessMode: cap.accessMode,
      resource: req.resource,
      requestedRiskLevel: cap.riskLevel,
      reversible: cap.reversible,
      externalResource: cap.executionEnvironment === CapabilityExecutionEnvironment.ExternalService,
      approvalReference: req.approvalId ?? null,
    });

    if (permDecision.decision === PermissionDecisionOutcome.Deny) {
      await this.recordBlocked(req, cap, 'PERMISSION_DENIED', permDecision.reason);
      throw new ExecutionError(
        permDecision.reason.toLowerCase().includes('expired')
          ? ExecutionErrorCode.PERMISSION_EXPIRED
          : ExecutionErrorCode.PERMISSION_REQUIRED,
        permDecision.reason,
        { retryable: false }
      );
    }

    // Human approval enforcement & single-use hash validation
    if (permDecision.decision === PermissionDecisionOutcome.ApprovalRequired || cap.requiresApproval) {
      if (!req.approvalId) {
        await this.recordBlocked(req, cap, 'APPROVAL_REQUIRED', 'Human approval ID is missing.');
        throw new ExecutionError(
          ExecutionErrorCode.APPROVAL_REQUIRED,
          `Explicit human approval required for "${cap.id}".`,
          { retryable: false }
        );
      }
      const binding: CanonicalApprovalBinding = {
        userId: req.userId,
        clientId: req.clientId,
        sessionId: req.sessionId ?? null,
        taskId: req.taskId,
        stepId: req.stepId,
        connectorId: cap.connectorId,
        capabilityId: cap.id,
        action: cap.operation,
        resource: req.resource,
        input: req.input,
        resourceVersion: req.resourceVersion ?? null,
      };
      await this.approvals.consumeApproval(req.approvalId, binding, req.approvalProof);
    }

    // Enforce bounded execution timeout via linked AbortController
    const effectiveTimeoutMs = Math.max(100, Math.min(req.timeoutMs || cap.timeoutMs, cap.timeoutMs));
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    req.signal.addEventListener('abort', onParentAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (req.signal.aborted) localAbort.abort();

    try {
      const execPromise = connector.execute({
        taskId: req.taskId,
        stepId: req.stepId,
        userId: req.userId,
        clientId: req.clientId,
        sessionId: req.sessionId ?? null,
        capabilityId: cap.id,
        operation: cap.operation,
        resource: req.resource,
        input: req.input,
        permissionDecision: permDecision,
        approvalId: req.approvalId ?? null,
        signal: localAbort.signal,
        timeoutMs: effectiveTimeoutMs,
        idempotencyKey: req.idempotencyKey,
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          localAbort.abort();
          reject(
            new ExecutionError(
              ExecutionErrorCode.EXECUTION_TIMEOUT,
              `Connector execution timed out after ${effectiveTimeoutMs}ms for "${cap.id}".`,
              { retryable: cap.idempotent }
            )
          );
        }, effectiveTimeoutMs);
      });

      const result = await Promise.race([execPromise, timeoutPromise]);

      // Normalize untrusted envelope
      const wrapped = wrapUntrustedToolOutput(
        `connector:${cap.connectorId}:${cap.id}`,
        result.raw ?? null
      );
      const outputCheck = validateAgainstSchema(result.raw, cap.outputSchema, { strict: false });
      const normalized: ConnectorExecutionResult = {
        raw: result.raw,
        envelope: result.envelope?.trust === 'untrusted' ? result.envelope : wrapped.envelope,
        schemaValid: result.schemaValid && outputCheck.valid,
      };

      if (connector.verify) {
        normalized.verificationRef = await connector.verify(
          {
            taskId: req.taskId,
            stepId: req.stepId,
            userId: req.userId,
            clientId: req.clientId,
            sessionId: req.sessionId ?? null,
            capabilityId: cap.id,
            operation: cap.operation,
            resource: req.resource,
            input: req.input,
            permissionDecision: permDecision,
            approvalId: req.approvalId ?? null,
            signal: localAbort.signal,
            timeoutMs: effectiveTimeoutMs,
            idempotencyKey: req.idempotencyKey,
          },
          normalized
        );
      }

      if (permDecision.matchedGrant) {
        await this.permissions.recordGrantUse(permDecision.matchedGrant.grantId);
      }

      await this.audit.record({
        auditType: AgentAuditEventType.CapabilityExecuted,
        userId: req.userId,
        clientId: req.clientId,
        taskId: req.taskId,
        stepId: req.stepId,
        connectorId: cap.connectorId,
        capabilityId: cap.id,
        decision: 'executed',
        metadata: {
          resource: req.resource,
          schemaValid: normalized.schemaValid,
          grantId: permDecision.matchedGrant?.grantId ?? null,
        },
      });

      return normalized;
    } finally {
      if (timer !== null) clearTimeout(timer);
      req.signal.removeEventListener('abort', onParentAbort);
    }
  }

  private async recordBlocked(
    req: ConnectorExecuteWithGuardsInput,
    cap: UniversalCapabilityDescriptor | undefined,
    code: string,
    reason: string
  ): Promise<void> {
    await this.audit.record({
      auditType: AgentAuditEventType.ExecutionBlocked,
      userId: req.userId,
      clientId: req.clientId,
      taskId: req.taskId,
      stepId: req.stepId,
      connectorId: cap?.connectorId ?? null,
      capabilityId: req.capabilityId,
      decision: code,
      metadata: { reason: formatSafeToolError(reason, 220), resource: req.resource },
    });
  }
}

/**
 * Registers Phase 3 UniversalConnector capabilities into a Phase 2 AdapterRegistry
 * so TaskEngine executes them through the exact same guarded ConnectorExecutionRuntime.
 */
export function registerConnectorAdapters(options: {
  adapterRegistry: AdapterRegistry;
  capabilityRegistry: CapabilityRegistry;
  connectorRegistry: ConnectorRegistry;
  runtime: ConnectorExecutionRuntime;
  userIdResolver: () => string;
}): void {
  for (const cap of options.capabilityRegistry.listCapabilities()) {
    const adapter: ExecutionAdapter = {
      capabilityId: cap.id,
      version: cap.version,
      readOnly: cap.accessMode === CapabilityAccessMode.Read,
      riskLevel: cap.riskLevel,
      supportsCancellation: cap.supportsCancellation,
      supportsIdempotency: cap.idempotent,
      parallelSafe: cap.accessMode === CapabilityAccessMode.Read && cap.idempotent,
      async isAvailable() {
        return (
          options.capabilityRegistry.isOperational(cap.id) &&
          options.connectorRegistry.isConnected(cap.connectorId)
        );
      },
      validateInput(input) {
        const res = validateAgainstSchema(input, cap.inputSchema, { strict: true });
        return res.valid
          ? { valid: true }
          : { valid: false, error: `${res.errors[0].path}: ${res.errors[0].message}` };
      },
      requiredPermission(input) {
        const projectId =
          typeof input.projectId === 'string' && input.projectId.trim()
            ? input.projectId.trim()
            : 'workspace';
        return {
          tier: cap.requiredPermission,
          resourcePattern: `project:${projectId}`,
        };
      },
      async execute(ctx) {
        const projectId =
          typeof ctx.input.projectId === 'string' && ctx.input.projectId.trim()
            ? ctx.input.projectId.trim()
            : 'workspace';
        const res = await options.runtime.execute({
          taskId: ctx.taskId,
          stepId: ctx.stepId,
          userId: options.userIdResolver(),
          clientId: ctx.externalClientId,
          capabilityId: cap.id,
          resource: `project:${projectId}`,
          input: ctx.input,
          signal: ctx.signal,
          timeoutMs: ctx.timeoutMs,
          idempotencyKey: ctx.idempotencyKey,
        });
        return {
          raw: res.raw,
          envelope: res.envelope,
          schemaValid: res.schemaValid,
        };
      },
      async verify(_ctx, output) {
        return {
          outcome: output.schemaValid
            ? VerificationStatus.Completed
            : VerificationStatus.PartiallyCompleted,
          method: cap.verificationMethod,
          evidenceRefs: [`connector:${cap.connectorId}`, `capability:${cap.id}`],
          explanation: output.schemaValid
            ? `Verified execution of "${cap.id}".`
            : `Execution of "${cap.id}" completed with schema warning.`,
        };
      },
    };
    options.adapterRegistry.register(adapter);
  }
}

let builtInInitPromise: Promise<void> | null = null;

/**
 * Idempotently registers and connects the built-in read-only local Novel Agent connector
 * into the default Phase 3 registries.
 */
export async function ensureBuiltInLocalConnectorReady(): Promise<void> {
  if (defaultConnectorRegistry.getConnector(BUILT_IN_NOVEL_CONNECTOR_ID)) {
    return;
  }
  if (builtInInitPromise) {
    return builtInInitPromise;
  }
  builtInInitPromise = (async () => {
    try {
      const connector = createBuiltInLocalNovelConnector();
      await defaultConnectorRegistry.registerConnector(connector, {
        trustedInternal: true,
        userId: 'local_user',
      });
      await defaultConnectorRegistry.connectConnector(BUILT_IN_NOVEL_CONNECTOR_ID);
    } finally {
      builtInInitPromise = null;
    }
  })();
  return builtInInitPromise;
}
