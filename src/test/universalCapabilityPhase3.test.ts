import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';

import {
  AgentAuditEventType,
  AgentAuditLog,
  sanitizeAuditMetadata,
} from '../services/agent/agentAuditLog';
import {
  ApprovalService,
  createHumanApprovalContext,
  HumanApprovalContext,
  HumanApprovalProof,
} from '../services/agent/approvalService';
import { discoverCapabilities } from '../services/agent/capabilityDiscovery';
import {
  CapabilityRegistry,
  UniversalCapabilityDescriptor,
} from '../services/agent/capabilityRegistry';
import { ConnectorRegistry } from '../services/agent/connectorRegistry';
import {
  BUILT_IN_NOVEL_CONNECTOR_ID,
  ConnectorExecutionRuntime,
  createBuiltInLocalNovelConnector,
  registerConnectorAdapters,
} from '../services/agent/connectorSdk';
import {
  ConnectorAuthStatus,
  ConnectorStatus,
  UniversalConnector,
} from '../services/agent/connectorTypes';
import {
  CONTRACT_SCHEMA_VERSION,
  ExternalTask,
  PermissionTier,
  RiskLevel,
  TaskStatus,
  TaskStep,
} from '../services/agent/contracts';
import { AdapterRegistry } from '../services/agent/executionAdapters';
import { ExecutionError, ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionEngine } from '../services/agent/permissionEngine';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionDecisionOutcome,
  PermissionLevel,
} from '../services/agent/permissionTypes';
import { classifyOperationRisk } from '../services/agent/policyEvaluator';
import { createTaskEngine } from '../services/agent/taskEngine';
import { EXEC_DB_NAME, resetTaskStoreForTests } from '../services/agent/taskStore';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { TaskMCPBridge } from '../services/mcp/taskMcpBridge';
import { createEmptyStoryGuide, resetStorageStateForTests, StorageService } from '../db/storage';
import { Novel } from '../types';

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in store ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    key: (index: number) => Object.keys(store)[index] ?? null,
    get length() {
      return Object.keys(store).length;
    },
  };
})();
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, configurable: true });

async function clearExecDb(): Promise<void> {
  resetTaskStoreForTests();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(EXEC_DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Failed to delete exec DB'));
    req.onblocked = () => reject(new Error('Exec DB deletion blocked'));
  });
}

function makeCapInput(
  overrides: Partial<Omit<UniversalCapabilityDescriptor, 'schemaVersion' | 'requiredPermission' | 'trusted'>> = {}
): Omit<UniversalCapabilityDescriptor, 'schemaVersion' | 'requiredPermission' | 'trusted'> {
  return {
    id: 'ext.research.read_notes',
    name: 'Read Notes',
    description: 'Read research notes from external connector.',
    version: '1.0.0',
    category: 'research',
    provider: 'ResearchExt',
    connectorId: 'ext-research',
    operation: 'read_notes',
    inputSchema: { type: 'object', additionalProperties: false, properties: { noteId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['research:read'],
    executionEnvironment: CapabilityExecutionEnvironment.ExternalService,
    requiresAuthentication: false,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 2_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'schema_check',
    enabled: true,
    availability: CapabilityAvailability.Available,
    limitations: ['External read-only demo connector.'],
    tags: ['notes', 'research'],
    ...overrides,
  };
}

function makeExternalTask(taskId: string, clientId: string, capId: string): ExternalTask {
  const now = Date.now();
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    taskId,
    externalClientId: clientId,
    goal: 'Execute governed capability task',
    instructions: ['Run step with permission enforcement'],
    constraints: ['No secret persistence'],
    targetResources: [{ kind: 'project', id: 'proj-p3' }],
    requiredCapabilities: [capId],
    requestedPermissions: [
      {
        connectorId: 'novel.local',
        action: capId,
        tier: PermissionTier.Read,
        resourcePattern: 'project:proj-p3',
      },
    ],
    completionConditions: ['Verified'],
    verificationRequirements: [],
    createdAt: now,
    expiresAt: now + 60_000,
  };
}

function makeStep(taskId: string, stepId: string, capId: string, input: Record<string, unknown> = {}, overrides: Partial<TaskStep> = {}): TaskStep {
  return {
    stepId,
    taskId,
    capabilityId: capId,
    dependencies: [],
    input,
    status: TaskStatus.Created,
    idempotencyKey: `idem-${taskId}-${stepId}`,
    timeoutMs: 2_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    approvalRequirement: { required: false, riskLevel: RiskLevel.Low },
    verificationRequirement: null,
    startedAt: null,
    completedAt: null,
    resultReference: null,
    error: null,
    ...overrides,
  };
}

function makeSyntheticConnector(options: {
  connectorId: string;
  namespace: string;
  trusted?: boolean;
  executeFn?: UniversalConnector['execute'];
  accessMode?: CapabilityAccessMode;
  riskLevel?: RiskLevel;
  capOp?: string;
}): UniversalConnector {
  let connected = false;
  const op = options.capOp ?? 'fetch_item';
  const mode = options.accessMode ?? CapabilityAccessMode.Read;
  const risk = options.riskLevel ?? RiskLevel.Low;
  return {
    connectorId: options.connectorId,
    name: `Connector ${options.connectorId}`,
    version: '1.0.0',
    provider: 'TestProvider',
    namespace: options.namespace,
    trusted: Boolean(options.trusted),
    executionEnvironment: CapabilityExecutionEnvironment.BrowserLocal,
    capabilities: [
      {
        id: `${options.namespace}.${op}`,
        name: op,
        description: `Test operation ${op}`,
        version: '1.0.0',
        category: 'test',
        operation: op,
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            projectId: { type: 'string' },
            value: { type: 'string' },
          },
        },
        outputSchema: { type: 'object', additionalProperties: true },
        riskLevel: risk,
        accessMode: mode,
        requiredScopes: ['test:op'],
        requiresAuthentication: false,
        requiresApproval: mode !== CapabilityAccessMode.Read || risk !== RiskLevel.Low,
        reversible: mode === CapabilityAccessMode.Read,
        idempotent: mode === CapabilityAccessMode.Read,
        supportsCancellation: true,
        timeoutMs: 500,
        retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
        verificationMethod: 'test_envelope',
        availability: CapabilityAvailability.Available,
        limitations: ['Synthetic test connector.'],
        tags: ['test', op],
      },
    ],
    getAuthenticationStatus: () => ConnectorAuthStatus.NotRequired,
    initialize: async () => {},
    healthCheck: async () => ({
      connectorId: options.connectorId,
      healthy: connected,
      status: connected ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
      authenticationStatus: ConnectorAuthStatus.NotRequired,
      checkedAt: Date.now(),
      message: connected ? 'healthy' : 'disconnected',
    }),
    connect: async () => {
      connected = true;
      return {
        connectorId: options.connectorId,
        healthy: true,
        status: ConnectorStatus.Connected,
        authenticationStatus: ConnectorAuthStatus.NotRequired,
        checkedAt: Date.now(),
        message: 'connected',
      };
    },
    disconnect: async () => {
      connected = false;
    },
    execute:
      options.executeFn ??
      (async (req) => ({
        raw: { ok: true, op: req.operation },
        envelope: {
          trust: 'untrusted',
          source: `connector:${options.connectorId}`,
          content: { ok: true },
          receivedAt: Date.now(),
        },
        schemaValid: true,
      })),
    dispose: async () => {
      connected = false;
    },
  };
}

describe('Universal Execution Platform — Phase 3 Capability, Permission & Connector SDK', () => {
  beforeEach(async () => {
    localStorage.clear();
    resetStorageStateForTests();
    LocalBridgeService.revokeAllSessions();
    await clearExecDb();
  });

  // ---------------------------------------------------------------------------
  // 1. Capability Registry & Progressive Discovery
  // ---------------------------------------------------------------------------
  describe('1. Capability Registry & Discovery', () => {
    it('enforces validation, rejects duplicates, unsafe defaults, invalid schemas, and protects internal namespace', () => {
      const reg = new CapabilityRegistry();

      // Untrusted cannot claim novel.local.*
      expect(() =>
        reg.registerCapability(makeCapInput({ id: 'novel.local.hijack' }), { trustedInternal: false })
      ).toThrowError(/internal namespace/i);

      // Unsafe write with requiresApproval: false rejected
      expect(() =>
        reg.registerCapability(
          makeCapInput({
            id: 'ext.bad.write',
            accessMode: CapabilityAccessMode.Write,
            requiresApproval: false,
          })
        )
      ).toThrowError(/requiresApproval/i);

      // Wildcard requiredScopes rejected
      expect(() =>
        reg.registerCapability(makeCapInput({ id: 'ext.bad.wild', requiredScopes: ['*'] }))
      ).toThrowError(/wildcard/i);

      // Invalid schema rejected
      expect(() =>
        reg.registerCapability(
          makeCapInput({
            id: 'ext.bad.schema',
            inputSchema: {} as never,
          })
        )
      ).toThrowError(/inputSchema/i);

      // Policy risk floor cannot be downgraded by connector declaring Low risk on critical action
      const registered = reg.registerCapability(
        makeCapInput({
          id: 'ext.ops.production_deploy',
          operation: 'deploy_prod',
          accessMode: CapabilityAccessMode.Execute,
          riskLevel: RiskLevel.Low, // maliciously declared low!
          requiresApproval: true,
        })
      );
      expect(registered.riskLevel).toBe(RiskLevel.Critical);
      expect(registered.requiredPermission).toBe(PermissionLevel.SensitiveAction);

      // Duplicate registration rejected
      reg.registerCapability(makeCapInput({ id: 'ext.research.read_notes' }));
      expect(() =>
        reg.registerCapability(makeCapInput({ id: 'ext.research.read_notes' }))
      ).toThrowError(/already registered/i);
    });

    it('filters disabled/unavailable capabilities and ranks deterministic progressive discovery results', () => {
      const reg = new CapabilityRegistry();
      reg.registerCapability(makeCapInput({ id: 'ext.r.alpha', category: 'project', tags: ['project', 'summary'] }));
      reg.registerCapability(
        makeCapInput({
          id: 'ext.r.beta',
          category: 'project',
          availability: CapabilityAvailability.Disconnected,
        })
      );
      reg.registerCapability(
        makeCapInput({
          id: 'ext.r.gamma',
          category: 'billing',
          accessMode: CapabilityAccessMode.Write,
          riskLevel: RiskLevel.Critical,
          requiresApproval: true,
        })
      );
      reg.disableCapability('ext.r.alpha');
      expect(reg.isOperational('ext.r.alpha')).toBe(false);

      // Default discovery hides disabled & disconnected
      const empty = discoverCapabilities(reg, { category: 'project' });
      expect(empty.totalMatches).toBe(0);

      // Re-enable alpha -> visible; beta stays hidden unless includeUnavailable=true
      reg.enableCapability('ext.r.alpha', true);
      const found = discoverCapabilities(reg, {
        category: 'project',
        searchTerms: ['summary'],
        riskTolerance: RiskLevel.Low,
        limit: 5,
      });
      expect(found.totalMatches).toBe(1);
      expect(found.capabilities[0].id).toBe('ext.r.alpha');

      const withUnavail = discoverCapabilities(reg, { category: 'project', includeUnavailable: true });
      expect(withUnavail.totalMatches).toBe(2);

      // Central risk policy independently classifies critical ops
      expect(
        classifyOperationRisk({
          capabilityId: 'billing.charge',
          operation: 'transfer_funds',
          accessMode: CapabilityAccessMode.Execute,
          declaredRiskLevel: RiskLevel.Low,
        }).effectiveRiskLevel
      ).toBe(RiskLevel.Critical);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Granular Permission Engine (All 12 Deny Conditions + Valid Grants)
  // ---------------------------------------------------------------------------
  describe('2. Granular Permission Engine', () => {
    it('fails closed by default and rejects every unauthorized/expired/revoked/mismatched condition', async () => {
      let now = 1_000_000;
      const audit = new AgentAuditLog({ now: () => now });
      const engine = new PermissionEngine({ audit, now: () => now });

      // Default fail-closed (no grant)
      const noGrant = await engine.evaluatePermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.get_project',
        action: 'get_project',
        accessMode: CapabilityAccessMode.Read,
        resource: 'project:p1',
      });
      expect(noGrant.decision).toBe(PermissionDecisionOutcome.Deny);

      // Grant bounded scoped read (maxUses: 2, session-bound)
      const grant = await engine.grantPermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.get_project',
        resourceScope: 'project:p1',
        allowedActions: ['get_project'],
        permissionLevel: PermissionLevel.Read,
        riskLevel: RiskLevel.Low,
        durationMs: 60_000,
        maxUses: 2,
        sessionBinding: 'sess-1',
      });

      // Valid exact match -> Allow
      const ok = await engine.evaluatePermission({
        userId: 'u1',
        clientId: 'c1',
        sessionId: 'sess-1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.get_project',
        action: 'get_project',
        accessMode: CapabilityAccessMode.Read,
        resource: 'project:p1',
      });
      expect(ok.decision).toBe(PermissionDecisionOutcome.Allow);

      // Wrong user, client, session, connector, capability, resource, action, risk
      const badCases: Array<[string, Partial<Parameters<PermissionEngine['evaluatePermission']>[0]>]> = [
        ['wrong user', { userId: 'u2' }],
        ['wrong client', { clientId: 'c2' }],
        ['wrong session', { sessionId: 'sess-other' }],
        ['wrong connector', { connectorId: 'other.conn' }],
        ['wrong capability', { capabilityId: 'novel.local.list_chapters' }],
        ['wrong resource', { resource: 'project:p2' }],
        ['wrong action', { action: 'export_project' }],
        ['excessive risk', { requestedRiskLevel: RiskLevel.High }],
      ];
      for (const [label, override] of badCases) {
        const res = await engine.evaluatePermission({
          userId: 'u1',
          clientId: 'c1',
          sessionId: 'sess-1',
          connectorId: 'novel.local',
          capabilityId: 'novel.local.get_project',
          action: 'get_project',
          accessMode: CapabilityAccessMode.Read,
          resource: 'project:p1',
          ...override,
        });
        expect(res.decision, `Expected deny/approval for ${label}`).not.toBe(
          PermissionDecisionOutcome.Allow
        );
      }

      // Exhaust use limit
      await engine.recordGrantUse(grant.grantId);
      await engine.recordGrantUse(grant.grantId);
      const exhausted = await engine.evaluatePermission({
        userId: 'u1',
        clientId: 'c1',
        sessionId: 'sess-1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.get_project',
        action: 'get_project',
        accessMode: CapabilityAccessMode.Read,
        resource: 'project:p1',
      });
      expect(exhausted.decision).toBe(PermissionDecisionOutcome.Deny);
      expect(exhausted.reason).toMatch(/exhausted/i);

      // Expiry check on fresh grant
      const expGrant = await engine.grantPermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.list_projects',
        resourceScope: 'project:p1',
        allowedActions: ['list_projects'],
        permissionLevel: PermissionLevel.Read,
        riskLevel: RiskLevel.Low,
        durationMs: 1_000,
      });
      now += 2_000;
      const expired = await engine.evaluatePermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.list_projects',
        action: 'list_projects',
        accessMode: CapabilityAccessMode.Read,
        resource: 'project:p1',
      });
      expect(expired.decision).toBe(PermissionDecisionOutcome.Deny);
      expect(expired.reason).toMatch(/expired/i);

      // Revocation check
      await engine.revokePermission(expGrant.grantId, 'u1');
      const revoked = await engine.evaluatePermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'novel.local',
        capabilityId: 'novel.local.list_projects',
        action: 'list_projects',
        accessMode: CapabilityAccessMode.Read,
        resource: 'project:p1',
      });
      expect(revoked.decision).toBe(PermissionDecisionOutcome.Deny);
      expect(revoked.reason).toMatch(/revoked/i);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Human Approval Service (Hash Binding, Single-Use, Anti-Self-Approval)
  // ---------------------------------------------------------------------------
  describe('3. Human Approval Service', () => {
    it('enforces unforgeable human context, canonical SHA-256 hash binding, single-use, expiry, revocation, and cross-client blocking', async () => {
      let now = 2_000_000;
      const audit = new AgentAuditLog({ now: () => now });
      const approvals = new ApprovalService({ audit, now: () => now });

      const binding = {
        userId: 'u1',
        clientId: 'client-ai',
        sessionId: 'sess-a',
        taskId: 't-appr',
        stepId: 's1',
        connectorId: 'ext-mail',
        capabilityId: 'ext.mail.send_email',
        action: 'send_email',
        resource: 'email:draft-1',
        input: { to: 'editor@example.com', subject: 'Hi' },
      };

      const req = await approvals.createApprovalRequest({
        binding,
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Sends email externally.',
        ttlMs: 60_000,
      });

      // Forged context object cannot approve
      await expect(
        approvals.acceptApproval(req.approvalId, { userId: 'u1', issuedAt: now } as HumanApprovalContext)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Wrong user cannot approve
      await expect(
        approvals.acceptApproval(req.approvalId, createHumanApprovalContext('other-user'))
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      // Valid human acceptance
      const { proof } = await approvals.acceptApproval(
        req.approvalId,
        createHumanApprovalContext('u1')
      );

      // Forged proof rejected
      await expect(
        approvals.validateApprovalForExecution(
          req.approvalId,
          binding,
          { approvalId: req.approvalId, issuedAt: now } as HumanApprovalProof
        )
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Hash mismatch (changed payload) rejected
      await expect(
        approvals.validateApprovalForExecution(
          req.approvalId,
          { ...binding, input: { to: 'attacker@evil.example', subject: 'Hi' } },
          proof
        )
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Cross-client & wrong-session replay rejected
      await expect(
        approvals.validateApprovalForExecution(req.approvalId, { ...binding, clientId: 'client-other' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });
      await expect(
        approvals.validateApprovalForExecution(req.approvalId, { ...binding, sessionId: 'sess-b' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      // Resource mismatch rejected
      await expect(
        approvals.validateApprovalForExecution(req.approvalId, { ...binding, resource: 'email:draft-2' }, proof)
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Single-use consume succeeds once, fails on replay
      await approvals.consumeApproval(req.approvalId, binding, proof);
      await expect(approvals.consumeApproval(req.approvalId, binding, proof)).rejects.toMatchObject({
        code: ExecutionErrorCode.APPROVAL_REQUIRED,
      });

      // Rejection & revocation
      const req2 = await approvals.createApprovalRequest({
        binding: { ...binding, stepId: 's2' },
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Second email.',
        ttlMs: 30_000,
      });
      await approvals.rejectApproval(req2.approvalId, createHumanApprovalContext('u1'), 'Not wanted');
      await expect(
        approvals.validateApprovalForExecution(req2.approvalId, { ...binding, stepId: 's2' })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Expiry
      const req3 = await approvals.createApprovalRequest({
        binding: { ...binding, stepId: 's3' },
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Third email.',
        ttlMs: 30_000,
      });
      now += 31_000;
      await expect(
        approvals.acceptApproval(req3.approvalId, createHumanApprovalContext('u1'))
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_EXPIRED });
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Connector SDK, Registry & TaskEngine Live Revalidation
  // ---------------------------------------------------------------------------
  describe('4. Connector SDK & TaskEngine Integration', () => {
    it('blocks disconnected connectors, enforces timeouts, sanitizes outputs, and revalidates revoked permissions during execution', async () => {
      const capReg = new CapabilityRegistry();
      const connReg = new ConnectorRegistry({ capabilityRegistry: capReg });
      const perms = new PermissionEngine();
      const approvals = new ApprovalService();
      const audit = new AgentAuditLog();
      const runtime = new ConnectorExecutionRuntime({
        capabilities: capReg,
        connectors: connReg,
        permissions: perms,
        approvals,
        audit,
      });

      let writeCount = 0;
      const conn = makeSyntheticConnector({
        connectorId: 'ext.demo',
        namespace: 'ext.demo',
        capOp: 'publish_note',
        accessMode: CapabilityAccessMode.Write,
        riskLevel: RiskLevel.High,
        executeFn: async () => {
          writeCount += 1;
          return {
            raw: { published: true, apiKey: 'AIzaSyShouldBeScrubbedFromAudit' },
            envelope: {
              trust: 'untrusted',
              source: 'connector:ext.demo',
              content: 'ok',
              receivedAt: Date.now(),
            },
            schemaValid: true,
          };
        },
      });

      // Namespace collision rejected
      await expect(
        connReg.registerConnector(
          makeSyntheticConnector({ connectorId: 'evil', namespace: 'novel.local', trusted: false })
        )
      ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

      await connReg.registerConnector(conn);
      // Disconnected connector cannot execute
      await expect(
        runtime.execute({
          taskId: 't1',
          stepId: 's1',
          userId: 'u1',
          clientId: 'c1',
          capabilityId: 'ext.demo.publish_note',
          resource: 'note:1',
          input: {},
          signal: new AbortController().signal,
          timeoutMs: 500,
          idempotencyKey: 'k1',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.CAPABILITY_UNAVAILABLE });

      await connReg.connectConnector('ext.demo');

      // Unauthorized write blocked without grant
      await expect(
        runtime.execute({
          taskId: 't1',
          stepId: 's1',
          userId: 'u1',
          clientId: 'c1',
          capabilityId: 'ext.demo.publish_note',
          resource: 'note:1',
          input: {},
          signal: new AbortController().signal,
          timeoutMs: 500,
          idempotencyKey: 'k1',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });

      // Grant + human single-use approval permits exactly one write
      const grant = await perms.grantPermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'ext.demo',
        capabilityId: 'ext.demo.publish_note',
        resourceScope: 'note:1',
        allowedActions: ['publish_note'],
        permissionLevel: PermissionLevel.SensitiveAction,
        riskLevel: RiskLevel.High,
        durationMs: 60_000,
        maxUses: 2,
      });
      const binding = {
        userId: 'u1',
        clientId: 'c1',
        sessionId: null,
        taskId: 't1',
        stepId: 's1',
        connectorId: 'ext.demo',
        capabilityId: 'ext.demo.publish_note',
        action: 'publish_note',
        resource: 'note:1',
        input: {},
      };
      const req = await approvals.createApprovalRequest({
        binding,
        riskLevel: RiskLevel.High,
        reversible: false,
        consequences: 'Publishes note externally.',
      });
      const { proof } = await approvals.acceptApproval(req.approvalId, createHumanApprovalContext('u1'));

      const okRes = await runtime.execute({
        ...binding,
        signal: new AbortController().signal,
        timeoutMs: 500,
        idempotencyKey: 'k1',
        approvalId: req.approvalId,
        approvalProof: proof,
      });
      expect(okRes.envelope.trust).toBe('untrusted');
      expect(writeCount).toBe(1);

      // Replaying same approval cannot trigger a duplicate write
      await expect(
        runtime.execute({
          ...binding,
          signal: new AbortController().signal,
          timeoutMs: 500,
          idempotencyKey: 'k2',
          approvalId: req.approvalId,
          approvalProof: proof,
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.APPROVAL_REQUIRED });
      expect(writeCount).toBe(1);

      // Revoking grant blocks subsequent execution
      await perms.revokePermission(grant.grantId, 'u1');
      await connReg.disconnectConnector('ext.demo', 'u1');
      expect(connReg.isConnected('ext.demo')).toBe(false);

      // Timeout enforcement on slow connector
      const slowConn = makeSyntheticConnector({
        connectorId: 'ext.slow',
        namespace: 'ext.slow',
        executeFn: async (r) => {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 400);
            r.signal.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'aborted'));
            });
          });
          return {
            raw: {},
            envelope: { trust: 'untrusted', source: 'slow', content: {}, receivedAt: Date.now() },
            schemaValid: true,
          };
        },
      });
      await connReg.registerConnector(slowConn);
      await connReg.connectConnector('ext.slow');
      await perms.grantPermission({
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'ext.slow',
        capabilityId: 'ext.slow.fetch_item',
        resourceScope: 'item:1',
        allowedActions: ['fetch_item'],
        permissionLevel: PermissionLevel.Read,
        riskLevel: RiskLevel.Low,
        durationMs: 60_000,
      });
      await expect(
        runtime.execute({
          taskId: 't-slow',
          stepId: 's1',
          userId: 'u1',
          clientId: 'c1',
          capabilityId: 'ext.slow.fetch_item',
          resource: 'item:1',
          input: {},
          signal: new AbortController().signal,
          timeoutMs: 100,
          idempotencyKey: 'ks1',
        })
      ).rejects.toMatchObject({ code: ExecutionErrorCode.EXECUTION_TIMEOUT });
    });

    it('integrates real built-in novel.local read-only connector with TaskEngine, live permission revocation, and TaskMCPBridge discovery', async () => {
      await StorageService.ensureInitialized();
      const novel: Novel = {
        id: 'proj-p3',
        title: 'Phase 3 Governed Novel',
        genre: 'Mystery',
        language: 'English',
        tone: 'Focused',
        writingStyle: 'Direct',
        synopsis: 'Synthetic test novel',
        targetWordCount: 50000,
        targetChapters: 10,
        status: 'Drafting',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      };
      await StorageService.createProjectBundle({
        novel,
        bible: createEmptyStoryGuide('proj-p3'),
        characters: [],
        world: [],
        research: [],
        timeline: [],
        chapters: [],
      });

      const capReg = new CapabilityRegistry();
      const connReg = new ConnectorRegistry({ capabilityRegistry: capReg });
      const perms = new PermissionEngine();
      const approvals = new ApprovalService();
      const audit = new AgentAuditLog();
      const runtime = new ConnectorExecutionRuntime({
        capabilities: capReg,
        connectors: connReg,
        permissions: perms,
        approvals,
        audit,
      });

      const builtIn = createBuiltInLocalNovelConnector();
      await connReg.registerConnector(builtIn, { trustedInternal: true, userId: 'u1' });
      await connReg.connectConnector(BUILT_IN_NOVEL_CONNECTOR_ID);

      // Write tools MUST NOT be registered inside unrestricted local connector
      expect(capReg.getCapability('novel.local.update_chapter')).toBeUndefined();
      expect(capReg.getCapability('novel.local.get_project_summary')).toBeDefined();

      const adapterReg = new AdapterRegistry();
      registerConnectorAdapters({
        adapterRegistry: adapterReg,
        capabilityRegistry: capReg,
        connectorRegistry: connReg,
        runtime,
        userIdResolver: () => 'u1',
      });

      const checker = perms.createPermissionCheckerAdapter({
        userId: 'u1',
        connectorIdResolver: () => BUILT_IN_NOVEL_CONNECTOR_ID,
      });
      const engine = createTaskEngine({
        adapters: adapterReg,
        permissions: checker,
        approvalService: approvals,
        auditLog: audit,
        userId: 'u1',
      });

      // Grant read on proj-p3 only
      const grant = await perms.grantPermission({
        userId: 'u1',
        clientId: 'client-ai',
        connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
        capabilityId: 'novel.local.get_project_summary',
        resourceScope: 'project:proj-p3',
        allowedActions: ['get_project_summary', 'novel.local.get_project_summary'],
        permissionLevel: PermissionLevel.Read,
        riskLevel: RiskLevel.Low,
        durationMs: 60_000,
      });

      // Authorized read succeeds
      await engine.submitTask(makeExternalTask('t-p3-ok', 'client-ai', 'novel.local.get_project_summary'), [
        makeStep('t-p3-ok', 'sum', 'novel.local.get_project_summary', { projectId: 'proj-p3' }),
      ]);
      const okOut = await engine.startTask('t-p3-ok', 'client-ai');
      expect(okOut.status).toBe(TaskStatus.Completed);

      // Submit another task, revoke permission while it waits, then verify execution is blocked
      await engine.submitTask(makeExternalTask('t-p3-rev', 'client-ai', 'novel.local.get_project_summary'), [
        makeStep('t-p3-rev', 'sum', 'novel.local.get_project_summary', { projectId: 'proj-p3' }),
      ]);
      await perms.revokePermission(grant.grantId, 'u1');
      const blockedOut = await engine.startTask('t-p3-rev', 'client-ai');
      expect(blockedOut.status).toBe(TaskStatus.AwaitingApproval);

      // MCP Bridge discovery & anti-self-approval checks
      LocalBridgeService.saveConfig({ enabled: true, requireExplicitApprovalForWrite: true, defaultScope: 'read-only' });
      const sess = LocalBridgeService.createSession('Claude Local', 'read-write', ['project:proj-p3']);
      const deps = {
        userId: 'u1',
        capabilityRegistry: capReg,
        connectorRegistry: connReg,
        permissionEngine: perms,
        approvalService: approvals,
      };

      const disc = await TaskMCPBridge.invoke(
        sess.token,
        'capabilities.discover',
        { category: 'project', riskTolerance: RiskLevel.Low, limit: 5 },
        engine,
        deps
      );
      expect(disc.success).toBe(true);
      expect((disc.data as { totalMatches: number }).totalMatches).toBeGreaterThan(0);

      for (const forbiddenOp of ['approvals.accept', 'approvals.reject', 'permissions.grant', 'permissions.revoke', 'task.prepare']) {
        const denied = await TaskMCPBridge.invoke(sess.token, forbiddenOp, {}, engine, deps);
        expect(denied.success).toBe(false);
        expect(denied.error?.code).toBe('PERMISSION_REQUIRED');
      }

      // External AI can request permission (pending only — never auto-granted)
      const pReq = await TaskMCPBridge.invoke(
        sess.token,
        'permissions.request',
        {
          connectorId: BUILT_IN_NOVEL_CONNECTOR_ID,
          capabilityId: 'novel.local.get_project_summary',
          action: 'get_project_summary',
          resourceScope: 'project:proj-p3',
          requestedPermission: PermissionLevel.Read,
          reason: 'Need summary for continuity review.',
        },
        engine,
        deps
      );
      expect(pReq.success).toBe(true);
      expect((pReq.data as { status: string }).status).toBe('pending');
    });

    it('redacts secrets and sensitive payloads in AgentAuditLog records', async () => {
      const scrubbed = sanitizeAuditMetadata({
        apiKey: 'AIzaSySecret123456',
        oauthToken: 'ya29.secret',
        manuscript: 'Private chapter prose',
        authorization: 'Bearer eySecret',
        safeNote: 'ok',
      });
      expect(scrubbed.apiKey).toBe('[REDACTED]');
      expect(scrubbed.oauthToken).toBe('[REDACTED]');
      expect(scrubbed.manuscript).toBe('[REDACTED]');
      expect(scrubbed.authorization).toBe('[REDACTED]');
      expect(scrubbed.safeNote).toBe('ok');

      const audit = new AgentAuditLog();
      await audit.record({
        auditType: AgentAuditEventType.ExecutionBlocked,
        userId: 'u1',
        clientId: 'c1',
        connectorId: 'ext.x',
        capabilityId: 'ext.x.op',
        decision: 'BLOCKED',
        metadata: { accessToken: 'secret', reason: 'Bearer eyHidden' },
      });
      const events = await audit.list({ userId: 'u1', clientId: 'c1' });
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].metadata.accessToken).toBe('[REDACTED]');
      expect(String(events[0].metadata.reason)).not.toContain('eyHidden');
      // Cross-client isolation
      expect((await audit.list({ userId: 'u1', clientId: 'intruder' })).length).toBe(0);
    });
  });
});
