import {
  ConnectorAuthStatus,
  ConnectorCapabilitySpec,
  ConnectorStatus,
  UniversalConnector,
} from '../../agent/connectorTypes';
import { VerificationStatus } from '../../agent/contracts';
import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
} from '../../agent/permissionTypes';
import { wrapUntrustedToolOutput } from '../../agent/toolSanitizer';
import {
  RamTokenVault,
  redactSecret,
  safeConnectorFetch,
  SlidingWindowRateLimiter,
} from '../shared/networkSecurity';
import { ImportedRestOperation, RestAuthConfig, RestConnectorConfig } from './openApiTypes';
import { assertSafeCustomHeader } from './openApiValidator';

export const OPENAPI_NAMESPACE = 'openapi.ext';

const restSecretVault = new RamTokenVault();

export function setRestConnectorSecret(connectorId: string, secret: string | null): void {
  if (!secret) restSecretVault.delete(connectorId);
  else restSecretVault.set(connectorId, secret);
}

export function clearRestConnectorSecret(connectorId: string): void {
  restSecretVault.delete(connectorId);
}

export function hasRestConnectorSecret(connectorId: string): boolean {
  return restSecretVault.has(connectorId);
}

function buildRequestUrl(
  baseUrl: string,
  op: ImportedRestOperation,
  input: Record<string, unknown>
): string {
  let path = op.pathTemplate;
  const query = new URLSearchParams();

  for (const param of op.parameters) {
    const val = input[param.name];
    if (val === undefined || val === null) continue;
    const str = String(val);
    if (param.location === 'path') {
      const lowered = str.toLowerCase();
      if (
        str === '.' ||
        str.includes('..') ||
        str.includes('/') ||
        str.includes('\\') ||
        str.includes('\0') ||
        lowered.includes('%2e') ||
        lowered.includes('%2f') ||
        lowered.includes('%5c') ||
        lowered.includes('%00')
      ) {
        throw new ExecutionError(
          ExecutionErrorCode.INVALID_TASK,
          `Unsafe path parameter value for "${param.name}".`,
          { retryable: false }
        );
      }
      path = path.replace(`{${param.name}}`, encodeURIComponent(str));
    } else {
      query.set(param.name, str);
    }
  }
  if (/\{[^}]+\}/.test(path)) {
    throw new ExecutionError(
      ExecutionErrorCode.INVALID_TASK,
      `Unresolved path placeholder in "${path}".`,
      { retryable: false }
    );
  }
  const qs = query.toString();
  return `${baseUrl}${path}${qs ? `?${qs}` : ''}`;
}

export function createRestOpenApiConnector(config: RestConnectorConfig): UniversalConnector {
  const { spec } = config;
  const connectorId = `openapi.rest.${spec.specId}`;
  const auth: RestAuthConfig = config.auth ?? { type: 'none' };
  if (auth.type === 'apiKeyHeader') {
    assertSafeCustomHeader(auth.headerName, 'validation');
  }
  const maxRequestBytes = Math.max(1_024, Math.min(config.maxRequestBytes ?? 256_000, 1_000_000));
  const maxResponseBytes = Math.max(1_024, Math.min(config.maxResponseBytes ?? 1_000_000, 2_000_000));
  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute ?? 20, 60_000);
  const opMap = new Map<string, ImportedRestOperation>();
  let connected = false;

  const capabilities: ConnectorCapabilitySpec[] = spec.operations.map((op) => {
    opMap.set(op.operationId, op);
    opMap.set(op.capabilityId, op);
    return {
      id: op.capabilityId,
      name: op.summary,
      description: op.description,
      version: spec.version,
      category: 'openapi',
      operation: op.operationId,
      inputSchema: op.inputSchema,
      outputSchema: { type: 'object', additionalProperties: true },
      riskLevel: op.riskLevel,
      accessMode: op.accessMode,
      requiredScopes: [`openapi:${spec.specId}:${op.accessMode}`],
      requiresAuthentication: auth.type !== 'none',
      requiresApproval: op.requiresApproval,
      reversible: op.reversible,
      idempotent: op.idempotent,
      supportsCancellation: true,
      timeoutMs: 15_000,
      retryPolicy: { maxAttempts: op.idempotent ? 2 : 1, backoffMs: 500, retryableErrors: op.idempotent ? ['EXECUTION_TIMEOUT'] : [] },
      verificationMethod: 'openapi_http_status_check',
      availability: auth.type === 'none' ? CapabilityAvailability.Available : CapabilityAvailability.RequiresAuthentication,
      limitations: [
        `Restricted to approved host "${spec.allowedHost}" over HTTPS.`,
        'Cross-origin credential redirects and private/localhost targets are blocked.',
      ],
      tags: op.tags,
    };
  });

  const getSecret = () => restSecretVault.get(connectorId);

  return {
    connectorId,
    name: `${spec.title} (OpenAPI)`,
    version: spec.version,
    provider: 'OpenAPI / REST',
    namespace: `${OPENAPI_NAMESPACE}.${spec.specId}`,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.ExternalService,
    capabilities,
    limitations: [
      `Allowlisted HTTPS host: ${spec.allowedHost}`,
      'External $ref URLs, non-HTTPS URLs, and cross-origin credential redirects are blocked.',
      'Secrets are held in RAM only and cleared on disconnect or reload.',
    ],
    getAuthenticationStatus() {
      if (auth.type === 'none') return ConnectorAuthStatus.NotRequired;
      return getSecret() ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.RequiresAuth;
    },
    async initialize() {},
    async healthCheck() {
      const hasAuth = auth.type === 'none' || Boolean(getSecret());
      return {
        connectorId,
        healthy: connected && hasAuth,
        status: connected && hasAuth ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
        authenticationStatus: auth.type === 'none' ? ConnectorAuthStatus.NotRequired : hasAuth ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.RequiresAuth,
        checkedAt: Date.now(),
        message: connected && hasAuth
          ? `Ready for HTTPS requests to ${spec.allowedHost}.`
          : auth.type === 'none'
            ? 'Connector is disconnected.'
            : 'Awaiting RAM-only API credential.',
      };
    },
    async connect() {
      if (auth.type !== 'none' && !getSecret()) {
        connected = false;
        return {
          connectorId,
          healthy: false,
          status: ConnectorStatus.Disconnected,
          authenticationStatus: ConnectorAuthStatus.RequiresAuth,
          checkedAt: Date.now(),
          message: 'API credential is required before connecting.',
        };
      }
      connected = true;
      return this.healthCheck();
    },
    async disconnect() {
      connected = false;
      clearRestConnectorSecret(connectorId);
    },
    async execute(req) {
      if (!connected) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          `REST connector "${connectorId}" is disconnected.`,
          { retryable: false }
        );
      }
      const op = opMap.get(req.capabilityId) ?? opMap.get(req.operation);
      if (!op) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          `Unknown REST operation "${req.operation}".`,
          { retryable: false }
        );
      }

      const headers: Record<string, string> = { Accept: 'application/json' };
      const secret = getSecret();
      if (auth.type === 'bearer') {
        if (!secret) {
          throw new ExecutionError(ExecutionErrorCode.PERMISSION_REQUIRED, 'Bearer token missing in RAM vault.', {
            retryable: false,
          });
        }
        headers.Authorization = `Bearer ${secret}`;
      } else if (auth.type === 'apiKeyHeader') {
        if (!secret) {
          throw new ExecutionError(ExecutionErrorCode.PERMISSION_REQUIRED, 'API key missing in RAM vault.', {
            retryable: false,
          });
        }
        assertSafeCustomHeader(auth.headerName, secret);
        headers[auth.headerName] = secret;
      }

      let bodyStr: string | undefined;
      if (req.input.body !== undefined) {
        bodyStr = JSON.stringify(req.input.body);
        const bodyBytes = new TextEncoder().encode(bodyStr).byteLength;
        if (bodyBytes > maxRequestBytes) {
          throw new ExecutionError(
            ExecutionErrorCode.INVALID_TASK,
            `Request body (${bodyBytes} bytes) exceeds limit (${maxRequestBytes} bytes).`,
            { retryable: false }
          );
        }
        headers['Content-Type'] = 'application/json';
      }

      const targetUrl = buildRequestUrl(spec.baseUrl, op, req.input);
      const res = await safeConnectorFetch(targetUrl, {
        method: op.method,
        headers,
        body: bodyStr,
        signal: req.signal,
        timeoutMs: Math.min(req.timeoutMs || 15_000, 15_000),
        maxResponseBytes,
        allowlistHosts: [spec.allowedHost],
        allowCrossOriginRedirect: false,
        secretToRedact: secret,
        rateLimiter,
        rateLimitKey: connectorId,
        fetchImpl: config.fetchImpl,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new ExecutionError(
          res.status === 401
            ? ExecutionErrorCode.PERMISSION_EXPIRED
            : res.status === 403
              ? ExecutionErrorCode.PERMISSION_REQUIRED
              : res.status === 429
                ? ExecutionErrorCode.EXECUTION_TIMEOUT
                : ExecutionErrorCode.INTERNAL_EXECUTION_ERROR,
          `REST API error (${res.status}): ${redactSecret(res.bodyText, secret)}`,
          { retryable: res.status === 429 || res.status >= 500 }
        );
      }

      let parsedBody: unknown = res.bodyText;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        try {
          parsedBody = JSON.parse(res.bodyText);
        } catch {
          parsedBody = res.bodyText;
        }
      }

      const raw = {
        status: res.status,
        url: res.url,
        byteLength: res.byteLength,
        data: parsedBody,
      };
      const wrapped = wrapUntrustedToolOutput(`openapi:${spec.specId}:${op.operationId}`, raw);
      return { raw, envelope: wrapped.envelope, schemaValid: wrapped.schemaValid };
    },
    async verify(req, result) {
      const obj = (result.raw && typeof result.raw === 'object' ? result.raw : {}) as Record<string, unknown>;
      const status = Number(obj.status || 0);
      return {
        outcome: status >= 200 && status < 300 ? VerificationStatus.Completed : VerificationStatus.Failed,
        method: 'openapi_http_status_check',
        evidenceRefs: [`connector:${connectorId}`, `http:${status}`, `op:${req.operation}`],
        explanation: `REST endpoint responded with HTTP ${status}.`,
      };
    },
    async dispose() {
      connected = false;
      clearRestConnectorSecret(connectorId);
    },
  };
}
