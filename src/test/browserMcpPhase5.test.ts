import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VerificationStatus } from '../services/agent/contracts';
import { BrowserCompanionClient } from '../services/connectors/browser/browserCompanionClient';
import {
  BROWSER_COMPANION_CONNECTOR_ID,
  createBrowserCompanionConnector,
} from '../services/connectors/browser/browserConnector';
import { LocalBridgeService } from '../services/mcp/localBridge';
import {
  FORBIDDEN_MCP_OPERATIONS,
  TASK_MCP_OPERATIONS,
  TaskMCPBridge,
} from '../services/mcp/taskMcpBridge';

describe('Phase 5 — Browser MCP Integration & Honest Offline Reporting', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
    LocalBridgeService.saveConfig({ ...LocalBridgeService.getConfig(), enabled: true });
  });

  it('exposes Phase 5 browser tools for read-write sessions and restricts read-only sessions appropriately', () => {
    const rwSession = LocalBridgeService.createSession('client_rw', 'read-write', ['*']);
    const rwOps = TaskMCPBridge.listOperations(rwSession.token);
    expect(rwOps.success).toBe(true);
    for (const op of [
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
    ]) {
      expect(TASK_MCP_OPERATIONS).toContain(op);
      expect(rwOps.data).toContain(op);
    }

    const roSession = LocalBridgeService.createSession('client_ro', 'read-only', ['*']);
    const roOps = TaskMCPBridge.listOperations(roSession.token);
    expect(roOps.success).toBe(true);
    expect(roOps.data).toContain('browser.companion.status');
    expect(roOps.data).toContain('browser.inspect');
    expect(roOps.data).not.toContain('browser.element.click');
    expect(roOps.data).not.toContain('browser.element.fill');
    expect(roOps.data).not.toContain('browser.download.prepare');
  });

  it('blocks forbidden arbitrary browser/system operations over MCP', async () => {
    const session = LocalBridgeService.createSession('client_sec', 'read-write', ['*']);
    for (const forbidden of ['page.evaluate', 'browser.evaluate', 'shell.exec', 'cookies.export', 'storage.dump']) {
      expect(FORBIDDEN_MCP_OPERATIONS.has(forbidden)).toBe(true);
      const res = await TaskMCPBridge.invoke(session.token, forbidden, {});
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe('PERMISSION_REQUIRED');
    }
  });

  it('reports honest offline status and rejects browser execution when companion is offline', async () => {
    const session = LocalBridgeService.createSession('client_off', 'read-write', ['*']);
    const offlineClient = new BrowserCompanionClient({
      port: 47999,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });

    const statusRes = await TaskMCPBridge.invoke(
      session.token,
      'browser.companion.status',
      {},
      undefined,
      { companionClient: offlineClient, userId: 'u_off' }
    );
    expect(statusRes.success).toBe(true);
    expect((statusRes.data as { running: boolean; paired: boolean }).running).toBe(false);
    expect((statusRes.data as { running: boolean; paired: boolean }).paired).toBe(false);

    const execRes = await TaskMCPBridge.invoke(
      session.token,
      'browser.navigate',
      { resource: 'https://example.com', input: { sessionId: 'bsess_1', url: 'https://example.com' } },
      undefined,
      { companionClient: offlineClient, userId: 'u_off' }
    );
    expect(execRes.success).toBe(false);
    expect(execRes.error?.code).toBe('CAPABILITY_UNAVAILABLE');
  });

  it('handles start_request and pair_request safely without auto-starting or accepting secret fields', async () => {
    const session = LocalBridgeService.createSession('client_req', 'read-write', ['*']);
    const client = new BrowserCompanionClient({
      port: 47998,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });

    // Rejects secret injection in request args (strict schema)
    const badStart = await TaskMCPBridge.invoke(
      session.token,
      'browser.companion.start_request',
      { reason: 'Start companion', token: 'leaked_secret' },
      undefined,
      { companionClient: client, userId: 'u_req' }
    );
    expect(badStart.success).toBe(false);
    expect(badStart.error?.code).toBe('INVALID_TASK');

    const badPair = await TaskMCPBridge.invoke(
      session.token,
      'browser.companion.pair_request',
      { reason: 'Pair companion', password: 'secret' },
      undefined,
      { companionClient: client, userId: 'u_req' }
    );
    expect(badPair.success).toBe(false);
    expect(badPair.error?.code).toBe('INVALID_TASK');

    // Valid metadata-only requests succeed with autoStarted: false
    const startRes = await TaskMCPBridge.invoke(
      session.token,
      'browser.companion.start_request',
      { reason: 'Inspect staging site' },
      undefined,
      { companionClient: client, userId: 'u_req' }
    );
    expect(startRes.success).toBe(true);
    expect((startRes.data as { autoStarted: boolean; requiresExplicitUserAction: boolean }).autoStarted).toBe(false);
    expect((startRes.data as { autoStarted: boolean; requiresExplicitUserAction: boolean }).requiresExplicitUserAction).toBe(true);

    const pairRes = await TaskMCPBridge.invoke(
      session.token,
      'browser.companion.pair_request',
      { reason: 'Pair local session' },
      undefined,
      { companionClient: client, userId: 'u_req' }
    );
    expect(pairRes.success).toBe(true);
    expect((pairRes.data as { autoStarted: boolean }).autoStarted).toBe(false);

    expect(client.listPendingRequests('u_req')).toHaveLength(2);
  });

  it('maps companion outcomes truthfully inside connector verify()', async () => {
    const connector = createBrowserCompanionConnector(new BrowserCompanionClient({ port: 47821 }));
    const dummyReq = {
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      sessionId: 'sess1',
      connectorId: BROWSER_COMPANION_CONNECTOR_ID,
      capabilityId: 'browser.companion.navigate',
      operation: 'browser.navigate',
      resource: 'https://example.com',
      input: {},
      permissionDecision: {} as never,
      approvalId: null,
      signal: new AbortController().signal,
      timeoutMs: 1000,
      idempotencyKey: 'k1',
    };

    const cases: Array<[string, VerificationStatus]> = [
      ['completed', VerificationStatus.Completed],
      ['partially_completed', VerificationStatus.PartiallyCompleted],
      ['blocked_by_permission', VerificationStatus.BlockedByPermission],
      ['awaiting_approval', VerificationStatus.BlockedByPermission],
      ['not_verifiable', VerificationStatus.NotVerifiable],
      ['failed', VerificationStatus.Failed],
    ];

    for (const [outcome, expected] of cases) {
      const v = await connector.verify!(dummyReq, {
        raw: { outcome },
        envelope: {} as never,
        schemaValid: true,
      });
      expect(v.outcome).toBe(expected);
    }
  });
});
