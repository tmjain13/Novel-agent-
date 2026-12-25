import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CompanionApprovalBridge,
  computeInputHash,
  computeTargetFingerprint,
} from '../../companion/src/approvalBridge';
import { CompanionSecurityError } from '../../companion/src/security';
import { BrowserCommandName, CompanionApprovalBinding } from '../../companion/src/types';
import {
  ApprovalService,
  createHumanApprovalContext,
} from '../services/agent/approvalService';
import { RiskLevel, VerificationStatus } from '../services/agent/contracts';
import {
  PermissionDecisionOutcome,
  PermissionLevel,
  POLICY_VERSION,
} from '../services/agent/permissionTypes';
import { ApprovalReferenceRecord, TaskStore } from '../services/agent/taskStore';
import {
  BrowserCompanionClient,
  computeBrowserInputHash,
  computeBrowserTargetFingerprint,
} from '../services/connectors/browser/browserCompanionClient';
import { createBrowserCompanionConnector } from '../services/connectors/browser/browserConnector';

function makeBinding(overrides: Partial<CompanionApprovalBinding> = {}): CompanionApprovalBinding {
  const target = { strategy: 'css', value: '#submit-btn' };
  const params = { target };
  return {
    approvalId: 'appr_browser_1',
    userId: 'user_1',
    clientId: 'client_1',
    sessionId: 'bsess_1',
    taskId: 'task_1',
    stepId: 'step_1',
    capabilityId: 'browser.companion.element.click',
    action: 'browser.element.click',
    origin: 'https://example.com',
    targetFingerprint: computeTargetFingerprint(target),
    inputHash: computeInputHash(params),
    pageStateHash: 'hash_v1',
    policyVersion: 'phase3-v1',
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function makeInMemoryApprovalStore(): TaskStore {
  const refs = new Map<string, ApprovalReferenceRecord>();
  return {
    saveApprovalRef: vi.fn(async (ref: ApprovalReferenceRecord) => {
      refs.set(ref.approvalId, { ...ref });
    }),
    getApprovalRef: vi.fn(async (id: string) => {
      const r = refs.get(id);
      return r ? { ...r } : null;
    }),
    updateApprovalRef: vi.fn(async (id: string, patch: Partial<ApprovalReferenceRecord>) => {
      const existing = refs.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...patch };
      refs.set(id, updated);
      return { ...updated };
    }),
    listApprovalRefs: vi.fn(async () => Array.from(refs.values()).map((r) => ({ ...r }))),
  } as unknown as TaskStore;
}

function expectBridgeCode(fn: () => void, expectedCode: string): void {
  try {
    fn();
    expect.unreachable(`Expected CompanionSecurityError(${expectedCode})`);
  } catch (err) {
    expect(err).toBeInstanceOf(CompanionSecurityError);
    expect((err as CompanionSecurityError).code).toBe(expectedCode);
  }
}

describe('Phase 5 — Browser Approval Binding & Single-Use Enforcement', () => {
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
  });

  it('distinguishes read-only vs approval-required browser commands accurately', () => {
    const bridge = new CompanionApprovalBridge();

    const readOnly: BrowserCommandName[] = [
      'browser.navigate',
      'browser.page.title',
      'browser.page.url',
      'browser.page.snapshot',
      'browser.page.text',
      'browser.page.links',
      'browser.page.headings',
      'browser.page.screenshot',
      'browser.element.inspect',
      'browser.download.inspect',
    ];
    for (const cmd of readOnly) {
      expect(bridge.requiresApproval(cmd)).toBe(false);
    }

    const gated: BrowserCommandName[] = [
      'browser.element.click',
      'browser.element.fill',
      'browser.element.select',
      'browser.element.check',
      'browser.element.uncheck',
      'browser.download.prepare',
    ];
    for (const cmd of gated) {
      expect(bridge.requiresApproval(cmd)).toBe(true);
    }
  });

  it('rejects missing, expired, reused, mismatched identity/session/origin/target/input, and changed page state', () => {
    let now = 5_000_000;
    const bridge = new CompanionApprovalBridge(() => now);
    const target = { strategy: 'css', value: '#submit-btn' };
    const params = { target };
    const baseInput = {
      command: 'browser.element.click' as BrowserCommandName,
      userId: 'user_1',
      clientId: 'client_1',
      sessionId: 'bsess_1',
      taskId: 'task_1',
      stepId: 'step_1',
      origin: 'https://example.com',
      targetFingerprint: computeTargetFingerprint(target),
      inputHash: computeInputHash(params),
      currentPageStateHash: 'hash_v1',
    };

    // Missing approval
    expectBridgeCode(() => bridge.verifyAndConsume({ ...baseInput, approval: undefined }), 'APPROVAL_REQUIRED');

    // Expired approval
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ expiresAt: now - 1 }) }),
      'APPROVAL_EXPIRED'
    );

    // Identity mismatch
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ userId: 'other_user', expiresAt: now + 60_000 }) }),
      'APPROVAL_IDENTITY_MISMATCH'
    );
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ clientId: 'other_client', expiresAt: now + 60_000 }) }),
      'APPROVAL_IDENTITY_MISMATCH'
    );

    // Session mismatch
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ sessionId: 'bsess_2', expiresAt: now + 60_000 }) }),
      'APPROVAL_SESSION_MISMATCH'
    );

    // Task/step mismatch
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ stepId: 'step_2', expiresAt: now + 60_000 }) }),
      'APPROVAL_TASK_MISMATCH'
    );

    // Origin mismatch
    expectBridgeCode(
      () => bridge.verifyAndConsume({ ...baseInput, approval: makeBinding({ origin: 'https://evil.example', expiresAt: now + 60_000 }) }),
      'APPROVAL_ORIGIN_MISMATCH'
    );

    // Target mismatch
    expectBridgeCode(
      () =>
        bridge.verifyAndConsume({
          ...baseInput,
          approval: makeBinding({
            targetFingerprint: computeTargetFingerprint({ strategy: 'css', value: '#delete-account' }),
            expiresAt: now + 60_000,
          }),
        }),
      'APPROVAL_TARGET_MISMATCH'
    );

    // Input mismatch
    expectBridgeCode(
      () =>
        bridge.verifyAndConsume({
          ...baseInput,
          approval: makeBinding({
            inputHash: computeInputHash({ target, value: 'tampered' }),
            expiresAt: now + 60_000,
          }),
        }),
      'APPROVAL_INPUT_MISMATCH'
    );

    // Page-state change after approval invalidates approval
    expectBridgeCode(
      () =>
        bridge.verifyAndConsume({
          ...baseInput,
          approval: makeBinding({ pageStateHash: 'hash_v0', expiresAt: now + 60_000 }),
          currentPageStateHash: 'hash_v1',
        }),
      'APPROVAL_PAGE_STATE_CHANGED'
    );

    // Valid approval consumes exactly once; replay is rejected
    const valid = makeBinding({ approvalId: 'appr_once', expiresAt: now + 60_000 });
    expect(() => bridge.verifyAndConsume({ ...baseInput, approval: valid })).not.toThrow();
    expectBridgeCode(() => bridge.verifyAndConsume({ ...baseInput, approval: valid }), 'APPROVAL_REUSED');
  });

  it('produces identical canonical target fingerprints and input hashes across PWA Web Crypto and Companion Node crypto', async () => {
    const target = { strategy: 'role', value: 'button', name: 'Save Draft' };
    const params = { target, value: 'Hello World' };

    expect(await computeBrowserTargetFingerprint(target)).toBe(computeTargetFingerprint(target));
    expect(await computeBrowserInputHash(params)).toBe(computeInputHash(params));
  });

  it('integrates Phase 3 ApprovalService human proof with browserConnector resolveApprovalBinding', async () => {
    const approvalService = new ApprovalService({ store: makeInMemoryApprovalStore() });
    const userId = 'author_p5';
    const target = { strategy: 'css', value: '#confirm' };
    const params = { target };

    const pending = await approvalService.createApprovalRequest({
      binding: {
        userId,
        clientId: 'mcp_client_1',
        sessionId: 'bsess_live',
        taskId: 'task_b1',
        stepId: 'step_b1',
        connectorId: 'browser.companion',
        capabilityId: 'browser.companion.element.click',
        action: 'browser.element.click',
        resource: 'https://example.com',
        input: params,
        resourceVersion: 'state_hash_abc',
      },
      riskLevel: RiskLevel.Medium,
      reversible: false,
      consequences: 'Clicks #confirm on https://example.com',
    });

    const { approval, proof } = await approvalService.acceptApproval(
      pending.approvalId,
      createHumanApprovalContext(userId)
    );
    expect(approval.requestHash).toBeTruthy();
    expect(
      approvalService.verifyHumanProof(proof, {
        approvalId: approval.approvalId,
        requestHash: approval.requestHash!,
        clientId: approval.clientId,
        taskId: approval.taskId,
        stepId: approval.stepId ?? '',
      })
    ).toBe(true);

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'running', browserLaunched: true, activeBrowserSessions: 1, activeTasks: 0 }), {
          status: 200,
        });
      }
      if (u.endsWith('/v1/pair/confirm')) {
        return new Response(
          JSON.stringify({
            ok: true,
            companionSessionId: 'csess_mock',
            sessionSecret: 'nvc_sec_mock_secret_1234567890',
            expiresAt: Date.now() + 60_000,
            boundOrigin: 'http://127.0.0.1:3000',
          }),
          { status: 200 }
        );
      }
      const sent = JSON.parse(String(init?.body ?? '{}'));
      expect(sent.approval?.approvalId).toBe(approval.approvalId);
      expect(sent.approval?.targetFingerprint).toBe(computeTargetFingerprint(target));
      expect(sent.approval?.inputHash).toBe(computeInputHash(params));
      return new Response(
        JSON.stringify({
          ok: true,
          outcome: 'completed',
          command: 'browser.element.click',
          actionId: 'act_1',
          untrusted: true,
          data: { clicked: true },
          verification: {
            method: 'click_state_change_check',
            verified: true,
            summary: 'Verified click transition.',
            evidenceRefs: ['url:https://example.com/done'],
          },
        }),
        { status: 200 }
      );
    });

    const client = new BrowserCompanionClient({ port: 47821, fetchImpl: mockFetch as typeof fetch });
    await client.confirmPair({ challengeId: 'pair_1', oneTimeToken: 'tok_1', userConfirmed: true });

    const connector = createBrowserCompanionConnector(client, {
      resolveApprovalBinding: async (req) => ({
        approvalId: req.approvalId,
        userId: req.userId,
        clientId: req.clientId,
        sessionId: req.sessionId ?? '',
        taskId: req.taskId,
        stepId: req.stepId,
        capabilityId: req.capabilityId,
        action: req.command,
        origin: 'https://example.com',
        targetFingerprint: await computeBrowserTargetFingerprint(req.params.target),
        inputHash: await computeBrowserInputHash(req.params),
        pageStateHash: 'state_hash_abc',
        policyVersion: 'phase3-v1',
        expiresAt: approval.expiresAt,
      }),
    });

    const health = await connector.healthCheck();
    expect(health.healthy).toBe(true);

    const execRes = await connector.execute({
      taskId: 'task_b1',
      stepId: 'step_b1',
      userId,
      clientId: 'mcp_client_1',
      sessionId: 'bsess_live',
      capabilityId: 'browser.companion.element.click',
      operation: 'browser.element.click',
      resource: 'https://example.com',
      input: { sessionId: 'bsess_live', target },
      permissionDecision: {
        decision: PermissionDecisionOutcome.ApprovalRequired,
        reason: 'Approval required',
        matchedGrant: null,
        requiredPermission: PermissionLevel.ExecuteApproved,
        requestedCapability: 'browser.companion.element.click',
        riskLevel: RiskLevel.Medium,
        expiresAt: approval.expiresAt,
        approvalReference: approval.approvalId,
        policyVersion: POLICY_VERSION,
      },
      approvalId: approval.approvalId,
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      idempotencyKey: 'idem_b1',
    });

    expect(execRes.verificationRef?.outcome).toBe(VerificationStatus.Completed);
    expect(execRes.envelope.trust).toBe('untrusted');
  });
});
