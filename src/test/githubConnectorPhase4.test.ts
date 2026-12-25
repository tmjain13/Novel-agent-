import { describe, expect, it, beforeEach } from 'vitest';
import {
  clearGitHubSessionToken,
  createGitHubConnector,
  GITHUB_CONNECTOR_ID,
  hasGitHubSessionToken,
  setGitHubSessionToken,
} from '../services/connectors/github/githubConnector';
import { GitHubApiClient } from '../services/connectors/github/githubClient';
import { ConnectorStatus } from '../services/agent/connectorTypes';
import { VerificationStatus } from '../services/agent/contracts';
import { ExecutionErrorCode } from '../services/agent/executionErrors';
import { PermissionDecisionOutcome, POLICY_VERSION } from '../services/agent/permissionTypes';
import { PermissionTier, RiskLevel } from '../services/agent/contracts';

const FAKE_TOKEN = 'ghp_testSecretTokenValue1234567890';

function makePermDecision() {
  return {
    decision: PermissionDecisionOutcome.Allow,
    reason: 'test grant',
    matchedGrant: null,
    requiredPermission: PermissionTier.Read,
    requestedCapability: 'github.repo.test',
    riskLevel: RiskLevel.Low,
    expiresAt: Date.now() + 60_000,
    approvalReference: null,
    policyVersion: POLICY_VERSION,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Phase 4 — GitHub Connector (mocked fetch)', () => {
  beforeEach(() => {
    clearGitHubSessionToken();
  });

  it('requires RAM-only token to connect and clears it cleanly on disconnect', async () => {
    const fetchMock = async () => jsonResponse({ login: 'octocat', id: 1, html_url: 'https://github.com/octocat' });
    const conn = createGitHubConnector({ allowedRepos: ['tmjain13/Novel-agent-'], fetchImpl: fetchMock as typeof fetch });

    const disconnected = await conn.healthCheck();
    expect(disconnected.healthy).toBe(false);
    expect(disconnected.status).toBe(ConnectorStatus.Disconnected);
    expect(hasGitHubSessionToken()).toBe(false);

    setGitHubSessionToken(FAKE_TOKEN);
    expect(hasGitHubSessionToken()).toBe(true);

    const connected = await conn.connect();
    expect(connected.healthy).toBe(true);
    expect(connected.message).toContain('@octocat');

    await conn.disconnect();
    expect(hasGitHubSessionToken()).toBe(false);
  });

  it('lists authorized repos filtered by allowlist and uses conditional ETag cache', async () => {
    let calls = 0;
    const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls++;
      if (url.endsWith('/user')) {
        return jsonResponse({ login: 'owner', id: 7, html_url: 'https://github.com/owner' });
      }
      if (url.includes('/user/repos')) {
        const hdrs = (init?.headers || {}) as Record<string, string>;
        if (hdrs['If-None-Match'] === '"etag-repos-1"') {
          return new Response(null, { status: 304 });
        }
        return jsonResponse(
          [
            {
              full_name: 'tmjain13/Novel-agent-',
              owner: { login: 'tmjain13' },
              name: 'Novel-agent-',
              private: false,
              default_branch: 'main',
              description: 'Allowed repo',
              html_url: 'https://github.com/tmjain13/Novel-agent-',
              updated_at: '2026-12-24T00:00:00Z',
            },
            {
              full_name: 'other/secret-repo',
              owner: { login: 'other' },
              name: 'secret-repo',
              private: true,
              default_branch: 'main',
              description: 'Must be filtered out',
              html_url: 'https://github.com/other/secret-repo',
              updated_at: '2026-12-24T00:00:00Z',
            },
          ],
          200,
          { etag: '"etag-repos-1"' }
        );
      }
      return jsonResponse({}, 404);
    };

    const client = new GitHubApiClient({ allowedRepos: ['tmjain13/Novel-agent-'], fetchImpl: fetchMock as typeof fetch });
    const first = await client.listRepos(FAKE_TOKEN, 1, 30);
    expect(first).toHaveLength(1);
    expect(first[0].fullName).toBe('tmjain13/Novel-agent-');

    const second = await client.listRepos(FAKE_TOKEN, 1, 30);
    expect(second).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('blocks unauthorized repository access and path traversal', async () => {
    const fetchMock = async () => jsonResponse({});
    const client = new GitHubApiClient({ allowedRepos: ['tmjain13/Novel-agent-'], fetchImpl: fetchMock as typeof fetch });

    await expect(client.getRepo(FAKE_TOKEN, 'attacker', 'evil-repo')).rejects.toMatchObject({
      code: ExecutionErrorCode.PERMISSION_REQUIRED,
    });
    await expect(client.readFile(FAKE_TOKEN, 'tmjain13', 'Novel-agent-', '../../etc/passwd')).rejects.toMatchObject({
      code: ExecutionErrorCode.INVALID_TASK,
    });
    await expect(client.readFile(FAKE_TOKEN, 'tmjain13', 'Novel-agent-', 'src/%2e%2e/secret.ts')).rejects.toMatchObject({
      code: ExecutionErrorCode.INVALID_TASK,
    });
  });

  it('blocks direct writes to main/master by default and verifies commit SHA on feature branch', async () => {
    const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/user')) return jsonResponse({ login: 'owner', id: 1, html_url: 'https://github.com/owner' });
      if (init?.method === 'PUT') {
        return jsonResponse({
          content: { path: 'docs/note.md', sha: 'newblobsha1234' },
          commit: { sha: 'commitsha999999' },
        });
      }
      return jsonResponse({}, 404);
    };

    const conn = createGitHubConnector({
      allowedRepos: ['tmjain13/Novel-agent-'],
      blockDirectMainWrites: true,
      fetchImpl: fetchMock as typeof fetch,
    });
    setGitHubSessionToken(FAKE_TOKEN);
    await conn.connect();

    const controller = new AbortController();
    await expect(
      conn.execute({
        taskId: 't1',
        stepId: 's1',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'github.repo.update_file',
        operation: 'update_file',
        resource: 'repo:tmjain13/Novel-agent-',
        input: {
          owner: 'tmjain13',
          repo: 'Novel-agent-',
          path: 'docs/note.md',
          message: 'bad direct push',
          content: 'hello',
          branch: 'main',
          expectedSha: '0123456789abcdef',
        },
        permissionDecision: makePermDecision(),
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k1',
      })
    ).rejects.toMatchObject({ code: ExecutionErrorCode.PERMISSION_REQUIRED });

    const okRes = await conn.execute({
      taskId: 't1',
      stepId: 's2',
      userId: 'u1',
      clientId: 'c1',
      capabilityId: 'github.repo.update_file',
      operation: 'update_file',
      resource: 'repo:tmjain13/Novel-agent-',
      input: {
        owner: 'tmjain13',
        repo: 'Novel-agent-',
        path: 'docs/note.md',
        message: 'feature branch edit',
        content: 'hello UTF-8 ✓',
        branch: 'feat/phase-4',
        expectedSha: '0123456789abcdef',
      },
      permissionDecision: makePermDecision(),
      signal: controller.signal,
      timeoutMs: 5000,
      idempotencyKey: 'k2',
    });

    expect(okRes.envelope.trust).toBe('untrusted');
    const ver = await conn.verify!(
      {
        taskId: 't1',
        stepId: 's2',
        userId: 'u1',
        clientId: 'c1',
        capabilityId: 'github.repo.update_file',
        operation: 'update_file',
        resource: 'repo:tmjain13/Novel-agent-',
        input: {},
        permissionDecision: makePermDecision(),
        signal: controller.signal,
        timeoutMs: 5000,
        idempotencyKey: 'k2',
      },
      okRes
    );
    expect(ver.outcome).toBe(VerificationStatus.Completed);
    expect(ver.evidenceRefs).toContain('commit:commitsha999999');
  });

  it('handles 409 stale SHA conflicts, 429 rate limits, and redacts leaked tokens in errors', async () => {
    const conflictClient = new GitHubApiClient({
      allowedRepos: ['tmjain13/Novel-agent-'],
      fetchImpl: (async () =>
        jsonResponse({ message: `Conflict near ${FAKE_TOKEN}` }, 409)) as typeof fetch,
    });

    await expect(
      conflictClient.updateFile(FAKE_TOKEN, {
        owner: 'tmjain13',
        repo: 'Novel-agent-',
        path: 'README.md',
        message: 'update',
        content: 'x',
        branch: 'feat/x',
        expectedSha: 'deadbeef1234',
      })
    ).rejects.toThrowError(/\[REDACTED\]/);

    const rlClient = new GitHubApiClient({
      allowedRepos: ['tmjain13/Novel-agent-'],
      rateLimitPerMinute: 1,
      fetchImpl: (async () => jsonResponse({ login: 'owner' })) as typeof fetch,
    });
    await rlClient.getAuthenticatedUser(FAKE_TOKEN);
    await expect(rlClient.getAuthenticatedUser(FAKE_TOKEN)).rejects.toMatchObject({
      code: ExecutionErrorCode.EXECUTION_TIMEOUT,
    });
  });

  it('marks all write capabilities as high-risk and approval-required', () => {
    const conn = createGitHubConnector({ allowedRepos: [] });
    expect(conn.connectorId).toBe(GITHUB_CONNECTOR_ID);
    const writes = conn.capabilities.filter((c) => c.accessMode === 'write');
    expect(writes.length).toBe(3);
    for (const w of writes) {
      expect(w.requiresApproval).toBe(true);
      expect(w.riskLevel).toBe(RiskLevel.High);
    }
  });
});
