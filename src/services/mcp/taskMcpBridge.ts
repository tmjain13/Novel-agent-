import { defaultApprovalService } from '../agent/approvalService';
import { discoverCapabilities, CapabilityDiscoveryQuery } from '../agent/capabilityDiscovery';
import { defaultCapabilityRegistry } from '../agent/capabilityRegistry';
import { defaultConnectorRegistry } from '../agent/connectorRegistry';
import {
  ConnectorExecutionRuntime,
  ensureBuiltInLocalConnectorReady,
} from '../agent/connectorSdk';
import { RiskLevel } from '../agent/contracts';
import { serializeExecutionError } from '../agent/executionErrors';
import { defaultPermissionEngine } from '../agent/permissionEngine';
import {
  CapabilityAccessMode,
  CapabilityExecutionEnvironment,
  PermissionLevel,
} from '../agent/permissionTypes';
import { validateAgainstSchema } from '../agent/schemaValidator';
import { createTaskEngine, TaskEngine } from '../agent/taskEngine';
import { defaultBrowserCompanionClient } from '../connectors/browser/browserCompanionClient';
import {
  ensurePhase4ConnectorsRegistered,
  recordConnectorConnectionRequest,
} from '../connectors/phase4Registry';
import { LocalBridgeService } from './localBridge';

export type TaskMCPOperation =
  | 'task.submit'
  | 'task.status'
  | 'task.pause'
  | 'task.resume'
  | 'task.cancel'
  | 'task.result'
  | 'task.history'
  | 'capabilities.discover'
  | 'capabilities.list'
  | 'capabilities.describe'
  | 'connectors.list'
  | 'connectors.status'
  | 'connectors.connect_request'
  | 'connectors.disconnect'
  | 'connector.execute'
  | 'connector.verify'
  | 'permissions.list'
  | 'permissions.request'
  | 'approvals.pending'
  | 'approvals.status'
  | 'browser.companion.status'
  | 'browser.companion.start_request'
  | 'browser.companion.pair_request'
  | 'browser.sessions.list'
  | 'browser.session.create'
  | 'browser.session.close'
  | 'browser.navigate'
  | 'browser.inspect'
  | 'browser.screenshot'
  | 'browser.element.inspect'
  | 'browser.element.click'
  | 'browser.element.fill'
  | 'browser.element.select'
  | 'browser.download.prepare';

export const TASK_MCP_OPERATIONS: readonly TaskMCPOperation[] = [
  'task.submit',
  'task.status',
  'task.pause',
  'task.resume',
  'task.cancel',
  'task.result',
  'task.history',
  'capabilities.discover',
  'capabilities.list',
  'capabilities.describe',
  'connectors.list',
  'connectors.status',
  'connectors.connect_request',
  'connectors.disconnect',
  'connector.execute',
  'connector.verify',
  'permissions.list',
  'permissions.request',
  'approvals.pending',
  'approvals.status',
  'browser.companion.status',
  'browser.companion.start_request',
  'browser.companion.pair_request',
  'browser.sessions.list',
  'browser.session.create',
  'browser.session.close',
  'browser.navigate',
  'browser.inspect',
  'browser.screenshot',
  'browser.element.inspect',
  'browser.element.click',
  'browser.element.fill',
  'browser.element.select',
  'browser.download.prepare',
] as const;

/** Explicitly forbidden operations — external AI / MCP callers can never self-approve, grant permissions, or run arbitrary code. */
export const FORBIDDEN_MCP_OPERATIONS = new Set([
  'approvals.accept',
  'approvals.reject',
  'approvals.revoke',
  'permissions.grant',
  'permissions.revoke',
  'task.prepare',
  'page.evaluate',
  'browser.evaluate',
  'shell.exec',
  'cookies.export',
  'storage.dump',
]);

const READ_ONLY_TASK_OPERATIONS = new Set<TaskMCPOperation>([
  'task.status',
  'task.result',
  'task.history',
  'capabilities.discover',
  'capabilities.list',
  'capabilities.describe',
  'connectors.list',
  'connectors.status',
  'connector.verify',
  'permissions.list',
  'approvals.pending',
  'approvals.status',
  'browser.companion.status',
  'browser.sessions.list',
  'browser.inspect',
  'browser.screenshot',
  'browser.element.inspect',
]);

export interface TaskMCPResponse<T = unknown> {
  success: boolean;
  executionScope: 'browser_local';
  requiresBrowserOpen: true;
  data?: T;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
  };
}

const TASK_ID_ARG_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['taskId'],
  properties: {
    taskId: { type: 'string' as const, minLength: 1, maxLength: 128 },
  },
};

const TASK_REASON_ARG_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['taskId'],
  properties: {
    taskId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    reason: { type: 'string' as const, maxLength: 360 },
  },
};

const TASK_SUBMIT_ARG_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['task', 'steps'],
  properties: {
    task: { type: 'object' as const, additionalProperties: true },
    steps: { type: 'array' as const, minItems: 1, maxItems: 50 },
  },
};

const DISCOVER_ARG_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    category: { type: 'string' as const, maxLength: 64 },
    operation: { type: 'string' as const, maxLength: 80 },
    resourceType: { type: 'string' as const, maxLength: 64 },
    accessMode: { type: 'string' as const, enum: Object.values(CapabilityAccessMode) },
    riskTolerance: { type: 'string' as const, enum: Object.values(RiskLevel) },
    executionEnvironment: {
      type: 'string' as const,
      enum: Object.values(CapabilityExecutionEnvironment),
    },
    searchTerms: {
      type: 'array' as const,
      maxItems: 10,
      items: { type: 'string' as const, minLength: 1, maxLength: 64 },
    },
    includeUnavailable: { type: 'boolean' as const },
    limit: { type: 'integer' as const, minimum: 1, maximum: 25 },
    offset: { type: 'integer' as const, minimum: 0 },
  },
};

const CAPABILITY_ID_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['capabilityId'],
  properties: {
    capabilityId: { type: 'string' as const, minLength: 1, maxLength: 160 },
  },
};

const CONNECTOR_ID_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['connectorId'],
  properties: {
    connectorId: { type: 'string' as const, minLength: 1, maxLength: 120 },
  },
};

const APPROVAL_ID_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['approvalId'],
  properties: {
    approvalId: { type: 'string' as const, minLength: 1, maxLength: 128 },
  },
};

const PERMISSION_REQUEST_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['connectorId', 'capabilityId', 'action', 'resourceScope', 'requestedPermission', 'reason'],
  properties: {
    connectorId: { type: 'string' as const, minLength: 1, maxLength: 120 },
    capabilityId: { type: 'string' as const, minLength: 1, maxLength: 160 },
    action: { type: 'string' as const, minLength: 1, maxLength: 120 },
    resourceScope: { type: 'string' as const, minLength: 1, maxLength: 200 },
    requestedPermission: { type: 'string' as const, enum: Object.values(PermissionLevel) },
    riskLevel: { type: 'string' as const, enum: Object.values(RiskLevel) },
    reason: { type: 'string' as const, minLength: 1, maxLength: 360 },
  },
};

const CONNECT_REQUEST_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['connectorId', 'reason'],
  properties: {
    connectorId: { type: 'string' as const, minLength: 1, maxLength: 120 },
    reason: { type: 'string' as const, minLength: 1, maxLength: 320 },
  },
};

const CONNECTOR_EXECUTE_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['capabilityId', 'resource', 'input'],
  properties: {
    taskId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    stepId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    capabilityId: { type: 'string' as const, minLength: 1, maxLength: 160 },
    resource: { type: 'string' as const, minLength: 1, maxLength: 240 },
    input: { type: 'object' as const, additionalProperties: true },
    idempotencyKey: { type: 'string' as const, minLength: 1, maxLength: 160 },
    approvalId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    resourceVersion: { type: 'string' as const, maxLength: 128 },
    timeoutMs: { type: 'integer' as const, minimum: 500, maximum: 30_000 },
  },
};

const BROWSER_REASON_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['reason'],
  properties: {
    reason: { type: 'string' as const, minLength: 1, maxLength: 320 },
  },
};

const BROWSER_CAP_CALL_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['resource', 'input'],
  properties: {
    resource: { type: 'string' as const, minLength: 1, maxLength: 240 },
    input: { type: 'object' as const, additionalProperties: true },
    taskId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    stepId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    approvalId: { type: 'string' as const, minLength: 1, maxLength: 128 },
    idempotencyKey: { type: 'string' as const, minLength: 1, maxLength: 160 },
  },
};

const MAX_MCP_IDEMPOTENCY_ENTRIES = 200;
const mcpExecutionIdempotencyCache = new Map<
  string,
  {
    envelope: unknown;
    schemaValid: boolean;
    verificationRef: unknown;
  }
>();

function storeMcpIdempotencyResult(
  key: string,
  value: { envelope: unknown; schemaValid: boolean; verificationRef: unknown }
): void {
  if (mcpExecutionIdempotencyCache.size >= MAX_MCP_IDEMPOTENCY_ENTRIES) {
    const oldestKey = mcpExecutionIdempotencyCache.keys().next().value;
    if (oldestKey !== undefined) mcpExecutionIdempotencyCache.delete(oldestKey);
  }
  mcpExecutionIdempotencyCache.set(key, value);
}

let sharedEngine: TaskEngine | null = null;

function getDefaultEngine(): TaskEngine {
  if (!sharedEngine) {
    sharedEngine = createTaskEngine();
  }
  return sharedEngine;
}

/**
 * Local, browser-bound MCP task & capability bridge (Phases 2 & 3).
 * - Enforces LocalBridgeService token authentication and clientId isolation.
 * - Exposes progressive capability discovery and read-only status/request operations.
 * - Explicitly forbids external self-approval and permission granting.
 * - Note: Remote Cloudflare Worker access to browser IndexedDB is NOT implemented;
 *   ENABLE_REMOTE_WRITES remains false.
 */
export const TaskMCPBridge = {
  listOperations(sessionToken: string): TaskMCPResponse<readonly TaskMCPOperation[]> {
    const config = LocalBridgeService.getConfig();
    if (!config.enabled) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: 'Universal Connector is disabled in Novel Agent Settings.',
        },
      };
    }
    const session = LocalBridgeService.validateToken(sessionToken);
    if (!session) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: 'Unauthorized or expired MCP session token.',
        },
      };
    }
    const ops =
      session.scope === 'read-only'
        ? TASK_MCP_OPERATIONS.filter((op) => READ_ONLY_TASK_OPERATIONS.has(op))
        : TASK_MCP_OPERATIONS;
    return {
      success: true,
      executionScope: 'browser_local',
      requiresBrowserOpen: true,
      data: ops,
    };
  },

  async invoke(
    sessionToken: string,
    operation: string,
    args: unknown,
    engineOverride?: TaskEngine,
    deps?: {
      userId?: string;
      capabilityRegistry?: typeof defaultCapabilityRegistry;
      connectorRegistry?: typeof defaultConnectorRegistry;
      permissionEngine?: typeof defaultPermissionEngine;
      approvalService?: typeof defaultApprovalService;
      executionRuntime?: ConnectorExecutionRuntime;
      companionClient?: typeof defaultBrowserCompanionClient;
    }
  ): Promise<TaskMCPResponse> {
    const config = LocalBridgeService.getConfig();
    if (!config.enabled) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: 'Universal Connector is disabled in Novel Agent Settings.',
        },
      };
    }

    const session = LocalBridgeService.validateToken(sessionToken);
    if (!session) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: 'Unauthorized or expired MCP session token.',
        },
      };
    }

    if (FORBIDDEN_MCP_OPERATIONS.has(operation)) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: `Operation "${operation}" requires authenticated human interaction and cannot be invoked by an external AI/MCP caller.`,
        },
      };
    }

    if (!TASK_MCP_OPERATIONS.includes(operation as TaskMCPOperation)) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'CAPABILITY_UNAVAILABLE',
          message: `Unsupported operation "${String(operation)}".`,
        },
      };
    }

    const op = operation as TaskMCPOperation;
    if (session.scope === 'read-only' && !READ_ONLY_TASK_OPERATIONS.has(op)) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: {
          code: 'PERMISSION_REQUIRED',
          message: `Operation "${op}" requires read-write session scope.`,
        },
      };
    }

    const engine = engineOverride ?? getDefaultEngine();
    const capRegistry = deps?.capabilityRegistry ?? defaultCapabilityRegistry;
    const connRegistry = deps?.connectorRegistry ?? defaultConnectorRegistry;
    const permEngine = deps?.permissionEngine ?? defaultPermissionEngine;
    const apprService = deps?.approvalService ?? defaultApprovalService;
    const userId = deps?.userId ?? 'local_user';

    try {
      switch (op) {
        case 'capabilities.discover': {
          if (!deps?.capabilityRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const payload = args ?? {};
          const check = validateAgainstSchema(payload, DISCOVER_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const data = discoverCapabilities(capRegistry, payload as CapabilityDiscoveryQuery);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'capabilities.list': {
          if (!deps?.capabilityRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const data = discoverCapabilities(capRegistry, { limit: 25 });
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'capabilities.describe': {
          if (!deps?.capabilityRegistry) await ensureBuiltInLocalConnectorReady();
          const check = validateAgainstSchema(args, CAPABILITY_ID_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { capabilityId } = args as { capabilityId: string };
          const cap = capRegistry.getCapability(capabilityId);
          if (!cap) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'CAPABILITY_UNAVAILABLE', message: `Capability "${capabilityId}" not found.` },
            };
          }
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data: cap };
        }
        case 'connectors.list': {
          if (!deps?.connectorRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const data = connRegistry.listConnectors();
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'connectors.status': {
          if (!deps?.connectorRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const check = validateAgainstSchema(args, CONNECTOR_ID_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { connectorId } = args as { connectorId: string };
          const meta = connRegistry.getConnectorMetadata(connectorId);
          if (!meta) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'CAPABILITY_UNAVAILABLE', message: `Connector "${connectorId}" not found.` },
            };
          }
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data: meta };
        }
        case 'connectors.connect_request': {
          // Strict zero-credential boundary: additionalProperties: false rejects token/apiKey/password fields.
          const check = validateAgainstSchema(args, CONNECT_REQUEST_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: {
                code: 'INVALID_TASK',
                message: `Credentials cannot be supplied via MCP. ${check.errors[0].path}: ${check.errors[0].message}`,
              },
            };
          }
          const p = args as { connectorId: string; reason: string };
          const data = recordConnectorConnectionRequest({
            connectorId: p.connectorId,
            clientId: session.clientId,
            userId,
            reason: p.reason,
          });
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'connectors.disconnect': {
          const check = validateAgainstSchema(args, CONNECTOR_ID_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { connectorId } = args as { connectorId: string };
          const meta = connRegistry.getConnectorMetadata(connectorId);
          if (connectorId === 'novel.local' || meta?.trusted) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: {
                code: 'PERMISSION_REQUIRED',
                message: `Trusted built-in connector "${connectorId}" cannot be disconnected by an external MCP caller.`,
              },
            };
          }
          await connRegistry.disconnectConnector(connectorId, userId);
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: { connectorId, disconnected: true },
          };
        }
        case 'connector.execute': {
          if (!deps?.connectorRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const check = validateAgainstSchema(args, CONNECTOR_EXECUTE_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const p = args as {
            taskId?: string;
            stepId?: string;
            capabilityId: string;
            resource: string;
            input: Record<string, unknown>;
            idempotencyKey?: string;
            approvalId?: string;
            resourceVersion?: string;
            timeoutMs?: number;
          };
          const explicitIdemKey = p.idempotencyKey
            ? `${userId}:${session.clientId}:${p.capabilityId}:${p.idempotencyKey}`
            : null;
          if (explicitIdemKey) {
            const cached = mcpExecutionIdempotencyCache.get(explicitIdemKey);
            if (cached) {
              return {
                success: true,
                executionScope: 'browser_local',
                requiresBrowserOpen: true,
                data: {
                  envelope: cached.envelope,
                  schemaValid: cached.schemaValid,
                  verificationRef: cached.verificationRef,
                  deduplicated: true,
                },
              };
            }
          }
          const runtime =
            deps?.executionRuntime ??
            new ConnectorExecutionRuntime({
              capabilities: capRegistry,
              connectors: connRegistry,
              permissions: permEngine,
              approvals: apprService,
            });
          const controller = new AbortController();
          const result = await runtime.execute({
            taskId: p.taskId ?? `mcp_task_${Date.now().toString(36)}`,
            stepId: p.stepId ?? `mcp_step_${Date.now().toString(36)}`,
            userId,
            clientId: session.clientId,
            sessionId: session.sessionId,
            capabilityId: p.capabilityId,
            resource: p.resource,
            input: p.input,
            signal: controller.signal,
            timeoutMs: p.timeoutMs ?? 15_000,
            idempotencyKey: p.idempotencyKey ?? `idem_${Date.now().toString(36)}`,
            approvalId: p.approvalId ?? null,
            resourceVersion: p.resourceVersion ?? null,
          });
          const responsePayload = {
            envelope: result.envelope,
            schemaValid: result.schemaValid,
            verificationRef: result.verificationRef ?? null,
          };
          if (explicitIdemKey) {
            storeMcpIdempotencyResult(explicitIdemKey, responsePayload);
          }
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: responsePayload,
          };
        }
        case 'connector.verify': {
          if (!deps?.connectorRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const check = validateAgainstSchema(args, CAPABILITY_ID_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { capabilityId } = args as { capabilityId: string };
          const cap = capRegistry.getCapability(capabilityId);
          if (!cap) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'CAPABILITY_UNAVAILABLE', message: `Capability "${capabilityId}" not found.` },
            };
          }
          const connMeta = connRegistry.getConnectorMetadata(cap.connectorId);
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: {
              capabilityId: cap.id,
              connectorId: cap.connectorId,
              operational: capRegistry.isOperational(cap.id),
              connectorStatus: connMeta?.status ?? 'missing',
              authenticationStatus: connMeta?.authenticationStatus ?? 'unknown',
              verificationMethod: cap.verificationMethod,
              requiresApproval: cap.requiresApproval,
              riskLevel: cap.riskLevel,
            },
          };
        }
        case 'permissions.list': {
          // Strict client isolation: caller sees ONLY its own grants.
          const data = await permEngine.listGrants({ userId, clientId: session.clientId });
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'permissions.request': {
          const check = validateAgainstSchema(args, PERMISSION_REQUEST_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const p = args as {
            connectorId: string;
            capabilityId: string;
            action: string;
            resourceScope: string;
            requestedPermission: PermissionLevel;
            riskLevel?: RiskLevel;
            reason: string;
          };
          const data = await permEngine.requestPermission({
            userId,
            clientId: session.clientId,
            sessionId: session.sessionId,
            connectorId: p.connectorId,
            capabilityId: p.capabilityId,
            action: p.action,
            resourceScope: p.resourceScope,
            requestedPermission: p.requestedPermission,
            riskLevel: p.riskLevel ?? RiskLevel.Medium,
            reason: p.reason,
          });
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'approvals.pending': {
          const data = await apprService.getPendingApprovals({ userId, clientId: session.clientId });
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'approvals.status': {
          const check = validateAgainstSchema(args, APPROVAL_ID_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { approvalId } = args as { approvalId: string };
          const rec = await apprService.getApproval(approvalId);
          if (!rec || rec.clientId !== session.clientId || rec.userId !== userId) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'PERMISSION_REQUIRED', message: 'Approval not found or belongs to another client.' },
            };
          }
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data: rec };
        }
        case 'task.submit': {
          const check = validateAgainstSchema(args, TASK_SUBMIT_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: {
                code: 'INVALID_TASK',
                message: `${check.errors[0].path}: ${check.errors[0].message}`,
              },
            };
          }
          const payload = args as { task: unknown; steps: unknown };
          const result = await engine.submitTask(payload.task, payload.steps, {
            callerClientId: session.clientId,
            sessionId: session.sessionId,
          });
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: result,
          };
        }
        case 'task.status': {
          const check = validateAgainstSchema(args, TASK_ID_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId } = args as { taskId: string };
          const data = await engine.getTaskStatus(taskId, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'task.result': {
          const check = validateAgainstSchema(args, TASK_ID_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId } = args as { taskId: string };
          const data = await engine.getTaskResult(taskId, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'task.history': {
          const check = validateAgainstSchema(args, TASK_ID_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId } = args as { taskId: string };
          const data = await engine.getTaskHistory(taskId, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'task.pause': {
          const check = validateAgainstSchema(args, TASK_REASON_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId, reason } = args as { taskId: string; reason?: string };
          const data = await engine.pauseTask(taskId, reason, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'task.resume': {
          const check = validateAgainstSchema(args, TASK_ID_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId } = args as { taskId: string };
          const data = await engine.resumeTask(taskId, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'task.cancel': {
          const check = validateAgainstSchema(args, TASK_REASON_ARG_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const { taskId, reason } = args as { taskId: string; reason?: string };
          const data = await engine.cancelTask(taskId, reason, session.clientId);
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data };
        }
        case 'browser.companion.status': {
          const compClient = deps?.companionClient ?? defaultBrowserCompanionClient;
          const status = await compClient.checkHealth();
          return { success: true, executionScope: 'browser_local', requiresBrowserOpen: true, data: status };
        }
        case 'browser.companion.start_request':
        case 'browser.companion.pair_request': {
          const check = validateAgainstSchema(args, BROWSER_REASON_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: {
                code: 'INVALID_TASK',
                message: `Cannot auto-start or pass credentials over MCP. ${check.errors[0].path}: ${check.errors[0].message}`,
              },
            };
          }
          const compClient = deps?.companionClient ?? defaultBrowserCompanionClient;
          const kind = op === 'browser.companion.start_request' ? 'start' : 'pair';
          const rec = compClient.recordPendingRequest({
            kind,
            clientId: session.clientId,
            userId,
            reason: (args as { reason: string }).reason,
          });
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: { ...rec, autoStarted: false, requiresExplicitUserAction: true },
          };
        }
        case 'browser.sessions.list':
        case 'browser.session.create':
        case 'browser.session.close':
        case 'browser.navigate':
        case 'browser.inspect':
        case 'browser.screenshot':
        case 'browser.element.inspect':
        case 'browser.element.click':
        case 'browser.element.fill':
        case 'browser.element.select':
        case 'browser.download.prepare': {
          if (!deps?.connectorRegistry) {
            await ensureBuiltInLocalConnectorReady();
            await ensurePhase4ConnectorsRegistered();
          }
          const compClient = deps?.companionClient ?? defaultBrowserCompanionClient;
          const health = await compClient.checkHealth();
          if (!health.running || !health.paired) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: {
                code: 'CAPABILITY_UNAVAILABLE',
                message: 'Local Execution Companion is offline or unpaired. User must start and pair it manually.',
              },
            };
          }
          const check = validateAgainstSchema(args, BROWSER_CAP_CALL_SCHEMA, { strict: true });
          if (!check.valid) {
            return {
              success: false,
              executionScope: 'browser_local',
              requiresBrowserOpen: true,
              error: { code: 'INVALID_TASK', message: `${check.errors[0].path}: ${check.errors[0].message}` },
            };
          }
          const capabilityMap: Record<string, string> = {
            'browser.sessions.list': 'browser.companion.session.list',
            'browser.session.create': 'browser.companion.session.create',
            'browser.session.close': 'browser.companion.session.close',
            'browser.navigate': 'browser.companion.navigate',
            'browser.inspect': 'browser.companion.page.snapshot',
            'browser.screenshot': 'browser.companion.page.screenshot',
            'browser.element.inspect': 'browser.companion.element.inspect',
            'browser.element.click': 'browser.companion.element.click',
            'browser.element.fill': 'browser.companion.element.fill',
            'browser.element.select': 'browser.companion.element.select',
            'browser.download.prepare': 'browser.companion.download.prepare',
          };
          const p = args as {
            resource: string;
            input: Record<string, unknown>;
            taskId?: string;
            stepId?: string;
            approvalId?: string;
            idempotencyKey?: string;
          };
          const runtime =
            deps?.executionRuntime ??
            new ConnectorExecutionRuntime({
              capabilities: capRegistry,
              connectors: connRegistry,
              permissions: permEngine,
              approvals: apprService,
            });
          const res = await runtime.execute({
            taskId: p.taskId ?? `mcp_btask_${Date.now().toString(36)}`,
            stepId: p.stepId ?? `mcp_bstep_${Date.now().toString(36)}`,
            userId,
            clientId: session.clientId,
            sessionId: session.sessionId,
            capabilityId: capabilityMap[op],
            resource: p.resource,
            input: p.input,
            signal: new AbortController().signal,
            timeoutMs: 30_000,
            idempotencyKey: p.idempotencyKey ?? `bidem_${Date.now().toString(36)}`,
            approvalId: p.approvalId ?? null,
          });
          return {
            success: true,
            executionScope: 'browser_local',
            requiresBrowserOpen: true,
            data: {
              envelope: res.envelope,
              schemaValid: res.schemaValid,
              verificationRef: res.verificationRef ?? null,
            },
          };
        }
      }
    } catch (err) {
      return {
        success: false,
        executionScope: 'browser_local',
        requiresBrowserOpen: true,
        error: serializeExecutionError(err),
      };
    }
  },
};
