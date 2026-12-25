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
import { GitHubApiClient } from './githubClient';
import {
  GITHUB_CREATE_ISSUE_SCHEMA,
  GITHUB_CREATE_PR_SCHEMA,
  GITHUB_LIST_BRANCHES_SCHEMA,
  GITHUB_LIST_COMMITS_SCHEMA,
  GITHUB_LIST_ISSUES_SCHEMA,
  GITHUB_LIST_REPOS_SCHEMA,
  GITHUB_READ_FILE_SCHEMA,
  GITHUB_REPO_SCHEMA,
  GITHUB_UPDATE_FILE_SCHEMA,
  GITHUB_WORKFLOW_RUNS_SCHEMA,
} from './githubSchemas';
import { GitHubConnectorConfig } from './githubTypes';

export const GITHUB_CONNECTOR_ID = 'github.rest';
export const GITHUB_NAMESPACE = 'github.repo';

const githubTokenVault = new RamTokenVault();

export function setGitHubSessionToken(token: string | null): void {
  if (!token) githubTokenVault.delete(GITHUB_CONNECTOR_ID);
  else githubTokenVault.set(GITHUB_CONNECTOR_ID, token);
}

export function clearGitHubSessionToken(): void {
  githubTokenVault.delete(GITHUB_CONNECTOR_ID);
}

export function hasGitHubSessionToken(): boolean {
  return githubTokenVault.has(GITHUB_CONNECTOR_ID);
}

const GITHUB_CAPABILITIES: ConnectorCapabilitySpec[] = [
  {
    id: 'github.repo.list_repositories',
    name: 'List Authorized Repositories',
    description: 'List GitHub repositories accessible to the connected user-owned token (filtered by allowlist).',
    version: '1.0.0',
    category: 'github',
    operation: 'list_repositories',
    inputSchema: GITHUB_LIST_REPOS_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['metadata:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Requires user-owned GitHub token held in RAM only.'],
    tags: ['github', 'repo', 'read'],
  },
  {
    id: 'github.repo.get_repository',
    name: 'Get Repository Details',
    description: 'Inspect metadata for an allowlisted GitHub repository.',
    version: '1.0.0',
    category: 'github',
    operation: 'get_repository',
    inputSchema: GITHUB_REPO_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['metadata:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Repository must be in allowlist when configured.'],
    tags: ['github', 'repo', 'metadata'],
  },
  {
    id: 'github.repo.list_branches',
    name: 'List Branches',
    description: 'List branches for an allowlisted GitHub repository.',
    version: '1.0.0',
    category: 'github',
    operation: 'list_branches',
    inputSchema: GITHUB_LIST_BRANCHES_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['contents:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: [],
    tags: ['github', 'branches', 'read'],
  },
  {
    id: 'github.repo.list_commits',
    name: 'List Commits',
    description: 'Inspect recent commits in an allowlisted GitHub repository.',
    version: '1.0.0',
    category: 'github',
    operation: 'list_commits',
    inputSchema: GITHUB_LIST_COMMITS_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['contents:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: [],
    tags: ['github', 'commits', 'read'],
  },
  {
    id: 'github.repo.read_file',
    name: 'Read Repository File',
    description: 'Read a file and its current SHA from an allowlisted GitHub repository.',
    version: '1.0.0',
    category: 'github',
    operation: 'read_file',
    inputSchema: GITHUB_READ_FILE_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['contents:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_file_sha_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Maximum 2 MB response; path traversal rejected.'],
    tags: ['github', 'file', 'read'],
  },
  {
    id: 'github.repo.list_issues',
    name: 'List Issues',
    description: 'List issues for an allowlisted GitHub repository.',
    version: '1.0.0',
    category: 'github',
    operation: 'list_issues',
    inputSchema: GITHUB_LIST_ISSUES_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['issues:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: [],
    tags: ['github', 'issues', 'read'],
  },
  {
    id: 'github.repo.list_workflow_runs',
    name: 'List GitHub Actions Runs',
    description: 'Inspect recent GitHub Actions workflow run results (read-only).',
    version: '1.0.0',
    category: 'github',
    operation: 'list_workflow_runs',
    inputSchema: GITHUB_WORKFLOW_RUNS_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.Low,
    accessMode: CapabilityAccessMode.Read,
    requiredScopes: ['actions:read'],
    requiresAuthentication: true,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    supportsCancellation: true,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 2, backoffMs: 500, retryableErrors: ['EXECUTION_TIMEOUT'] },
    verificationMethod: 'github_rest_status_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Read-only inspection; cannot trigger arbitrary workflows without explicit approval.'],
    tags: ['github', 'actions', 'ci', 'read'],
  },
  {
    id: 'github.repo.create_issue',
    name: 'Create GitHub Issue',
    description: 'Create an issue in an allowlisted repository (requires explicit human approval).',
    version: '1.0.0',
    category: 'github',
    operation: 'create_issue',
    inputSchema: GITHUB_CREATE_ISSUE_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.High,
    accessMode: CapabilityAccessMode.Write,
    requiredScopes: ['issues:write'],
    requiresAuthentication: true,
    requiresApproval: true,
    reversible: false,
    idempotent: false,
    supportsCancellation: false,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'github_created_resource_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Single-use human approval required.'],
    tags: ['github', 'issues', 'write'],
  },
  {
    id: 'github.repo.update_file',
    name: 'Update Repository File (SHA-Verified)',
    description: 'Commit a file update on a non-main branch using expectedSha conflict protection (requires human approval).',
    version: '1.0.0',
    category: 'github',
    operation: 'update_file',
    inputSchema: GITHUB_UPDATE_FILE_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.High,
    accessMode: CapabilityAccessMode.Write,
    requiredScopes: ['contents:write'],
    requiresAuthentication: true,
    requiresApproval: true,
    reversible: true,
    idempotent: false,
    supportsCancellation: false,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'github_commit_sha_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Requires expectedSha; direct writes to main/master are blocked by default.'],
    tags: ['github', 'code', 'write'],
  },
  {
    id: 'github.repo.create_pull_request',
    name: 'Create Pull Request',
    description: 'Open a Pull Request in an allowlisted repository (requires explicit human approval).',
    version: '1.0.0',
    category: 'github',
    operation: 'create_pull_request',
    inputSchema: GITHUB_CREATE_PR_SCHEMA,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: RiskLevel.High,
    accessMode: CapabilityAccessMode.Write,
    requiredScopes: ['pull_requests:write'],
    requiresAuthentication: true,
    requiresApproval: true,
    reversible: false,
    idempotent: false,
    supportsCancellation: false,
    timeoutMs: 15_000,
    retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
    verificationMethod: 'github_created_resource_check',
    availability: CapabilityAvailability.RequiresAuthentication,
    limitations: ['Never auto-merges; single-use human approval required.'],
    tags: ['github', 'pr', 'write'],
  },
];

export function createGitHubConnector(config: GitHubConnectorConfig): UniversalConnector {
  const client = new GitHubApiClient(config);
  let connected = false;
  let connectedLogin: string | null = null;

  const getToken = () => githubTokenVault.get(GITHUB_CONNECTOR_ID);

  return {
    connectorId: GITHUB_CONNECTOR_ID,
    name: 'GitHub REST Connector',
    version: '1.0.0',
    provider: 'GitHub',
    namespace: GITHUB_NAMESPACE,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.ExternalService,
    capabilities: GITHUB_CAPABILITIES,
    limitations: [
      'Requires a user-owned fine-grained PAT or GitHub App installation token stored in RAM only.',
      'Direct commits to main/master are blocked by default.',
      'All write operations require single-use human approval and expectedSha where applicable.',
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
          connectorId: GITHUB_CONNECTOR_ID,
          healthy: false,
          status: ConnectorStatus.Disconnected,
          authenticationStatus: ConnectorAuthStatus.RequiresAuth,
          checkedAt,
          message: 'Awaiting user-owned GitHub token (RAM-only).',
        };
      }
      try {
        const user = await client.getAuthenticatedUser(token);
        connected = true;
        connectedLogin = user.login;
        return {
          connectorId: GITHUB_CONNECTOR_ID,
          healthy: true,
          status: ConnectorStatus.Connected,
          authenticationStatus: ConnectorAuthStatus.Connected,
          checkedAt,
          message: `Authenticated as @${user.login}.`,
          details: { login: user.login },
        };
      } catch (err) {
        connected = false;
        return {
          connectorId: GITHUB_CONNECTOR_ID,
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
      connectedLogin = null;
      clearGitHubSessionToken();
    },
    async execute(req) {
      const token = getToken();
      if (!token || !connected) {
        throw new ExecutionError(
          ExecutionErrorCode.PERMISSION_REQUIRED,
          'GitHub connector is not authenticated or connected.',
          { retryable: false }
        );
      }
      const inp = req.input;
      let raw: unknown;
      switch (req.operation) {
        case 'list_repositories':
          raw = { repositories: await client.listRepos(token, Number(inp.page ?? 1), Number(inp.perPage ?? 30), req.signal) };
          break;
        case 'get_repository':
          raw = await client.getRepo(token, String(inp.owner), String(inp.repo), req.signal);
          break;
        case 'list_branches':
          raw = { branches: await client.listBranches(token, String(inp.owner), String(inp.repo), Number(inp.page ?? 1), Number(inp.perPage ?? 30), req.signal) };
          break;
        case 'list_commits':
          raw = { commits: await client.listCommits(token, String(inp.owner), String(inp.repo), inp.sha ? String(inp.sha) : undefined, Number(inp.perPage ?? 20), req.signal) };
          break;
        case 'read_file':
          raw = await client.readFile(token, String(inp.owner), String(inp.repo), String(inp.path), inp.ref ? String(inp.ref) : undefined, req.signal);
          break;
        case 'list_issues':
          raw = { issues: await client.listIssues(token, String(inp.owner), String(inp.repo), String(inp.state ?? 'open'), Number(inp.page ?? 1), Number(inp.perPage ?? 30), req.signal) };
          break;
        case 'list_workflow_runs':
          raw = { runs: await client.listWorkflowRuns(token, String(inp.owner), String(inp.repo), Number(inp.perPage ?? 15), req.signal) };
          break;
        case 'create_issue':
          raw = await client.createIssue(token, String(inp.owner), String(inp.repo), String(inp.title), inp.body ? String(inp.body) : undefined, req.signal);
          break;
        case 'update_file':
          raw = await client.updateFile(
            token,
            {
              owner: String(inp.owner),
              repo: String(inp.repo),
              path: String(inp.path),
              message: String(inp.message),
              content: String(inp.content),
              branch: String(inp.branch),
              expectedSha: String(inp.expectedSha),
            },
            req.signal
          );
          break;
        case 'create_pull_request':
          raw = await client.createPullRequest(
            token,
            {
              owner: String(inp.owner),
              repo: String(inp.repo),
              title: String(inp.title),
              head: String(inp.head),
              base: String(inp.base),
              body: inp.body ? String(inp.body) : undefined,
            },
            req.signal
          );
          break;
        default:
          throw new ExecutionError(
            ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
            `Unsupported GitHub operation "${req.operation}".`,
            { retryable: false }
          );
      }
      const wrapped = wrapUntrustedToolOutput(`github:${req.operation}`, raw);
      return { raw, envelope: wrapped.envelope, schemaValid: wrapped.schemaValid };
    },
    async verify(req, result) {
      const obj = (result.raw && typeof result.raw === 'object' ? result.raw : {}) as Record<string, unknown>;
      if (req.operation === 'update_file') {
        const commitSha = (obj.commit as Record<string, unknown> | undefined)?.sha;
        return commitSha
          ? {
              outcome: VerificationStatus.Completed,
              method: 'github_commit_sha_check',
              evidenceRefs: [`commit:${String(commitSha)}`, `user:${connectedLogin ?? 'unknown'}`],
              explanation: `Verified GitHub commit SHA ${String(commitSha)}.`,
            }
          : {
              outcome: VerificationStatus.NotVerifiable,
              method: 'github_commit_sha_check',
              evidenceRefs: [],
              explanation: 'GitHub response did not contain a commit SHA.',
            };
      }
      if (req.operation === 'read_file' && typeof obj.sha === 'string') {
        return {
          outcome: VerificationStatus.Completed,
          method: 'github_file_sha_check',
          evidenceRefs: [`blob:${obj.sha}`],
          explanation: `Verified file blob SHA ${obj.sha}.`,
        };
      }
      return {
        outcome: result.schemaValid ? VerificationStatus.Completed : VerificationStatus.PartiallyCompleted,
        method: 'github_rest_status_check',
        evidenceRefs: [`connector:${GITHUB_CONNECTOR_ID}`, `op:${req.operation}`],
        explanation: `GitHub ${req.operation} returned a valid response envelope.`,
      };
    },
    async dispose() {
      connected = false;
      connectedLogin = null;
      clearGitHubSessionToken();
    },
  };
}
