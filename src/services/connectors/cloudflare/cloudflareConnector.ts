import {
  ConnectorAuthStatus,
  ConnectorCapabilitySpec,
  ConnectorStatus,
  UniversalConnector,
} from '../../agent/connectorTypes';
import { RiskLevel, VerificationStatus } from '../../agent/contracts';
import { ExecutionError, ExecutionErrorCode } from '../../agent/executionErrors';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
} from '../../agent/permissionTypes';
import { wrapUntrustedToolOutput } from '../../agent/toolSanitizer';
import { RamTokenVault, redactSecret } from '../shared/networkSecurity';
import { CloudflareApiClient } from './cloudflareClient';
import {
  CF_ACCOUNT_ID_SCHEMA,
  CF_D1_QUERY_SCHEMA,
  CF_DEPLOY_DRAFT_SCHEMA,
  CF_EMPTY_SCHEMA,
  CF_KV_KEYS_SCHEMA,
  CF_PAGES_DEPLOYMENTS_SCHEMA,
  CF_PAGES_PROJECT_SCHEMA,
  CF_WORKER_SCHEMA,
} from './cloudflareSchemas';
import { CloudflareConnectorConfig } from './cloudflareTypes';

export const CLOUDFLARE_CONNECTOR_ID = 'cloudflare.rest';
export const CLOUDFLARE_NAMESPACE = 'cloudflare.api';

const cfTokenVault = new RamTokenVault();

export function setCloudflareSessionToken(token: string | null): void {
  if (!token) cfTokenVault.delete(CLOUDFLARE_CONNECTOR_ID);
  else cfTokenVault.set(CLOUDFLARE_CONNECTOR_ID, token);
}

export function clearCloudflareSessionToken(): void {
  cfTokenVault.delete(CLOUDFLARE_CONNECTOR_ID);
}

export function hasCloudflareSessionToken(): boolean {
  return cfTokenVault.has(CLOUDFLARE_CONNECTOR_ID);
}

function readSpec(
  op: string,
  name: string,
  description: string,
  inputSchema: ConnectorCapabilitySpec['inputSchema'],
  scopes: string[],
  limitations: string[] = []
): ConnectorCapabilitySpec {
  return {
    id: `${CLOUDFLARE_NAMESPACE}.${op}`,
    name,
    description,
    version: '1.0.0',
    category: 'cloudflare',
    operation: op,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: scopes,
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'cloudflare_api_envelope_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Requires user-owned Cloudflare API token stored in RAM only.', ...limitations],
    tags: ['cloudflare', 'read', op],
  };
}

const CLOUDFLARE_CAPABILITIES: ConnectorCapabilitySpec[] = [
  readSpec('list_accounts', 'List Cloudflare Accounts', 'List accounts accessible to the connected token (allowlist-filtered).', CF_EMPTY_SCHEMA, ['account:read']),
  readSpec('get_account', 'Get Cloudflare Account', 'Inspect metadata for an allowlisted Cloudflare account.', CF_ACCOUNT_ID_SCHEMA, ['account:read']),
  readSpec('list_pages_projects', 'List Pages Projects', 'List Cloudflare Pages projects (e.g., novaka informational reference).', CF_ACCOUNT_ID_SCHEMA, ['pages:read']),
  readSpec('get_pages_project', 'Get Pages Project', 'Inspect a specific Cloudflare Pages project and its latest deployment status.', CF_PAGES_PROJECT_SCHEMA, ['pages:read']),
  readSpec('list_pages_deployments', 'List Pages Deployments', 'List recent deployments for an allowlisted Pages project.', CF_PAGES_DEPLOYMENTS_SCHEMA, ['pages:read']),
  readSpec('list_workers', 'List Cloudflare Workers', 'List Workers scripts in an allowlisted account.', CF_ACCOUNT_ID_SCHEMA, ['workers:read']),
  readSpec('get_worker_metadata', 'Get Worker Metadata', 'Inspect Worker script metadata and binding names without exposing secret values.', CF_WORKER_SCHEMA, ['workers:read'], ['Secret binding values are never exposed.']),
  readSpec('list_d1_databases', 'List D1 Databases', 'List D1 databases visible to the token (allowlist-filtered).', CF_ACCOUNT_ID_SCHEMA, ['d1:read']),
  readSpec('query_d1_readonly', 'Query D1 (Read-Only)', 'Execute a single read-only SELECT, EXPLAIN, or PRAGMA inspection query against an allowlisted D1 database.', CF_D1_QUERY_SCHEMA, ['d1:read'], ['Mutating SQL keywords and multi-statement queries are strictly blocked.']),
  readSpec('list_kv_namespaces', 'List KV Namespaces', 'List Workers KV namespaces in an allowlisted account.', CF_ACCOUNT_ID_SCHEMA, ['kv:read']),
  readSpec('list_kv_keys', 'List KV Keys', 'List bounded KV key names (values are never read).', CF_KV_KEYS_SCHEMA, ['kv:read'], ['Key values and secrets are never fetched.']),
  {
    id: `${CLOUDFLARE_NAMESPACE}.prepare_pages_deployment_draft`,
    name: 'Prepare Pages Deployment Draft',
    description: 'Create a human-reviewable deployment draft record without triggering a production deploy.',
    version: '1.0.0',
    category: 'cloudflare',
    operation: 'prepare_pages_deployment_draft',
    inputSchema: CF_DEPLOY_DRAFT_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.High,
    accessMode: CapabilityAccessMode.Write,
    requiredScopes: ['pages:write'],
    requiresAuthentication: true,
    requiresApproval: true,
    reversible: true,
    idempotent: true,
    supportsCancellation: false,
    timeoutMs: 10_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'cloudflare_draft_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Draft only — never automatically triggers production deployment to novaka.pages.dev.'],
    tags: ['cloudflare', 'pages', 'draft', 'write'],
  },
];

export function createCloudflareConnector(config: CloudflareConnectorConfig = {}): UniversalConnector {
  const client = new CloudflareApiClient(config);
  let connected = false;

  const getToken = () => cfTokenVault.get(CLOUDFLARE_CONNECTOR_ID);

  return {
    connectorId: CLOUDFLARE_CONNECTOR_ID,
    name: 'Cloudflare REST Connector',
    version: '1.0.0',
    provider: 'Cloudflare',
    namespace: CLOUDFLARE_NAMESPACE,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.ExternalService,
    capabilities: CLOUDFLARE_CAPABILITIES,
    limitations: [
      'Requires a user-owned scoped Cloudflare API token held in RAM only.',
      'D1 access is strictly limited to single SELECT/EXPLAIN/read-only PRAGMA queries.',
      'Worker binding secrets and KV values are never exposed.',
      'Production deployment automation is disabled; only human-reviewed drafts are supported.',
    ],
    getAuthenticationStatus() {
      if (!getToken()) return ConnectorAuthStatus.RequiresAuth;
      return connected ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.RequiresAuth;
    },
    async initialize() {},
    async healthCheck() {
      const checkedAt = Date.now();
      const token = getToken();
      if (!token) {
        return {
          connectorId: CLOUDFLARE_CONNECTOR_ID,
          healthy: false,
          status: ConnectorStatus.Disconnected,
          authenticationStatus: ConnectorAuthStatus.RequiresAuth,
          checkedAt,
          message: 'Awaiting user-owned Cloudflare API token (RAM-only).',
        };
      }
      try {
        const verification = await client.verifyToken(token);
        connected = verification.status === 'active';
        return {
          connectorId: CLOUDFLARE_CONNECTOR_ID,
          healthy: connected,
          status: connected ? ConnectorStatus.Connected : ConnectorStatus.Degraded,
          authenticationStatus: connected ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.Expired,
          checkedAt,
          message: connected
            ? `Cloudflare API token verified (${verification.status}).`
            : `Cloudflare API token status: ${verification.status}.`,
          details: { status: verification.status },
        };
      } catch (err) {
        connected = false;
        return {
          connectorId: CLOUDFLARE_CONNECTOR_ID,
          healthy: false,
          status: ConnectorStatus.Error,
          authenticationStatus: ConnectorAuthStatus.Expired,
          checkedAt,
          message: redactSecret(err instanceof Error ? err.message : String(err), token),
        };
      }
    },
    async connect() {
      return this.healthCheck();
    },
    async disconnect() {
      connected = false;
      clearCloudflareSessionToken();
    },
    async execute(req) {
      const token = getToken();
      if (!token || !connected) {
        throw new ExecutionError(
          ExecutionErrorCode.PERMISSION_REQUIRED,
          'Cloudflare connector is not authenticated or connected.',
          { retryable: false }
        );
      }
      const inp = req.input;
      let raw: unknown;
      switch (req.operation) {
        case 'list_accounts':
          raw = { accounts: await client.listAccounts(token, req.signal) };
          break;
        case 'get_account':
          raw = await client.getAccount(token, String(inp.accountId), req.signal);
          break;
        case 'list_pages_projects':
          raw = { projects: await client.listPagesProjects(token, String(inp.accountId), req.signal) };
          break;
        case 'get_pages_project':
          raw = await client.getPagesProject(token, String(inp.accountId), String(inp.projectName), req.signal);
          break;
        case 'list_pages_deployments':
          raw = {
            deployments: await client.listPagesDeployments(
              token,
              String(inp.accountId),
              String(inp.projectName),
              Number(inp.page ?? 1),
              Number(inp.perPage ?? 15),
              req.signal
            ),
          };
          break;
        case 'list_workers':
          raw = { workers: await client.listWorkers(token, String(inp.accountId), req.signal) };
          break;
        case 'get_worker_metadata':
          raw = await client.getWorkerMetadata(token, String(inp.accountId), String(inp.scriptName), req.signal);
          break;
        case 'list_d1_databases':
          raw = { databases: await client.listD1Databases(token, String(inp.accountId), req.signal) };
          break;
        case 'query_d1_readonly':
          raw = await client.queryD1ReadOnly(
            token,
            String(inp.accountId),
            String(inp.databaseId),
            String(inp.sql),
            inp.maxRows !== undefined ? Number(inp.maxRows) : undefined,
            req.signal
          );
          break;
        case 'list_kv_namespaces':
          raw = { namespaces: await client.listKvNamespaces(token, String(inp.accountId), req.signal) };
          break;
        case 'list_kv_keys':
          raw = await client.listKvKeys(
            token,
            String(inp.accountId),
            String(inp.namespaceId),
            {
              prefix: inp.prefix ? String(inp.prefix) : undefined,
              limit: inp.limit !== undefined ? Number(inp.limit) : undefined,
              cursor: inp.cursor ? String(inp.cursor) : undefined,
            },
            req.signal
          );
          break;
        case 'prepare_pages_deployment_draft':
          raw = client.preparePagesDeploymentDraft(
            String(inp.accountId),
            String(inp.projectName),
            String(inp.branch),
            String(inp.summary)
          );
          break;
        default:
          throw new ExecutionError(
            ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
            `Unsupported Cloudflare operation "${req.operation}".`,
            { retryable: false }
          );
      }
      const wrapped = wrapUntrustedToolOutput(`cloudflare:${req.operation}`, raw);
      return { raw, envelope: wrapped.envelope, schemaValid: wrapped.schemaValid };
    },
    async verify(req, result) {
      if (req.operation === 'prepare_pages_deployment_draft') {
        const obj = (result.raw && typeof result.raw === 'object' ? result.raw : {}) as Record<string, unknown>;
        return {
          outcome: obj.productionDeployExecuted === false ? VerificationStatus.Completed : VerificationStatus.Failed,
          method: 'cloudflare_draft_check',
          evidenceRefs: [`connector:${CLOUDFLARE_CONNECTOR_ID}`, 'mode:draft_only'],
          explanation: 'Verified draft prepared without executing a live production deployment.',
        };
      }
      return {
        outcome: result.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
        method: 'cloudflare_api_envelope_check',
        evidenceRefs: [`connector:${CLOUDFLARE_CONNECTOR_ID}`, `op:${req.operation}`],
        explanation: `Cloudflare ${req.operation} returned a validated response envelope.`,
      };
    },
    async dispose() {
      connected = false;
      clearCloudflareSessionToken();
    },
  };
}
