import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentAuditLog } from '../services/agent/agentAuditLog';
import { ApprovalService, createHumanApprovalContext } from '../services/agent/approvalService';
import { CapabilityRegistry } from '../services/agent/capabilityRegistry';
import { ConnectorRegistry } from '../services/agent/connectorRegistry';
import { ConnectorExecutionRuntime } from '../services/agent/connectorSdk';
import { PermissionTier, RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionEngine } from '../services/agent/permissionEngine';
import { LocalBridgeService } from '../services/mcp/localBridge';
import { TaskMCPBridge } from '../services/mcp/taskMcpBridge';
import {
  clearCloudflareSessionToken,
  createCloudflareConnector,
  setCloudflareSessionToken,
} from '../services/connectors/cloudflare/cloudflareConnector';
import {
  clearSelectedLocalFiles,
  createLocalFileConnector,
  registerSelectedLocalFile,
} from '../services/connectors/files/fileConnector';
import {
  clearGitHubSessionToken,
  createGitHubConnector,
  setGitHubSessionToken,
} from '../services/connectors/github/githubConnector';
import { registerOpenApiConnectorFromJson } from '../services/connectors/phase4Registry';
import { createWebsiteAuditConnector } from '../services/connectors/website/websiteConnector';

const memStorage = new Map<string, string>();
if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.setItem !== 'function') {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStorage.set(k, String(v));
      },
      removeItem: (k: string) => {
        memStorage.delete(k);
      },
      clear: () => {
        memStorage.clear();
      },
    },
  });
}

describe('Phase 4 — Universal Connectors End-to-End Flow (mocked external fetch)', () => {
  beforeEach(() => {
    memStorage.clear();
    clearGitHubSessionToken();
    clearCloudflareSessionToken();
    clearSelectedLocalFiles();
    LocalBridgeService.saveConfig({
      enabled: true,
      requireExplicitApprovalForWrite: true,
      defaultScope: 'read-write',
    });
  });

  it('runs discovery -> permission fail-closed -> approval required -> rejection -> approved single-use execution -> replay blocked -> client isolation -> audit', async () => {
    const audit = new AgentAuditLog();
    const capabilities = new CapabilityRegistry();
    const connectors = new ConnectorRegistry({ capabilityRegistry: capabilities, audit });
    const permissions = new PermissionEngine({ audit });
    const approvals = new ApprovalService({ audit });
    const runtime = new ConnectorExecutionRuntime({
      capabilities,
      connectors,
      permissions,
      approvals,
      audit,
    });

    const ghToken = 'ghp_endToEndSecretTokenValue999';
    const ghFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'owner', id: 1, html_url: 'https://github.com/owner' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (init?.method === 'POST' && url.includes('/issues')) {
        return new Response(
          JSON.stringify({ number: 42, title: 'Phase 4 Issue', html_url: 'https://github.com/tmjain13/Novel-agent-/issues/42' }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const cfFetch = async () =>
      new Response(JSON.stringify({ success: true, result: { id: 'cf1', status: 'active' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const webFetch = async () =>
      new Response('<!doctype html><html lang="en"><head><title>Example Safe Page</title><meta name="description" content="desc" /><meta name="viewport" content="width=device-width" /><link rel="canonical" href="https://example.com/" /></head><body><h1>Hello</h1></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'x-content-type-options': 'nosniff' },
      });

    await connectors.registerConnector(
      createGitHubConnector({ allowedRepos: ['tmjain13/Novel-agent-'], fetchImpl: ghFetch as typeof fetch }),
      { userId: 'user_a' }
    );
    await connectors.registerConnector(
      createCloudflareConnector({ fetchImpl: cfFetch as typeof fetch }),
      { userId: 'user_a' }
    );
    await connectors.registerConnector(createLocalFileConnector(), { userId: 'user_a' });
    await connectors.registerConnector(
      createWebsiteAuditConnector({ allowlistHosts: ['example.com'], fetchImpl: webFetch as typeof fetch }),
      { userId: 'user_a' }
    );
    await registerOpenApiConnectorFromJson({
      rawSpecJson: JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Sample API', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        paths: { '/ping': { get: { operationId: 'ping', summary: 'Ping' } } },
      }),
      registry: connectors,
      userId: 'user_a',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });

    setGitHubSessionToken(ghToken);
    setCloudflareSessionToken('cf_e2eToken123456');
    await connectors.connectConnector('github.rest');
    await connectors.connectConnector('cloudflare.rest');
    await connectors.connectConnector('files.local');
    await connectors.connectConnector('website.audit');
    await connectors.connectConnector('openapi.rest.sample_api');

    const sessA = LocalBridgeService.createSession('Client A', 'read-write');
    const sessB = LocalBridgeService.createSession('Client B', 'read-write');
    const tokenA = sessA.token;
    const tokenB = sessB.token;

    const deps = {
      userId: 'user_a',
      capabilityRegistry: capabilities,
      connectorRegistry: connectors,
      permissionEngine: permissions,
      approvalService: approvals,
      executionRuntime: runtime,
    };

    // 1. Progressive discovery finds Phase 4 connectors
    const disc = await TaskMCPBridge.invoke(tokenA, 'capabilities.discover', { category: 'github' }, undefined, deps);
    expect(disc.success).toBe(true);
    expect((disc.data as { capabilities: unknown[] }).capabilities.length).toBeGreaterThan(0);

    // 2. Credential leak rejected on connectors.connect_request
    const badReq = await TaskMCPBridge.invoke(
      tokenA,
      'connectors.connect_request',
      { connectorId: 'github.rest', reason: 'connect', token: ghToken },
      undefined,
      deps
    );
    expect(badReq.success).toBe(false);

    // 3. Self-approval still forbidden
    const selfAppr = await TaskMCPBridge.invoke(tokenA, 'approvals.accept', { approvalId: 'fake' }, undefined, deps);
    expect(selfAppr.success).toBe(false);
    expect(selfAppr.error?.code).toBe('PERMISSION_REQUIRED');

    // 4. Local file read fails closed without grant
    const sampleFile = await registerSelectedLocalFile({
      name: 'note.txt',
      bytes: new TextEncoder().encode('Hello Phase 4'),
    });
    const deniedFile = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      { capabilityId: 'files.local.inspect_file', resource: `file:${sampleFile.fileId}`, input: { fileId: sampleFile.fileId } },
      undefined,
      deps
    );
    expect(deniedFile.success).toBe(false);
    expect(deniedFile.error?.code).toBe('PERMISSION_REQUIRED');

    // 5. Grant read permission ONLY to Client A -> Client A succeeds, Client B stays blocked!
    await permissions.grantPermission({
      userId: 'user_a',
      clientId: sessA.clientId,
      connectorId: 'files.local',
      capabilityId: 'files.local.inspect_file',
      resourceScope: 'file:*',
      allowedActions: ['inspect_file'],
      permissionLevel: PermissionTier.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 10 * 60_000,
    });
    const okFile = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      { capabilityId: 'files.local.inspect_file', resource: `file:${sampleFile.fileId}`, input: { fileId: sampleFile.fileId } },
      undefined,
      deps
    );
    expect(okFile.success).toBe(true);
    expect((okFile.data as { verificationRef: { outcome: string } }).verificationRef.outcome).toBe(
      VerificationStatus.Completed
    );

    const crossClientDenied = await TaskMCPBridge.invoke(
      tokenB,
      'connector.execute',
      { capabilityId: 'files.local.inspect_file', resource: `file:${sampleFile.fileId}`, input: { fileId: sampleFile.fileId } },
      undefined,
      deps
    );
    expect(crossClientDenied.success).toBe(false);
    expect(crossClientDenied.error?.code).toBe('PERMISSION_REQUIRED');

    // 6. High-risk GitHub write requires human approval -> rejected -> approved single-use -> replay blocked!
    const writeInput = { owner: 'tmjain13', repo: 'Novel-agent-', title: 'Phase 4 Issue', body: 'Test body' };
    await permissions.grantPermission({
      userId: 'user_a',
      clientId: sessA.clientId,
      connectorId: 'github.rest',
      capabilityId: 'github.repo.create_issue',
      resourceScope: 'repo:tmjain13/Novel-agent-',
      allowedActions: ['create_issue'],
      permissionLevel: PermissionTier.SensitiveAction,
      riskLevel: RiskLevel.High,
      durationMs: 10 * 60_000,
    });

    const missingAppr = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      {
        taskId: 't_gh',
        stepId: 's_gh',
        capabilityId: 'github.repo.create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
      },
      undefined,
      deps
    );
    expect(missingAppr.success).toBe(false);
    expect(missingAppr.error?.code).toBe(ExecutionErrorCode.APPROVAL_REQUIRED);

    const humanCtx = createHumanApprovalContext('user_a');
    const rejReq = await approvals.createApprovalRequest({
      binding: {
        userId: 'user_a',
        clientId: sessA.clientId,
        sessionId: sessA.sessionId,
        taskId: 't_gh',
        stepId: 's_gh_rej',
        connectorId: 'github.rest',
        capabilityId: 'github.repo.create_issue',
        action: 'create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
      },
      riskLevel: RiskLevel.High,
      reversible: false,
      consequences: 'Creates a GitHub issue',
    });
    await approvals.rejectApproval(rejReq.approvalId, humanCtx, 'No thanks');

    const rejectedExec = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      {
        taskId: 't_gh',
        stepId: 's_gh_rej',
        capabilityId: 'github.repo.create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
        approvalId: rejReq.approvalId,
      },
      undefined,
      deps
    );
    expect(rejectedExec.success).toBe(false);

    const okReq = await approvals.createApprovalRequest({
      binding: {
        userId: 'user_a',
        clientId: sessA.clientId,
        sessionId: sessA.sessionId,
        taskId: 't_gh',
        stepId: 's_gh_ok',
        connectorId: 'github.rest',
        capabilityId: 'github.repo.create_issue',
        action: 'create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
      },
      riskLevel: RiskLevel.High,
      reversible: false,
      consequences: 'Creates a GitHub issue',
    });
    await approvals.acceptApproval(okReq.approvalId, humanCtx);

    const okWrite = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      {
        taskId: 't_gh',
        stepId: 's_gh_ok',
        capabilityId: 'github.repo.create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
        approvalId: okReq.approvalId,
      },
      undefined,
      deps
    );
    expect(okWrite.success).toBe(true);

    // Replay same single-use approval -> MUST fail
    const replay = await TaskMCPBridge.invoke(
      tokenA,
      'connector.execute',
      {
        taskId: 't_gh',
        stepId: 's_gh_ok',
        capabilityId: 'github.repo.create_issue',
        resource: 'repo:tmjain13/Novel-agent-',
        input: writeInput,
        approvalId: okReq.approvalId,
      },
      undefined,
      deps
    );
    expect(replay.success).toBe(false);
    expect([ExecutionErrorCode.APPROVAL_REQUIRED, ExecutionErrorCode.PERMISSION_REQUIRED]).toContain(
      replay.error?.code
    );

    // 7. Audit log never contains raw GitHub token
    const events = await audit.list({ userId: 'user_a', limit: 100 });
    expect(events.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(events)).not.toContain(ghToken);

    // 8. Disconnect clears session
    const discResp = await TaskMCPBridge.invoke(
      tokenA,
      'connectors.disconnect',
      { connectorId: 'github.rest' },
      undefined,
      deps
    );
    expect(discResp.success).toBe(true);
    expect(connectors.isConnected('github.rest')).toBe(false);
  });
});
