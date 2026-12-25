import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearCloudflareSessionToken,
  CLOUDFLARE_CONNECTOR_ID,
  createCloudflareConnector,
  hasCloudflareSessionToken,
  setCloudflareSessionToken,
} from '../services/connectors/cloudflare/cloudflareConnector';
import { assertReadOnlyD1Sql, CloudflareApiClient } from '../services/connectors/cloudflare/cloudflareClient';
import { PermissionTier, RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionDecisionOutcome, POLICY_VERSION } from '../services/agent/permissionTypes';

const FAKE_CF_TOKEN = 'cf_testSecretBearerToken987654321';

function cfOk(result: unknown, resultInfo?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ success: true, result, errors: [], result_info: resultInfo }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makePermDecision() {
  return {
    decision: PermissionDecisionOutcome.Allow,
    reason: 'test grant',
    matchedGrant: null,
    requiredPermission: PermissionTier.Read,
    requestedCapability: 'cloudflare.api.test',
    riskLevel: RiskLevel.Low,
    expiresAt: Date.now() + 60_000,
    approvalReference: null,
    policyVersion: POLICY_VERSION,
  };
}

describe('Phase 4 — Cloudflare Connector (mocked fetch)', () => {
  beforeEach(() => {
    clearCloudflareSessionToken();
  });

  it('strictly blocks mutating SQL, multi-statements, and comment-obfuscated D1 queries', () => {
    expect(assertReadOnlyD1Sql('SELECT id, name FROM manuscripts LIMIT 10;')).toBe(
      'SELECT id, name FROM manuscripts LIMIT 10'
    );
    expect(assertReadOnlyD1Sql('PRAGMA table_info(manuscripts)')).toBe('PRAGMA table_info(manuscripts)');
    expect(assertReadOnlyD1Sql('EXPLAIN SELECT 1')).toBe('EXPLAIN SELECT 1');

    expect(() => assertReadOnlyD1Sql('DELETE FROM users')).toThrowError();
    expect(() => assertReadOnlyD1Sql('DROP TABLE manuscripts')).toThrowError();
    expect(() => assertReadOnlyD1Sql('SELECT 1; DROP TABLE users')).toThrowError();
    expect(() => assertReadOnlyD1Sql('/* ok */ INSERT INTO t VALUES (1)')).toThrowError();
    expect(() => assertReadOnlyD1Sql('PRAGMA journal_mode = OFF')).toThrowError();
  });

  it('enforces account/project/D1 allowlists and strips worker secret binding values', async () => {
    const fetchMock = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/workers/scripts/mcp-proxy/settings')) {
        return cfOk({
          compatibility_date: '2026-01-01',
          bindings: [
            { name: 'API_KEY', type: 'secret_text', text: 'SUPER_SECRET_MUST_NOT_LEAK' },
            { name: 'KV', type: 'kv_namespace' },
          ],
        });
      }
      if (url.includes('/pages/projects')) {
        return cfOk([
          { name: 'novaka', subdomain: 'novaka.pages.dev', production_branch: 'main', domains: ['novaka.pages.dev'] },
          { name: 'other-site', subdomain: 'other.pages.dev', production_branch: 'main', domains: [] },
        ]);
      }
      return cfOk([]);
    };

    const client = new CloudflareApiClient({
      allowedAccountIds: ['acct_123456'],
      allowedPagesProjects: ['novaka'],
      allowedD1DatabaseIds: ['db_allowed1'],
      fetchImpl: fetchMock as typeof fetch,
    });

    await expect(client.getAccount(FAKE_CF_TOKEN, 'acct_blocked')).rejects.toMatchObject({
      code: ExecutionErrorCode.PERMISSION_REQUIRED,
    });
    await expect(client.queryD1ReadOnly(FAKE_CF_TOKEN, 'acct_123456', 'db_other99', 'SELECT 1')).rejects.toMatchObject({
      code: ExecutionErrorCode.PERMISSION_REQUIRED,
    });

    const projects = await client.listPagesProjects(FAKE_CF_TOKEN, 'acct_123456');
    expect(projects).toHaveLength(1);
    expect(projects[0].name).toBe('novaka');

    const meta = await client.getWorkerMetadata(FAKE_CF_TOKEN, 'acct_123456', 'mcp-proxy');
    expect(JSON.stringify(meta)).not.toContain('SUPER_SECRET_MUST_NOT_LEAK');
    expect(meta.bindings).toEqual([
      { name: 'API_KEY', type: 'secret_text' },
      { name: 'KV', type: 'kv_namespace' },
    ]);
  });

  it('connects with RAM-only token, queries bounded D1 rows, and prepares draft-only Pages deploy', async () => {
    const fetchMock = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/user/tokens/verify')) return cfOk({ id: 'tok_1', status: 'active' });
      if (url.includes('/d1/database/db_allowed1/query')) {
        return cfOk([{ success: true, results: [{ id: 1 }, { id: 2 }, { id: 3 }], meta: {} }]);
      }
      return cfOk([]);
    };

    const conn = createCloudflareConnector({
      allowedAccountIds: ['acct_123456'],
      allowedPagesProjects: ['novaka'],
      allowedD1DatabaseIds: ['db_allowed1'],
      maxD1Rows: 2,
      fetchImpl: fetchMock as typeof fetch,
    });
    expect(conn.connectorId).toBe(CLOUDFLARE_CONNECTOR_ID);

    setCloudflareSessionToken(FAKE_CF_TOKEN);
    expect(hasCloudflareSessionToken()).toBe(true);
    const health = await conn.connect();
    expect(health.healthy).toBe(true);

    const controller = new AbortController();
    const qRes = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'cloudflare.api.query_d1_readonly',
      operation: 'query_d1_readonly',
      resource: 'cf:db_allowed1',
      input: { accountId: 'acct_123456', databaseId: 'db_allowed1', sql: 'SELECT id FROM notes' },
      permissionDecision: makePermDecision(),
      signal: controller.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k1',
    });
    const qData = qRes.raw as { rows: unknown[]; truncated: boolean };
    expect(qData.rows).toHaveLength(2);
    expect(qData.truncated).toBe(true);

    const draftRes = await conn.execute({
      taskId: 't1',
      stepId: 's2',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'cloudflare.api.prepare_pages_deployment_draft',
      operation: 'prepare_pages_deployment_draft',
      resource: 'cf:novaka',
      input: { accountId: 'acct_123456', projectName: 'novaka', branch: 'feat/phase-4', summary: 'Review only' },
      permissionDecision: makePermDecision(),
      signal: controller.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k2',
    });
    expect((draftRes.raw as { productionDeployExecuted: boolean }).productionDeployExecuted).toBe(false);
    const ver = await conn.verify!(
      {
        taskId: 't1',
        stepId: 's2',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'cloudflare.api.prepare_pages_deployment_draft',
        operation: 'prepare_pages_deployment_draft',
        resource: 'cf:novaka',
        input: {},
        permissionDecision: makePermDecision(),
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k2',
      },
      draftRes
    );
    expect(ver.outcome).toBe(VerificationStatus.Completed);

    await conn.disconnect();
    expect(hasCloudflareSessionToken()).toBe(false);
  });

  it('redacts Cloudflare token on 401/403 errors', async () => {
    const client = new CloudflareApiClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ message: `Bad token ${FAKE_CF_TOKEN}` }), { status: 401 })) as typeof fetch,
    });
    await expect(client.verifyToken(FAKE_CF_TOKEN)).rejects.toThrowError(/\[REDACTED\]/);
  });
});
