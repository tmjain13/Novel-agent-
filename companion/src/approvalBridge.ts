import { canonicalJson, CompanionSecurityError, sha256Hex } from './security.ts';
import { BrowserCommandName, CompanionApprovalBinding } from './types.ts';

export const APPROVAL_REQUIRED_COMMANDS = new Set<BrowserCommandName>([
  'browser.element.click',
  'browser.element.fill',
  'browser.element.select',
  'browser.element.check',
  'browser.element.uncheck',
  'browser.download.prepare',
]);

export function computeInputHash(params: Record<string, unknown> | undefined): string {
  return sha256Hex(canonicalJson(params ?? {}));
}

export function computeTargetFingerprint(target: unknown): string {
  return sha256Hex(canonicalJson(target ?? null)).slice(0, 24);
}

/**
 * Companion-side single-use verification bridge for approvals issued by the PWA's
 * authoritative Phase 3 ApprovalService.
 * The companion NEVER creates or self-approves approval bindings.
 */
export class CompanionApprovalBridge {
  private readonly consumedApprovalIds = new Set<string>();
  private readonly nowFn: () => number;

  constructor(now?: () => number) {
    this.nowFn = now ?? (() => Date.now());
  }

  requiresApproval(command: BrowserCommandName): boolean {
    return APPROVAL_REQUIRED_COMMANDS.has(command);
  }

  verifyAndConsume(input: {
    command: BrowserCommandName;
    approval: CompanionApprovalBinding | undefined;
    userId: string;
    clientId: string;
    sessionId: string;
    taskId: string;
    stepId: string;
    origin: string;
    targetFingerprint: string;
    inputHash: string;
    currentPageStateHash: string | null;
  }): void {
    if (!this.requiresApproval(input.command)) return;

    const approval = input.approval;
    if (!approval) {
      throw new CompanionSecurityError(
        'APPROVAL_REQUIRED',
        `Command "${input.command}" requires an explicit single-use human approval binding from ApprovalService.`,
        403
      );
    }
    const now = this.nowFn();
    if (!approval.approvalId || !approval.approvalId.trim()) {
      throw new CompanionSecurityError('APPROVAL_INVALID', 'Missing approvalId.', 403);
    }
    if (this.consumedApprovalIds.has(approval.approvalId)) {
      throw new CompanionSecurityError(
        'APPROVAL_REUSED',
        `Approval "${approval.approvalId}" has already been consumed.`,
        403
      );
    }
    if (!Number.isFinite(approval.expiresAt) || approval.expiresAt <= now) {
      throw new CompanionSecurityError(
        'APPROVAL_EXPIRED',
        `Approval "${approval.approvalId}" has expired.`,
        403
      );
    }
    if (approval.userId !== input.userId || approval.clientId !== input.clientId) {
      throw new CompanionSecurityError(
        'APPROVAL_IDENTITY_MISMATCH',
        'Approval does not match requesting user or client identity.',
        403
      );
    }
    if (approval.sessionId !== input.sessionId) {
      throw new CompanionSecurityError(
        'APPROVAL_SESSION_MISMATCH',
        'Approval is bound to a different browser session.',
        403
      );
    }
    if (approval.taskId !== input.taskId || approval.stepId !== input.stepId) {
      throw new CompanionSecurityError(
        'APPROVAL_TASK_MISMATCH',
        'Approval is bound to a different task or step.',
        403
      );
    }
    if (approval.action !== input.command) {
      throw new CompanionSecurityError(
        'APPROVAL_ACTION_MISMATCH',
        `Approval action "${approval.action}" does not match "${input.command}".`,
        403
      );
    }
    if (approval.origin.toLowerCase().replace(/\/+$/, '') !== input.origin.toLowerCase().replace(/\/+$/, '')) {
      throw new CompanionSecurityError(
        'APPROVAL_ORIGIN_MISMATCH',
        `Approval origin "${approval.origin}" does not match current origin "${input.origin}".`,
        403
      );
    }
    if (approval.targetFingerprint !== input.targetFingerprint) {
      throw new CompanionSecurityError(
        'APPROVAL_TARGET_MISMATCH',
        'Target element changed since approval was granted.',
        403
      );
    }
    if (approval.inputHash !== input.inputHash) {
      throw new CompanionSecurityError(
        'APPROVAL_INPUT_MISMATCH',
        'Action parameters changed since approval was granted.',
        403
      );
    }
    if (
      approval.pageStateHash !== null &&
      input.currentPageStateHash !== null &&
      approval.pageStateHash !== input.currentPageStateHash
    ) {
      throw new CompanionSecurityError(
        'APPROVAL_PAGE_STATE_CHANGED',
        'Page state changed after approval was issued; approval invalidated.',
        409
      );
    }

    // Consume synchronously before browser interaction runs
    this.consumedApprovalIds.add(approval.approvalId);
  }

  clear(): void {
    this.consumedApprovalIds.clear();
  }
}
