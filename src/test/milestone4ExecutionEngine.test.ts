import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentAuditLog } from '../services/agent/agentAuditLog';
import { ApprovalService } from '../services/agent/approvalService';
import { CapabilityRegistry } from '../services/agent/capabilityRegistry';
import { ConnectorRegistry } from '../services/agent/connectorRegistry';
import {
  CONTRACT_SCHEMA_VERSION,
  RiskLevel,
  TaskStatus,
  VerificationStatus,
} from '../services/agent/contracts';
import { createDefaultReadOnlyAdapterRegistry } from '../services/agent/executionAdapters';
import { ExecutionError, ExecutionErrorCode } from '../services/agent/executionErrors';
import {
  buildCapabilityExecutionMatrix,
  buildRedactedExecutionReport,
  ExecutionOrchestrator,
} from '../services/agent/executionOrchestrator';
import {
  verifyBrowserOutcome,
  verifyCloudflareOutcome,
  verifyFileOutcome,
  verifyGitHubOutcome,
  verifyOpenApiOutcome,
} from '../services/agent/executionVerifiers';
import { PermissionEngine } from '../services/agent/permissionEngine';
import {
  CapabilityAccessMode,
  CapabilityAvailability,
  CapabilityExecutionEnvironment,
  PermissionLevel,
} from '../services/agent/permissionTypes';
import { resetTaskStoreForTests, TaskStoreService } from '../services/agent/taskStore';
import { createLocalFileConnector, FILE_CONNECTOR_ID } from '../services/connectors/files/fileConnector';
import { createGitHubConnector, GITHUB_CONNECTOR_ID } from '../services/connectors/github/githubConnector';
import { createCloudflareConnector } from '../services/connectors/cloudflare/cloudflareConnector';
import { createBrowserCompanionConnector } from '../services/connectors/browser/browserConnector';
import {
  AI_HOST_COMPATIBILITY_REGISTRY,
  evaluateAiHostLifecycle,
} from '../services/mcp/aiHostRegistry';

function buildIsolatedHarness() {
  const capReg = new CapabilityRegistry();
  const audit = new AgentAuditLog({ store: TaskStoreService });
  const connReg = new ConnectorRegistry({ capabilityRegistry: capReg, audit });
  const permissions = new PermissionEngine({ store: TaskStoreService, audit });
  const approvals = new ApprovalService({ store: TaskStoreService, audit });
  const adapters = createDefaultReadOnlyAdapterRegistry();
  const orchestrator = new ExecutionOrchestrator({
    store: TaskStoreService,
    permissions,
    approvals,
    audit,
    connectors: connReg,
    capabilities: capReg,
    adapters,
  });
  return { capReg, audit, connReg, permissions, approvals, adapters, orchestrator };
}

async function clearExecDb() {
  resetTaskStoreForTests();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('novel_agent_exec_db');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

describe('Milestone 4 — Universal AI Execution Engine, Verification & Reliability', () => {
  beforeEach(async () => {
    await clearExecDb();
  });

  it('1. Fail-closed: denies unauthorized read execution without explicit grant', async () => {
    const { connReg, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    const execSpy = vi.fn(async () => ({ raw: { files: [] }, schemaValid: true }));

    const result = await orchestrator.executeTask({
      goal: 'Attempt unauthorized file list',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      executeOverride: execSpy,
    });

    expect(result.status).toBe(TaskStatus.Failed);
    expect(result.verificationStatus).toBe(VerificationStatus.BlockedByPermission);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('2. Blocks remote writes when ENABLE_REMOTE_WRITES=false and gates approval-required writes', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(
      createGitHubConnector({ allowedRepos: ['tmjain13/Novel-agent-'], blockDirectMainWrites: true }),
      { userId: 'u1' }
    );
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: GITHUB_CONNECTOR_ID,
      capabilityId: 'github.repo.update_file',
      resourceScope: 'github.repo:update_file',
      allowedActions: ['update_file'],
      permissionLevel: PermissionLevel.ExecuteApproved,
      riskLevel: RiskLevel.High,
      durationMs: 60_000,
    });

    const remoteBlocked = await orchestrator.executeTask({
      goal: 'Update remote GitHub file while writes locked',
      aiHostId: 'chatgpt',
      connectorId: GITHUB_CONNECTOR_ID,
      capabilityId: 'github.repo.update_file',
      operation: 'update_file',
      input: {
        owner: 'tmjain13',
        repo: 'Novel-agent-',
        path: 'README.md',
        message: 'test commit',
        content: 'hello',
        branch: 'feat/test',
        expectedSha: '1234567890abcdef',
      },
      userId: 'u1',
      remoteWritesEnabled: false,
    });
    expect(remoteBlocked.remoteWriteBlocked).toBe(true);
    expect(remoteBlocked.status).toBe(TaskStatus.Failed);
    expect(remoteBlocked.verificationStatus).toBe(VerificationStatus.BlockedByPermission);

    // Local approval gate: when a write is NOT remote-locked, missing approvalReference pauses at AwaitingApproval
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    const execSpy = vi.fn(async () => ({ raw: { sha256: 'a'.repeat(64) }, schemaValid: true }));
    const gated = await orchestrator.executeTask({
      goal: 'Prepare local export requiring approval',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.prepare_export',
      operation: 'prepare_export',
      input: { fileName: 'out.txt', content: 'safe export payload' },
      userId: 'u1',
      executeOverride: execSpy,
    });
    expect(gated.status).toBe(TaskStatus.AwaitingApproval);
    expect(gated.approvalRequired).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('3. Prevents duplicate execution via persistent idempotency key', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      resourceScope: 'files.local:list_selected',
      allowedActions: ['list_selected'],
      permissionLevel: PermissionLevel.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 60_000,
      maxUses: 5,
    });

    const execSpy = vi.fn(async () => ({ raw: { files: [] }, schemaValid: true }));
    const first = await orchestrator.executeTask({
      taskId: 'task_idem_1',
      idempotencyKey: 'idem_key_once',
      goal: 'List local files once',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      executeOverride: execSpy,
    });
    expect(first.status).toBe(TaskStatus.Completed);
    expect(first.duplicateBlocked).toBe(false);
    expect(execSpy).toHaveBeenCalledTimes(1);

    const second = await orchestrator.executeTask({
      taskId: 'task_idem_1',
      idempotencyKey: 'idem_key_once',
      goal: 'Duplicate replay attempt',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      executeOverride: execSpy,
    });
    expect(second.duplicateBlocked).toBe(true);
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it('4. Retries transient read failures with backoff, NEVER auto-retries non-idempotent writes', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      resourceScope: 'files.local:list_selected',
      allowedActions: ['list_selected'],
      permissionLevel: PermissionLevel.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 60_000,
    });

    let calls = 0;
    const readRes = await orchestrator.executeTask({
      goal: 'Transient read retry',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      maxAttempts: 3,
      backoffMs: 5,
      executeOverride: async () => {
        calls += 1;
        if (calls < 2) {
          throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Temporary timeout', {
            retryable: true,
          });
        }
        return { raw: { files: [] }, schemaValid: true };
      },
    });
    expect(readRes.status).toBe(TaskStatus.Completed);
    expect(readRes.attempts).toBe(2);
    expect(readRes.phasesExecuted).toContain('Retry / Recover');

    // Non-idempotent write test via custom connector capability
    const writeCapId = 'custom.write.mutating';
    const { capReg } = buildIsolatedHarness();
    capReg.registerCapability({
      id: writeCapId,
      name: 'Mutating Write',
      description: 'Non-idempotent write test',
      version: '1.0.0',
      category: 'test',
      provider: 'test',
      connectorId: 'custom.write',
      operation: 'mutating',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      riskLevel: RiskLevel.High,
      accessMode: CapabilityAccessMode.Write,
      requiredPermission: PermissionLevel.ExecuteApproved,
      requiredScopes: [],
      executionEnvironment: CapabilityExecutionEnvironment.BrowserLocal,
      requiresAuthentication: false,
      requiresApproval: true,
      reversible: false,
      idempotent: false,
      supportsCancellation: true,
      timeoutMs: 2_000,
      retryPolicy: { maxAttempts: 3, backoffMs: 5, retryableErrors: [ExecutionErrorCode.EXECUTION_TIMEOUT] },
      verificationMethod: 'test',
      enabled: true,
      availability: CapabilityAvailability.Available,
      limitations: [],
      tags: [],
    });
    const writeStore = TaskStoreService;
    const writeAudit = new AgentAuditLog({ store: writeStore });
    const writePerm = new PermissionEngine({ store: writeStore, audit: writeAudit });
    await writePerm.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: 'custom.write',
      capabilityId: writeCapId,
      resourceScope: 'custom.write:mutating',
      allowedActions: ['mutating'],
      permissionLevel: PermissionLevel.SensitiveAction,
      riskLevel: RiskLevel.High,
      durationMs: 60_000,
      approvalReference: 'apr_test_ref',
    });
    const writeOrch = new ExecutionOrchestrator({
      store: writeStore,
      permissions: writePerm,
      audit: writeAudit,
      capabilities: capReg,
      connectors: connReg,
      adapters: createDefaultReadOnlyAdapterRegistry(),
    });
    let writeCalls = 0;
    const writeRes = await writeOrch.executeTask({
      goal: 'Must not retry write',
      aiHostId: 'chatgpt',
      connectorId: 'custom.write',
      capabilityId: writeCapId,
      operation: 'mutating',
      input: {},
      userId: 'u1',
      remoteWritesEnabled: true,
      approvalReference: 'apr_test_ref',
      maxAttempts: 3,
      executeOverride: async () => {
        writeCalls += 1;
        throw new ExecutionError(ExecutionErrorCode.EXECUTION_TIMEOUT, 'Write timed out', { retryable: true });
      },
    });
    expect(writeRes.status).toBe(TaskStatus.Failed);
    expect(writeCalls).toBe(1);
    expect(writeRes.attempts).toBe(1);
  });

  it('5. Redacts sensitive secrets in stored step output, goal, and exported execution reports', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      resourceScope: 'files.local:list_selected',
      allowedActions: ['list_selected'],
      permissionLevel: PermissionLevel.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 60_000,
    });

    const fakeOpenAiKey = 'sk-proj-1234567890abcdefghijklmnop';
    const fakeGithubPat = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const res = await orchestrator.executeTask({
      goal: `Inspect files using key ${fakeOpenAiKey}`,
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      executeOverride: async () => ({
        raw: { files: [{ name: 'note.txt', note: `leak=${fakeGithubPat}` }] },
        schemaValid: true,
      }),
    });

    expect(res.outputPreview).not.toContain(fakeGithubPat);
    expect(res.reportMarkdown).not.toContain(fakeOpenAiKey);
    expect(res.reportMarkdown).not.toContain(fakeGithubPat);

    const history = await orchestrator.listHistory(5);
    const entry = history.find((h) => h.task.taskId === res.taskId)!;
    const report = buildRedactedExecutionReport(entry);
    expect(report).not.toContain(fakeOpenAiKey);
    expect(report).not.toContain(fakeGithubPat);
  });

  it('6. Rejects invalid capability input schema before executing', async () => {
    const { connReg, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    const execSpy = vi.fn(async () => ({ raw: { files: [] }, schemaValid: true }));

    const res = await orchestrator.executeTask({
      goal: 'Invalid extra property rejected',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: { arbitraryDiskPath: '/etc/passwd' },
      userId: 'u1',
      executeOverride: execSpy,
    });

    expect(res.status).toBe(TaskStatus.Failed);
    expect(res.errorMessage).toContain('Invalid input');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('7. Persists connector execution failures cleanly with sanitized error & audit trail', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      resourceScope: 'files.local:list_selected',
      allowedActions: ['list_selected'],
      permissionLevel: PermissionLevel.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 60_000,
    });

    const res = await orchestrator.executeTask({
      goal: 'Simulate connector crash',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      executeOverride: async () => {
        throw new Error('Disk handle closed unexpectedly');
      },
    });
    expect(res.status).toBe(TaskStatus.Failed);
    expect(res.verificationStatus).toBe(VerificationStatus.Failed);
    expect(res.errorMessage).toContain('Disk handle closed');
  });

  it('8. Independent connector verifiers reject bare HTTP 200 HTML, SHA mismatches, secret leaks, and CAPTCHAs', () => {
    // OpenAPI HTML SPA fallback disguised as HTTP 200
    const html200 = verifyOpenApiOutcome('getStatus', {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      data: '<!doctype html><html><body>SPA</body></html>',
    });
    expect(html200.outcome).toBe(VerificationStatus.Failed);

    // OpenAPI missing expected JSON keys
    const missingKey = verifyOpenApiOutcome(
      'getStatus',
      { status: 200, contentType: 'application/json', data: { ok: true } },
      { expectedJsonKeys: ['commitSha'] }
    );
    expect(missingKey.outcome).toBe(VerificationStatus.Failed);

    // GitHub commit SHA mismatch
    const badSha = verifyGitHubOutcome(
      'create_commit',
      { commit: { sha: 'deadbeef' } },
      { expectedSha: '1234567890abcdef' }
    );
    expect(badSha.outcome).toBe(VerificationStatus.Failed);

    // Local file SHA-256 mismatch & unexpected server upload flag
    const badFileSha = verifyFileOutcome(
      'inspect_file',
      { sha256: 'a'.repeat(64), byteLength: 10 },
      { expectedSha256: 'b'.repeat(64) }
    );
    expect(badFileSha.outcome).toBe(VerificationStatus.Failed);
    const leakedUpload = verifyFileOutcome('prepare_export', {
      sha256: 'a'.repeat(64),
      uploadedToServer: true,
    });
    expect(leakedUpload.outcome).toBe(VerificationStatus.Failed);

    // Cloudflare production deploy guard & secret value exposure guard
    const cfDeploy = verifyCloudflareOutcome('prepare_pages_deployment_draft', {
      productionDeployExecuted: true,
    });
    expect(cfDeploy.outcome).toBe(VerificationStatus.Failed);
    const cfSecret = verifyCloudflareOutcome('get_worker_metadata', {
      bindings: [{ name: 'API', secret_value: 'super-secret' }],
    });
    expect(cfSecret.outcome).toBe(VerificationStatus.Failed);

    // Browser auth challenge / CAPTCHA & origin mismatch
    const captcha = verifyBrowserOutcome('read_dom', {
      url: 'https://example.com/login',
      title: 'Please complete reCAPTCHA to sign in',
    });
    expect(captcha.outcome).toBe(VerificationStatus.BlockedByPermission);
    const wrongOrigin = verifyBrowserOutcome(
      'navigate',
      { url: 'https://evil.example/phish', title: 'Ok' },
      { expectedOrigin: 'https://novaka.pages.dev' }
    );
    expect(wrongOrigin.outcome).toBe(VerificationStatus.Failed);
  });

  it('9. Cooperatively cancels in-flight task via AbortSignal', async () => {
    const { connReg, permissions, orchestrator } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await permissions.grantPermission({
      userId: 'u1',
      clientId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      resourceScope: 'files.local:list_selected',
      allowedActions: ['list_selected'],
      permissionLevel: PermissionLevel.Read,
      riskLevel: RiskLevel.Low,
      durationMs: 60_000,
    });

    const controller = new AbortController();
    const runPromise = orchestrator.executeTask({
      goal: 'Cancellable task',
      aiHostId: 'chatgpt',
      connectorId: FILE_CONNECTOR_ID,
      capabilityId: 'files.local.list_selected',
      operation: 'list_selected',
      input: {},
      userId: 'u1',
      signal: controller.signal,
      timeoutMs: 5_000,
      executeOverride: (sig) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ raw: { files: [] }, schemaValid: true }), 2_000);
          sig.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });

    setTimeout(() => controller.abort(), 30);
    const res = await runPromise;
    expect(res.status).toBe(TaskStatus.Cancelled);
    expect(res.verificationStatus).toBe(VerificationStatus.Failed);
  });

  it('10. Recovery scan never auto-replays uncertain writes and pauses safe interrupted reads', async () => {
    const { orchestrator } = buildIsolatedHarness();
    const now = Date.now();
    await TaskStoreService.createTask(
      {
        taskId: 'rec_write_1',
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        externalClientId: 'chatgpt',
        sessionId: null,
        goal: 'Interrupted write task',
        instructions: [],
        constraints: [],
        targetResources: [],
        requiredCapabilities: ['github.repo.create_branch'],
        completionConditions: [],
        verificationRequirements: [],
        status: TaskStatus.Running,
        createdAt: now - 5_000,
        updatedAt: now - 2_000,
        startedAt: now - 4_000,
        completedAt: null,
        cancelledAt: null,
        expiresAt: now + 60_000,
        progress: 50,
        currentStepId: 's1',
        errorSummary: null,
        resultSummary: null,
        verificationStatus: null,
      },
      [
        {
          taskId: 'rec_write_1',
          stepId: 's1',
          sequence: 1,
          capabilityId: 'github.repo.create_branch',
          dependencies: [],
          status: TaskStatus.Running,
          inputRef: {},
          outputRef: null,
          attemptCount: 1,
          idempotencyKey: 'idem_w1',
          timeoutMs: 5_000,
          retryPolicy: { maxAttempts: 1, backoffMs: 0, retryableErrors: [] },
          approvalRequirement: { required: true, riskLevel: RiskLevel.High },
          verificationRequirement: null,
          parallelSafe: false,
          readOnly: false,
          startedAt: now - 4_000,
          completedAt: null,
          updatedAt: now - 2_000,
          verificationOutcome: null,
          error: null,
        },
      ]
    );

    const report = await orchestrator.runRecoveryScan(now);
    const recoveredWrite = report.recoveredTasks.find((r) => r.taskId === 'rec_write_1');
    expect(recoveredWrite).toBeDefined();
    expect(recoveredWrite?.action).toBe('requires_manual_review');
    expect(recoveredWrite?.newStatus).toBe(TaskStatus.AwaitingApproval);
    expect(recoveredWrite?.uncertainSensitiveSteps).toContain('s1');
  });

  it('11. AI Host lifecycle honestly distinguishes Unsupported, Registered, and Configured (never fake Connected/Tested)', () => {
    const geminiConsumer = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'gemini_consumer')!;
    const chatgpt = AI_HOST_COMPATIBILITY_REGISTRY.find((h) => h.id === 'chatgpt')!;

    expect(evaluateAiHostLifecycle(geminiConsumer, { hasConfiguredOrigin: true }).stage).toBe('Unsupported');

    const regOnly = evaluateAiHostLifecycle(chatgpt, { hasConfiguredOrigin: false });
    expect(regOnly.stage).toBe('Registered');
    expect(regOnly.badges.connected).toBe(false);
    expect(regOnly.badges.tested).toBe(false);

    const configured = evaluateAiHostLifecycle(chatgpt, { hasConfiguredOrigin: true });
    expect(configured.stage).toBe('Configured');
    expect(configured.badges.authenticated).toBe(false);
    expect(configured.badges.connected).toBe(false);
    expect(configured.badges.tested).toBe(false);
  });

  it('12. Live Capability Execution Matrix reflects registered connectors and ENABLE_REMOTE_WRITES=false lock', async () => {
    const { connReg, capReg } = buildIsolatedHarness();
    await connReg.registerConnector(createLocalFileConnector(), { userId: 'u1' });
    await connReg.registerConnector(
      createGitHubConnector({ allowedRepos: [], blockDirectMainWrites: true }),
      { userId: 'u1' }
    );
    await connReg.registerConnector(createCloudflareConnector({}), { userId: 'u1' });
    await connReg.registerConnector(createBrowserCompanionConnector(), { userId: 'u1' });

    const matrix = await buildCapabilityExecutionMatrix({
      connectorRegistry: connReg,
      capabilityRegistry: capReg,
      userId: 'u1',
      remoteWritesEnabled: false,
    });

    const localList = matrix.find((r) => r.capabilityId === 'files.local.list_selected');
    const ghWrite = matrix.find((r) => r.capabilityId === 'github.repo.update_file');
    const browserReadRow = matrix.find(
      (r) => r.connectorId.startsWith('browser.') && r.accessMode === CapabilityAccessMode.Read
    );

    expect(localList?.executionStatus).toBe('Executable (Local)');
    expect(ghWrite?.executionStatus).toBe('Blocked (Remote Writes Disabled)');
    expect(browserReadRow?.executionStatus).toBe('Companion Required');
  });
});
