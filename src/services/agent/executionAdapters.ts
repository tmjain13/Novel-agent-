import { StorageService } from '../../db/storage';
import { executeMCPTool, MCP_TOOL_DEFINITIONS } from '../mcp/mcpConnector';
import {
  PermissionTier,
  RiskLevel,
  UntrustedEnvelope,
  VerificationStatus,
} from './contracts';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import { JsonSchema, validateAgainstSchema } from './schemaValidator';
import { wrapUntrustedToolOutput } from './toolSanitizer';

export interface PermissionDecision {
  allowed: boolean;
  requiresApproval: boolean;
  expired?: boolean;
  reason: string;
}

export interface PermissionCheckRequest {
  taskId: string;
  stepId: string;
  externalClientId: string;
  capabilityId: string;
  tier: PermissionTier;
  riskLevel: RiskLevel;
  readOnly: boolean;
  resourcePattern: string;
}

/**
 * Minimal Phase 2 permission interface. Phase 3 will plug in the full
 * grant-based Permission Engine behind this contract.
 */
export interface PermissionChecker {
  check(request: PermissionCheckRequest): Promise<PermissionDecision>;
}

/**
 * Safe fail-closed default checker:
 * - Permits read-only low-risk capabilities inside the local runtime.
 * - Requires explicit approval for any mutating, high, or critical action.
 */
export const defaultFailClosedPermissionChecker: PermissionChecker = {
  async check(req) {
    if (req.readOnly && (req.riskLevel === RiskLevel.Low || req.tier === PermissionTier.Read || req.tier === PermissionTier.Observe)) {
      return {
        allowed: true,
        requiresApproval: false,
        reason: 'Read-only local capability permitted.',
      };
    }
    return {
      allowed: false,
      requiresApproval: true,
      reason: `Explicit human approval required for capability "${req.capabilityId}" (${req.riskLevel} risk).`,
    };
  },
};

export interface AdapterExecutionContext {
  taskId: string;
  stepId: string;
  externalClientId: string;
  idempotencyKey: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs: number;
  dependencyOutputs: Readonly<Record<string, unknown>>;
}

export interface AdapterVerificationResult {
  outcome: VerificationStatus;
  method: string;
  evidenceRefs: string[];
  explanation: string;
}

export interface NormalizedAdapterOutput<T = unknown> {
  raw: T;
  envelope: UntrustedEnvelope<T | string>;
  schemaValid: boolean;
}

/**
 * Minimal execution adapter interface for Phase 2 and future Phase 3 Capability Registry.
 */
export interface ExecutionAdapter {
  readonly capabilityId: string;
  readonly version: string;
  readonly readOnly: boolean;
  readonly riskLevel: RiskLevel;
  readonly supportsCancellation: boolean;
  readonly supportsIdempotency: boolean;
  readonly parallelSafe: boolean;
  isAvailable(): Promise<boolean>;
  validateInput(input: Record<string, unknown>): { valid: boolean; error?: string };
  requiredPermission(input: Record<string, unknown>): {
    tier: PermissionTier;
    resourcePattern: string;
  };
  execute(ctx: AdapterExecutionContext): Promise<NormalizedAdapterOutput>;
  verify?(ctx: AdapterExecutionContext, output: NormalizedAdapterOutput): Promise<AdapterVerificationResult>;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, ExecutionAdapter>();

  register(adapter: ExecutionAdapter): void {
    if (!adapter.capabilityId || !adapter.capabilityId.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Execution adapter must declare a non-empty capabilityId.',
        { retryable: false }
      );
    }
    this.adapters.set(adapter.capabilityId, adapter);
  }

  get(capabilityId: string): ExecutionAdapter | undefined {
    return this.adapters.get(capabilityId);
  }

  has(capabilityId: string): boolean {
    return this.adapters.has(capabilityId);
  }

  async listAvailable(): Promise<
    Array<{
      capabilityId: string;
      version: string;
      readOnly: boolean;
      riskLevel: RiskLevel;
      supportsCancellation: boolean;
      supportsIdempotency: boolean;
      available: boolean;
    }>
  > {
    const out = [];
    for (const adapter of this.adapters.values()) {
      let available = false;
      try {
        available = await adapter.isAvailable();
      } catch {
        available = false;
      }
      out.push({
        capabilityId: adapter.capabilityId,
        version: adapter.version,
        readOnly: adapter.readOnly,
        riskLevel: adapter.riskLevel,
        supportsCancellation: adapter.supportsCancellation,
        supportsIdempotency: adapter.supportsIdempotency,
        available,
      });
    }
    return out;
  }
}

/**
 * Builds read-only adapters solely for deterministic MCP tools that already exist.
 * Mutating write tools are intentionally excluded so they can never bypass LocalBridge approvals.
 */
export function createDefaultReadOnlyAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();

  for (const def of MCP_TOOL_DEFINITIONS) {
    if (!def.readOnly) continue;

    const inputSchema: JsonSchema = {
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

    const adapter: ExecutionAdapter = {
      capabilityId: def.name,
      version: '1.0.0',
      readOnly: true,
      riskLevel: RiskLevel.Low,
      supportsCancellation: true,
      supportsIdempotency: true,
      parallelSafe: true,
      async isAvailable() {
        return true;
      },
      validateInput(input) {
        const res = validateAgainstSchema(input, inputSchema, { strict: true });
        if (!res.valid) {
          return { valid: false, error: `${res.errors[0].path}: ${res.errors[0].message}` };
        }
        return { valid: true };
      },
      requiredPermission(input) {
        const projectId =
          typeof input.projectId === 'string' && input.projectId.trim()
            ? input.projectId.trim()
            : '*';
        return {
          tier: PermissionTier.Read,
          resourcePattern: `project:${projectId}`,
        };
      },
      async execute(ctx) {
        if (ctx.signal.aborted) {
          throw new ExecutionError(
            ExecutionErrorCode.EXECUTION_CANCELLED,
            `Step "${ctx.stepId}" was cancelled before execution.`,
            { retryable: false }
          );
        }
        await StorageService.ensureInitialized();
        if (ctx.signal.aborted) {
          throw new ExecutionError(
            ExecutionErrorCode.EXECUTION_CANCELLED,
            `Step "${ctx.stepId}" was cancelled before execution.`,
            { retryable: false }
          );
        }
        const res = await executeMCPTool({
          toolName: def.name,
          arguments: ctx.input,
        });
        if (!res.success) {
          throw new ExecutionError(
            ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
            res.error || `Read-only capability "${def.name}" failed.`,
            { retryable: false }
          );
        }
        const wrapped = wrapUntrustedToolOutput(`local_mcp:${def.name}`, res.data ?? null);
        return {
          raw: res.data ?? null,
          envelope: wrapped.envelope,
          schemaValid: wrapped.schemaValid,
        };
      },
      async verify(_ctx, output) {
        if (output.raw === undefined) {
          return {
            outcome: VerificationStatus.Failed,
            method: 'local_mcp_read_check',
            evidenceRefs: [],
            explanation: `Read-only tool "${def.name}" returned undefined data.`,
          };
        }
        return {
          outcome: output.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
          method: 'local_mcp_read_check',
          evidenceRefs: [`capability:${def.name}`, `source:${output.envelope.source}`],
          explanation: output.schemaValid
            ? `Verified read-only result from "${def.name}" wrapped in untrusted envelope.`
            : `Result returned from "${def.name}" with schema mismatch warning.`,
        };
      },
    };

    registry.register(adapter);
  }

  return registry;
}
