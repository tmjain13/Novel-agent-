import { CONTRACT_SCHEMA_VERSION, RetryPolicy, RiskLevel } from './contracts';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionLevel,
} from './permissionTypes';
import { classifyOperationRisk } from './policyEvaluator';
import { JsonSchema } from './schemaValidator';
import { formatSafeToolError } from './toolSanitizer';

export const TRUSTED_INTERNAL_NAMESPACES = ['novel.local.'] as const;
const NAMESPACED_ID_RE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*){1,6}$/;
const CAPABILITY_PREFS_KEY = 'novel_agent_capability_prefs';

export interface UniversalCapabilityDescriptor {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  name: string;
  description: string;
  version: string;
  category: string;
  provider: string;
  connectorId: string;
  operation: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  riskLevel: RiskLevel;
  accessMode: CapabilityAccessMode;
  requiredPermission: PermissionLevel;
  requiredScopes: string[];
  executionEnvironment: CapabilityExecutionEnvironment;
  requiresAuthentication: boolean;
  requiresApproval: boolean;
  reversible: boolean;
  idempotent: boolean;
  supportsCancellation: boolean;
  timeoutMs: number;
  retryPolicy: RetryPolicy;
  verificationMethod: string;
  enabled: boolean;
  availability: CapabilityAvailability;
  limitations: string[];
  tags: string[];
  trusted: boolean;
}

export interface RegisterCapabilityOptions {
  /** Must be true only for built-in Novel Agent modules; prevents external MCP overwrites. */
  trustedInternal?: boolean;
  /** Respect persisted local user enable/disable preference if present. */
  applyUserPreference?: boolean;
}

export interface CapabilityValidationResult {
  valid: boolean;
  errors: string[];
}

function isValidJsonSchemaObject(schema: unknown): schema is JsonSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const obj = schema as Record<string, unknown>;
  return typeof obj.type === 'string' || Array.isArray(obj.type);
}

function loadCapabilityPrefs(): Record<string, boolean> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(CAPABILITY_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveCapabilityPrefs(prefs: Record<string, boolean>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CAPABILITY_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

function isTrustedNamespace(capabilityId: string): boolean {
  return TRUSTED_INTERNAL_NAMESPACES.some((ns) => capabilityId.startsWith(ns));
}

export function validateCapabilityDescriptor(
  descriptor: Partial<UniversalCapabilityDescriptor>
): CapabilityValidationResult {
  const errors: string[] = [];

  if (!descriptor.id || typeof descriptor.id !== 'string' || !NAMESPACED_ID_RE.test(descriptor.id)) {
    errors.push(
      'Capability id must be a lowercase namespaced identifier (e.g. "novel.local.read_project").'
    );
  }
  if (!descriptor.name || typeof descriptor.name !== 'string' || !descriptor.name.trim()) {
    errors.push('Capability name is required.');
  }
  if (!descriptor.description || typeof descriptor.description !== 'string' || !descriptor.description.trim()) {
    errors.push('Capability description is required.');
  }
  if (!descriptor.version || typeof descriptor.version !== 'string' || !descriptor.version.trim()) {
    errors.push('Capability version is required.');
  }
  if (!descriptor.category || typeof descriptor.category !== 'string' || !descriptor.category.trim()) {
    errors.push('Capability category is required.');
  }
  if (!descriptor.provider || typeof descriptor.provider !== 'string' || !descriptor.provider.trim()) {
    errors.push('Capability provider is required.');
  }
  if (!descriptor.connectorId || typeof descriptor.connectorId !== 'string' || !descriptor.connectorId.trim()) {
    errors.push('Capability connectorId is required.');
  }
  if (!descriptor.operation || typeof descriptor.operation !== 'string' || !descriptor.operation.trim()) {
    errors.push('Capability operation is required.');
  }
  if (!isValidJsonSchemaObject(descriptor.inputSchema)) {
    errors.push('Capability inputSchema must be a valid JSON schema object.');
  }
  if (!isValidJsonSchemaObject(descriptor.outputSchema)) {
    errors.push('Capability outputSchema must be a valid JSON schema object.');
  }
  if (!descriptor.riskLevel || !Object.values(RiskLevel).includes(descriptor.riskLevel)) {
    errors.push('Capability riskLevel must be one of: low, medium, high, critical.');
  }
  if (!descriptor.accessMode || !Object.values(CapabilityAccessMode).includes(descriptor.accessMode)) {
    errors.push('Capability accessMode must be one of: read, write, execute.');
  }
  if (
    !descriptor.executionEnvironment ||
    !Object.values(CapabilityExecutionEnvironment).includes(descriptor.executionEnvironment)
  ) {
    errors.push('Capability executionEnvironment is unsupported.');
  }
  if (
    !descriptor.availability ||
    !Object.values(CapabilityAvailability).includes(descriptor.availability)
  ) {
    errors.push('Capability availability status is invalid.');
  }
  if (typeof descriptor.timeoutMs !== 'number' || !Number.isFinite(descriptor.timeoutMs) || descriptor.timeoutMs < 100 || descriptor.timeoutMs > 300_000) {
    errors.push('Capability timeoutMs must be between 100 and 300000.');
  }
  if (!descriptor.retryPolicy || descriptor.retryPolicy.maxAttempts < 1 || descriptor.retryPolicy.maxAttempts > 5) {
    errors.push('Capability retryPolicy.maxAttempts must be between 1 and 5.');
  }
  if (!descriptor.verificationMethod || !descriptor.verificationMethod.trim()) {
    errors.push('Capability verificationMethod is required.');
  }

  // Reject unsafe default permissions on mutating/high-risk descriptors
  if (
    descriptor.accessMode &&
    descriptor.accessMode !== CapabilityAccessMode.Read &&
    descriptor.requiresApproval === false
  ) {
    errors.push('Write and execute capabilities cannot disable requiresApproval by default.');
  }
  if (
    descriptor.riskLevel &&
    (descriptor.riskLevel === RiskLevel.High || descriptor.riskLevel === RiskLevel.Critical) &&
    descriptor.requiresApproval === false
  ) {
    errors.push('High and critical risk capabilities must require human approval.');
  }
  if (
    descriptor.requiredScopes &&
    descriptor.requiredScopes.some((s) => s.trim() === '*' || s.trim() === 'all')
  ) {
    errors.push('Wildcard requiredScopes ("*" or "all") are disallowed by default.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Centralized Universal Capability Registry.
 * - Rejects duplicates, invalid schemas, unsupported environments, and unsafe defaults.
 * - Protects trusted internal namespaces from overwrite by external MCP servers.
 * - Enforces central policy risk floors so capabilities cannot self-downgrade risk.
 */
export class CapabilityRegistry {
  private readonly capabilities = new Map<string, UniversalCapabilityDescriptor>();
  private readonly listeners = new Set<() => void>();

  validateCapability(descriptor: Partial<UniversalCapabilityDescriptor>): CapabilityValidationResult {
    return validateCapabilityDescriptor(descriptor);
  }

  registerCapability(
    input: Omit<UniversalCapabilityDescriptor, 'schemaVersion' | 'requiredPermission' | 'trusted'> & {
      requiredPermission?: PermissionLevel;
    },
    options: RegisterCapabilityOptions = {}
  ): UniversalCapabilityDescriptor {
    const trustedInternal = Boolean(options.trustedInternal);

    if (!trustedInternal && isTrustedNamespace(input.id)) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Untrusted connector cannot register or overwrite internal namespace capability "${input.id}".`,
        { retryable: false }
      );
    }

    const existing = this.capabilities.get(input.id);
    if (existing) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Capability "${input.id}" is already registered.`,
        { retryable: false }
      );
    }

    const policy = classifyOperationRisk({
      capabilityId: input.id,
      operation: input.operation,
      accessMode: input.accessMode,
      declaredRiskLevel: input.riskLevel,
      reversible: input.reversible,
      externalResource:
        input.executionEnvironment === CapabilityExecutionEnvironment.ExternalService,
      tags: input.tags,
    });

    const validation = validateCapabilityDescriptor({
      ...input,
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      requiredPermission: input.requiredPermission ?? policy.requiredPermission,
      trusted: trustedInternal,
    });
    if (!validation.valid) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Invalid capability "${input.id}": ${validation.errors[0]}`,
        { retryable: false }
      );
    }

    const prefs = options.applyUserPreference !== false ? loadCapabilityPrefs() : {};
    const enabled = input.id in prefs ? prefs[input.id] : input.enabled;

    const effectiveAvailability = enabled
      ? input.availability
      : CapabilityAvailability.Disabled;

    const descriptor: UniversalCapabilityDescriptor = {
      ...input,
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      description: formatSafeToolError(input.description, 500),
      riskLevel: policy.effectiveRiskLevel,
      requiredPermission: policy.requiredPermission,
      requiresApproval: input.requiresApproval || policy.alwaysRequiresHumanApproval,
      enabled,
      availability: effectiveAvailability,
      limitations: [...(input.limitations || [])],
      tags: [...(input.tags || [])],
      requiredScopes: [...(input.requiredScopes || [])],
      trusted: trustedInternal,
    };

    this.capabilities.set(descriptor.id, descriptor);
    this.notify();
    return this.cloneDescriptor(descriptor);
  }

  unregisterCapability(
    capabilityId: string,
    options?: { callerConnectorId?: string; trustedInternal?: boolean }
  ): boolean {
    const existing = this.capabilities.get(capabilityId);
    if (!existing) return false;
    if (existing.trusted && !options?.trustedInternal) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Untrusted caller cannot unregister trusted internal capability "${capabilityId}".`,
        { retryable: false }
      );
    }
    if (options?.callerConnectorId && existing.connectorId !== options.callerConnectorId) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Connector "${options.callerConnectorId}" cannot unregister capability owned by "${existing.connectorId}".`,
        { retryable: false }
      );
    }
    this.capabilities.delete(capabilityId);
    this.notify();
    return true;
  }

  getCapability(capabilityId: string): UniversalCapabilityDescriptor | undefined {
    const found = this.capabilities.get(capabilityId);
    return found ? this.cloneDescriptor(found) : undefined;
  }

  listCapabilities(filter?: {
    connectorId?: string;
    category?: string;
    accessMode?: CapabilityAccessMode;
    availability?: CapabilityAvailability;
    executionEnvironment?: CapabilityExecutionEnvironment;
    enabledOnly?: boolean;
  }): UniversalCapabilityDescriptor[] {
    const items: UniversalCapabilityDescriptor[] = [];
    for (const cap of this.capabilities.values()) {
      if (filter?.connectorId && cap.connectorId !== filter.connectorId) continue;
      if (filter?.category && cap.category !== filter.category) continue;
      if (filter?.accessMode && cap.accessMode !== filter.accessMode) continue;
      if (filter?.availability && cap.availability !== filter.availability) continue;
      if (filter?.executionEnvironment && cap.executionEnvironment !== filter.executionEnvironment) continue;
      if (filter?.enabledOnly && !cap.enabled) continue;
      items.push(this.cloneDescriptor(cap));
    }
    items.sort((a, b) => a.id.localeCompare(b.id));
    return items;
  }

  searchCapabilities(query: string): UniversalCapabilityDescriptor[] {
    const q = (query || '').trim().toLowerCase();
    if (!q) return this.listCapabilities();
    return this.listCapabilities().filter((cap) => {
      const hay = `${cap.id} ${cap.name} ${cap.description} ${cap.category} ${cap.operation} ${cap.tags.join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }

  updateAvailability(capabilityId: string, availability: CapabilityAvailability): UniversalCapabilityDescriptor {
    const existing = this.capabilities.get(capabilityId);
    if (!existing) {
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Capability "${capabilityId}" is not registered.`,
        { retryable: false }
      );
    }
    if (!Object.values(CapabilityAvailability).includes(availability)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Invalid availability state "${String(availability)}".`,
        { retryable: false }
      );
    }
    existing.availability = existing.enabled ? availability : CapabilityAvailability.Disabled;
    this.notify();
    return this.cloneDescriptor(existing);
  }

  enableCapability(capabilityId: string, operational = true): UniversalCapabilityDescriptor {
    const existing = this.capabilities.get(capabilityId);
    if (!existing) {
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Capability "${capabilityId}" is not registered.`,
        { retryable: false }
      );
    }
    existing.enabled = true;
    existing.availability = operational
      ? CapabilityAvailability.Available
      : CapabilityAvailability.Unavailable;
    const prefs = loadCapabilityPrefs();
    prefs[capabilityId] = true;
    saveCapabilityPrefs(prefs);
    this.notify();
    return this.cloneDescriptor(existing);
  }

  disableCapability(capabilityId: string): UniversalCapabilityDescriptor {
    const existing = this.capabilities.get(capabilityId);
    if (!existing) {
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Capability "${capabilityId}" is not registered.`,
        { retryable: false }
      );
    }
    existing.enabled = false;
    existing.availability = CapabilityAvailability.Disabled;
    const prefs = loadCapabilityPrefs();
    prefs[capabilityId] = false;
    saveCapabilityPrefs(prefs);
    this.notify();
    return this.cloneDescriptor(existing);
  }

  isOperational(capabilityId: string): boolean {
    const cap = this.capabilities.get(capabilityId);
    return Boolean(cap && cap.enabled && cap.availability === CapabilityAvailability.Available);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }

  private cloneDescriptor(cap: UniversalCapabilityDescriptor): UniversalCapabilityDescriptor {
    return {
      ...cap,
      limitations: [...cap.limitations],
      tags: [...cap.tags],
      requiredScopes: [...cap.requiredScopes],
      retryPolicy: {
        ...cap.retryPolicy,
        retryableErrors: [...cap.retryPolicy.retryableErrors],
      },
    };
  }
}

export const defaultCapabilityRegistry = new CapabilityRegistry();
