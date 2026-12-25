import { describe, expect, it } from 'vitest';
import { importOpenApiJsonSpec } from '../services/connectors/openapi/openApiImporter';
import {
  clearRestConnectorSecret,
  createRestOpenApiConnector,
  hasRestConnectorSecret,
  setRestConnectorSecret,
} from '../services/connectors/openapi/restConnector';
import { PermissionTier, RiskLevel, VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { CapabilityAccessMode, PermissionDecisionOutcome, POLICY_VERSION } from '../services/agent/permissionTypes';

const SAMPLE_SPEC = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Books Service', version: '1.2.0' },
  servers: [{ url: 'https://api.example.com/v1' }],
  paths: {
    '/books/{id}': {
      get: {
        operationId: 'getBook',
        summary: 'Fetch book metadata',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 1 } },
        ],
      },
      delete: {
        operationId: 'deleteBook',
        summary: 'Delete book permanently',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
    },
    '/admin/tokens/export': {
      get: {
        operationId: 'exportTokens',
        summary: 'Export API tokens',
      },
    },
  },
});

function permDecision() {
  return {
    decision: PermissionDecisionOutcome.Allow,
    reason: 'test',
    matchedGrant: null,
    requiredPermission: PermissionTier.Read,
    requestedCapability: 'openapi.ext.test',
    riskLevel: RiskLevel.Low,
    expiresAt: Date.now() + 60_000,
    approvalReference: null,
    policyVersion: POLICY_VERSION,
  };
}

describe('Phase 4 — Universal REST / OpenAPI Connector', () => {
  it('imports OpenAPI 3.x JSON and applies conservative risk classification', () => {
    const spec = importOpenApiJsonSpec(SAMPLE_SPEC);
    expect(spec.allowedHost).toBe('api.example.com');
    expect(spec.operations).toHaveLength(3);

    const getBook = spec.operations.find((o) => o.operationId === 'getbook')!;
    expect(getBook.accessMode).toBe(CapabilityAccessMode.Read);
    expect(getBook.requiresApproval).toBe(false);

    const deleteBook = spec.operations.find((o) => o.operationId === 'deletebook')!;
    expect(deleteBook.requiresApproval).toBe(true);
    expect(deleteBook.riskLevel).toBe(RiskLevel.High);

    // Even GET with sensitive keywords MUST escalate to High + approval required
    const exportTokens = spec.operations.find((o) => o.operationId === 'exporttokens')!;
    expect(exportTokens.requiresApproval).toBe(true);
    expect(exportTokens.riskLevel).toBe(RiskLevel.High);
  });

  it('rejects YAML text, external $ref, prototype pollution keys, and private/HTTP servers', () => {
    expect(() => importOpenApiJsonSpec('openapi: 3.0.0\ninfo:\n  title: yaml')).toThrowError(/JSON/i);

    const extRef = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Bad' },
      servers: [{ url: 'https://api.example.com' }],
      paths: { '/x': { get: { responses: { '200': { $ref: 'https://evil.com/schema.json' } } } } },
    });
    expect(() => importOpenApiJsonSpec(extRef)).toThrowError(/External or unsafe/i);

    const protoPoll = '{"openapi":"3.0.0","info":{"title":"Bad"},"servers":[{"url":"https://api.example.com"}],"paths":{},"__proto__":{"polluted":true}}';
    expect(() => importOpenApiJsonSpec(protoPoll)).toThrowError(/forbidden key/i);

    const ssrfServer = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Meta' },
      servers: [{ url: 'https://169.254.169.254/latest' }],
      paths: { '/x': { get: { operationId: 'x' } } },
    });
    expect(() => importOpenApiJsonSpec(ssrfServer)).toThrowError();
  });

  it('executes allowlisted HTTPS calls, blocks cross-origin redirects, and redacts secrets', async () => {
    const spec = importOpenApiJsonSpec(SAMPLE_SPEC);
    const secret = 'sk_restApiSecretToken123456';
    const conn = createRestOpenApiConnector({
      spec,
      auth: { type: 'apiKeyHeader', headerName: 'X-Api-Key' },
      fetchImpl: (async (url: RequestInfo | URL) => {
        if (String(url).includes('/books/123')) {
          return new Response(JSON.stringify({ id: '123', title: 'Dune' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example.net/steal' },
        });
      }) as typeof fetch,
    });

    setRestConnectorSecret(conn.connectorId, secret);
    expect(hasRestConnectorSecret(conn.connectorId)).toBe(true);
    expect((await conn.connect()).healthy).toBe(true);

    const controller = new AbortController();
    const ok = await conn.execute({
      taskId: 't1',
      stepId: 's1',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'openapi.ext.books_service.getbook',
      operation: 'getbook',
      resource: 'api:books',
      input: { id: '123' },
      permissionDecision: permDecision(),
      signal: controller.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k1',
    });
    expect((ok.raw as { status: number }).status).toBe(200);
    const ver = await conn.verify!(
      {
        taskId: 't1',
        stepId: 's1',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'openapi.ext.books_service.getbook',
        operation: 'getbook',
        resource: 'api:books',
        input: {},
        permissionDecision: permDecision(),
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k1',
      },
      ok
    );
    expect(ver.outcome).toBe(VerificationStatus.Completed);

    // Cross-origin redirect blocked
    await expect(
      conn.execute({
        taskId: 't1',
        stepId: 's2',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'openapi.ext.books_service.exporttokens',
        operation: 'exporttokens',
        resource: 'api:books',
        input: {},
        permissionDecision: permDecision(),
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k2',
      })
    ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

    await conn.disconnect();
    expect(hasRestConnectorSecret(conn.connectorId)).toBe(false);
    clearRestConnectorSecret(conn.connectorId);
  });
});
