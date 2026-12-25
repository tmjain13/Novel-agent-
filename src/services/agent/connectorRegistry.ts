import { AgentAuditEventType, AgentAuditLog, defaultAgentAuditLog } from './agentAuditLog';
import { CapabilityRegistry, defaultCapabilityRegistry } from './capabilityRegistry';
import {
  ConnectorAuthStatus,
  ConnectorHealthReport,
  ConnectorMetadata,
  ConnectorStatus,
  UniversalConnector,
} from './connectorTypes';
import { ExecutionError, ExecutionErrorCode } from './executionErrors';
import { CapabilityAvailability } from './permissionTypes';

interface ConnectorEntry {
  connector: UniversalConnector;
  status: ConnectorStatus;
  authenticationStatus: ConnectorAuthStatus;
  lastHealthCheckAt: number | null;
  lastError: string | null;
}

/**
 * Centralized Connector Registry.
 * - Prevents duplicate connector IDs, untrusted overwrites, and capability collisions.
 * - Updates CapabilityRegistry availability atomically when a connector connects/disconnects.
 * - Treats external connector metadata as untrusted (never grants itself permissions).
 */
export class ConnectorRegistry {
  private readonly entries = new Map<string, ConnectorEntry>();
  private readonly capabilityRegistry: CapabilityRegistry;
  private readonly audit: AgentAuditLog;
  private readonly nowFn: () => number;

  constructor(options?: {
    capabilityRegistry?: CapabilityRegistry;
    audit?: AgentAuditLog;
    now?: () => number;
  }) {
    this.capabilityRegistry = options?.capabilityRegistry ?? defaultCapabilityRegistry;
    this.audit = options?.audit ?? defaultAgentAuditLog;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  async registerConnector(
    connector: UniversalConnector,
    options?: { userId?: string; trustedInternal?: boolean }
  ): Promise<ConnectorMetadata> {
    if (!connector.connectorId?.trim() || !connector.namespace?.trim() || !connector.name?.trim()) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        'Connector must declare non-empty connectorId, namespace, and name.',
        { retryable: false }
      );
    }
    if (this.entries.has(connector.connectorId)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Connector "${connector.connectorId}" is already registered.`,
        { retryable: false }
      );
    }

    const trustedInternal = Boolean(options?.trustedInternal && connector.trusted);
    if (!trustedInternal && connector.namespace.startsWith('novel.local')) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Untrusted connector "${connector.connectorId}" cannot claim internal namespace "${connector.namespace}".`,
        { retryable: false }
      );
    }

    // Check capability collisions BEFORE registering anything
    const seenIds = new Set<string>();
    for (const cap of connector.capabilities) {
      if (seenIds.has(cap.id) || this.capabilityRegistry.getCapability(cap.id)) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Capability ID collision detected for "${cap.id}" in connector "${connector.connectorId}".`,
          { retryable: false }
        );
      }
      if (!cap.id.startsWith(`${connector.namespace}.`)) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Capability "${cap.id}" must reside within connector namespace "${connector.namespace}.*".`,
          { retryable: false }
        );
      }
      seenIds.add(cap.id);
    }

    await connector.initialize();
    const authStatus = connector.getAuthenticationStatus();
    const initialStatus =
      authStatus === ConnectorAuthStatus.RequiresAuth
        ? ConnectorStatus.Disconnected
        : ConnectorStatus.Registered;

    const entry: ConnectorEntry = {
      connector,
      status: initialStatus,
      authenticationStatus: authStatus,
      lastHealthCheckAt: null,
      lastError: null,
    };
    this.entries.set(connector.connectorId, entry);

    // Register capabilities with honest initial availability (never assume connected until connected!)
    for (const cap of connector.capabilities) {
      this.capabilityRegistry.registerCapability(
        {
          id: cap.id,
          name: cap.name,
          description: cap.description,
          version: cap.version,
          category: cap.category,
          provider: connector.provider,
          connectorId: connector.connectorId,
          operation: cap.operation,
          inputSchema: cap.inputSchema,
          outputSchema: cap.outputSchema,
          riskLevel: cap.riskLevel,
          accessMode: cap.accessMode,
          requiredScopes: cap.requiredScopes,
          executionEnvironment: connector.executionEnvironment,
          requiresAuthentication: cap.requiresAuthentication,
          requiresApproval: cap.requiresApproval,
          reversible: cap.reversible,
          idempotent: cap.idempotent,
          supportsCancellation: cap.supportsCancellation,
          timeoutMs: cap.timeoutMs,
          retryPolicy: cap.retryPolicy,
          verificationMethod: cap.verificationMethod,
          enabled: true,
          availability:
            authStatus === ConnectorAuthStatus.RequiresAuth
              ? CapabilityAvailability.RequiresAuthentication
              : CapabilityAvailability.Disconnected,
          limitations: [...cap.limitations, ...(connector.limitations ?? [])],
          tags: cap.tags,
        },
        { trustedInternal }
      );
    }

    await this.audit.record({
      auditType: AgentAuditEventType.ConnectorRegistered,
      userId: options?.userId ?? 'local_user',
      clientId: 'local_runtime',
      connectorId: connector.connectorId,
      decision: 'registered',
      metadata: {
        name: connector.name,
        namespace: connector.namespace,
        trusted: trustedInternal,
        capabilityCount: connector.capabilities.length,
        environment: connector.executionEnvironment,
      },
    });

    return this.toMetadata(entry);
  }

  async unregisterConnector(
    connectorId: string,
    options?: { userId?: string; trustedInternal?: boolean }
  ): Promise<boolean> {
    const entry = this.entries.get(connectorId);
    if (!entry) return false;
    if (entry.connector.trusted && !options?.trustedInternal) {
      throw new ExecutionError(
        ExecutionErrorCode.PERMISSION_REQUIRED,
        `Cannot unregister trusted internal connector "${connectorId}".`,
        { retryable: false }
      );
    }
    try {
      await entry.connector.disconnect();
    } catch {
      // continue cleanup
    }
    try {
      await entry.connector.dispose();
    } catch {
      // continue cleanup
    }
    for (const cap of entry.connector.capabilities) {
      this.capabilityRegistry.unregisterCapability(cap.id, {
        callerConnectorId: connectorId,
        trustedInternal: options?.trustedInternal,
      });
    }
    this.entries.delete(connectorId);
    await this.audit.record({
      auditType: AgentAuditEventType.ConnectorDisconnected,
      userId: options?.userId ?? 'local_user',
      clientId: 'local_runtime',
      connectorId,
      decision: 'unregistered',
    });
    return true;
  }

  getConnector(connectorId: string): UniversalConnector | undefined {
    return this.entries.get(connectorId)?.connector;
  }

  getConnectorMetadata(connectorId: string): ConnectorMetadata | undefined {
    const entry = this.entries.get(connectorId);
    return entry ? this.toMetadata(entry) : undefined;
  }

  listConnectors(): ConnectorMetadata[] {
    return Array.from(this.entries.values())
      .map((entry) => this.toMetadata(entry))
      .sort((a, b) => a.connectorId.localeCompare(b.connectorId));
  }

  getConnectorCapabilities(connectorId: string) {
    return this.capabilityRegistry.listCapabilities({ connectorId });
  }

  async connectConnector(connectorId: string): Promise<ConnectorHealthReport> {
    const entry = this.requireEntry(connectorId);
    const report = await entry.connector.connect();
    entry.status = report.status;
    entry.authenticationStatus = report.authenticationStatus;
    entry.lastHealthCheckAt = report.checkedAt;
    entry.lastError = report.healthy ? null : report.message;

    const nextAvail = this.deriveAvailability(report);
    for (const cap of entry.connector.capabilities) {
      this.capabilityRegistry.updateAvailability(cap.id, nextAvail);
    }
    return report;
  }

  async disconnectConnector(connectorId: string, userId = 'local_user'): Promise<void> {
    const entry = this.requireEntry(connectorId);
    await entry.connector.disconnect();
    entry.status = ConnectorStatus.Disconnected;
    entry.authenticationStatus = entry.connector.getAuthenticationStatus();
    entry.lastHealthCheckAt = this.nowFn();
    for (const cap of entry.connector.capabilities) {
      this.capabilityRegistry.updateAvailability(cap.id, CapabilityAvailability.Disconnected);
    }
    await this.audit.record({
      auditType: AgentAuditEventType.ConnectorDisconnected,
      userId,
      clientId: 'local_ui',
      connectorId,
      decision: 'disconnected',
    });
  }

  async healthCheckConnector(connectorId: string): Promise<ConnectorHealthReport> {
    const entry = this.requireEntry(connectorId);
    const report = await entry.connector.healthCheck();
    entry.status = report.status;
    entry.authenticationStatus = report.authenticationStatus;
    entry.lastHealthCheckAt = report.checkedAt;
    entry.lastError = report.healthy ? null : report.message;

    const nextAvail = this.deriveAvailability(report);
    for (const cap of entry.connector.capabilities) {
      this.capabilityRegistry.updateAvailability(cap.id, nextAvail);
    }
    return report;
  }

  updateConnectorStatus(connectorId: string, status: ConnectorStatus, errorMessage?: string): ConnectorMetadata {
    const entry = this.requireEntry(connectorId);
    if (!Object.values(ConnectorStatus).includes(status)) {
      throw new ExecutionError(
        ExecutionErrorCode.INVALID_TASK,
        `Invalid connector status "${String(status)}".`,
        { retryable: false }
      );
    }
    entry.status = status;
    entry.lastError = errorMessage ?? null;
    const avail =
      status === ConnectorStatus.Connected
        ? CapabilityAvailability.Available
        : status === ConnectorStatus.Disconnected
          ? CapabilityAvailability.Disconnected
          : CapabilityAvailability.Unavailable;
    for (const cap of entry.connector.capabilities) {
      this.capabilityRegistry.updateAvailability(cap.id, avail);
    }
    return this.toMetadata(entry);
  }

  isConnected(connectorId: string): boolean {
    const entry = this.entries.get(connectorId);
    return Boolean(entry && entry.status === ConnectorStatus.Connected);
  }

  private deriveAvailability(report: ConnectorHealthReport): CapabilityAvailability {
    if (report.authenticationStatus === ConnectorAuthStatus.RequiresAuth || report.authenticationStatus === ConnectorAuthStatus.Expired || report.authenticationStatus === ConnectorAuthStatus.Revoked) {
      return CapabilityAvailability.RequiresAuthentication;
    }
    if (report.healthy && report.status === ConnectorStatus.Connected) {
      return CapabilityAvailability.Available;
    }
    if (report.status === ConnectorStatus.Disconnected) {
      return CapabilityAvailability.Disconnected;
    }
    return CapabilityAvailability.Unavailable;
  }

  private requireEntry(connectorId: string): ConnectorEntry {
    const entry = this.entries.get(connectorId);
    if (!entry) {
      throw new ExecutionError(
        ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
        `Connector "${connectorId}" is not registered.`,
        { retryable: false }
      );
    }
    return entry;
  }

  private toMetadata(entry: ConnectorEntry): ConnectorMetadata {
    return {
      connectorId: entry.connector.connectorId,
      name: entry.connector.name,
      version: entry.connector.version,
      provider: entry.connector.provider,
      namespace: entry.connector.namespace,
      trusted: entry.connector.trusted,
      executionEnvironment: entry.connector.executionEnvironment,
      status: entry.status,
      authenticationStatus: entry.authenticationStatus,
      capabilityIds: entry.connector.capabilities.map((c) => c.id),
      limitations: [...(entry.connector.limitations ?? [])],
      lastHealthCheckAt: entry.lastHealthCheckAt,
      lastError: entry.lastError,
    };
  }
}

export const defaultConnectorRegistry = new ConnectorRegistry();
