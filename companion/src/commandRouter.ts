import {
  CompanionApprovalBridge,
  computeInputHash,
  computeTargetFingerprint,
} from './approvalBridge.ts';
import { BrowserManager } from './browserManager.ts';
import { EvidenceManager } from './evidenceManager.ts';
import { parseElementTarget, PlaywrightAdapter } from './playwrightAdapter.ts';
import { CompanionSecurityError, sanitizeText } from './security.ts';
import { BrowserSessionManager } from './sessionManager.ts';
import {
  BrowserCommandName,
  CompanionCommandRequest,
  CompanionCommandResponse,
  CompanionConfig,
  CompanionOutcome,
} from './types.ts';

const ALLOWED_COMMANDS = new Set<BrowserCommandName>([
  'browser.launch',
  'browser.session.create',
  'browser.session.status',
  'browser.session.list',
  'browser.session.close',
  'browser.navigate',
  'browser.back',
  'browser.forward',
  'browser.reload',
  'browser.page.title',
  'browser.page.url',
  'browser.page.snapshot',
  'browser.page.text',
  'browser.page.links',
  'browser.page.headings',
  'browser.page.find_text',
  'browser.page.metadata',
  'browser.page.screenshot',
  'browser.element.inspect',
  'browser.element.click',
  'browser.element.fill',
  'browser.element.select',
  'browser.element.check',
  'browser.element.uncheck',
  'browser.wait.load_state',
  'browser.wait.selector',
  'browser.wait.text',
  'browser.download.inspect',
  'browser.download.prepare',
]);

/**
 * Explicitly rejects forbidden arbitrary execution operations.
 */
const FORBIDDEN_COMMANDS = new Set([
  'page.evaluate',
  'browser.evaluate',
  'shell.exec',
  'fs.read',
  'fs.write',
  'cookies.export',
  'storage.dump',
]);

function mapSecurityErrorOutcome(code: string): CompanionOutcome {
  if (code === 'AMBIGUOUS_TARGET') return 'ambiguous_target';
  if (code === 'APPROVAL_REQUIRED') return 'awaiting_approval';
  if (
    code.startsWith('APPROVAL_') ||
    code.startsWith('BLOCKED_') ||
    code === 'ORIGIN_NOT_ALLOWED' ||
    code === 'HTTPS_REQUIRED'
  ) {
    return 'blocked_by_permission';
  }
  return 'failed';
}

export class CompanionCommandRouter {
  private readonly config: CompanionConfig;
  private readonly browserManager: BrowserManager;
  private readonly sessionManager: BrowserSessionManager;
  private readonly adapter: PlaywrightAdapter;
  private readonly evidence: EvidenceManager;
  private readonly approvalBridge: CompanionApprovalBridge;
  private activeTaskCount = 0;

  constructor(options: {
    config: CompanionConfig;
    browserManager: BrowserManager;
    sessionManager: BrowserSessionManager;
    evidence: EvidenceManager;
    approvalBridge: CompanionApprovalBridge;
  }) {
    this.config = options.config;
    this.browserManager = options.browserManager;
    this.sessionManager = options.sessionManager;
    this.evidence = options.evidence;
    this.approvalBridge = options.approvalBridge;
    this.adapter = new PlaywrightAdapter({
      limits: options.config.limits,
      evidence: options.evidence,
    });
  }

  getActiveTaskCount(): number {
    return this.activeTaskCount;
  }

  async route(req: CompanionCommandRequest): Promise<CompanionCommandResponse> {
    const actionId = this.evidence.createActionId();
    const rawCmd = String(req?.command ?? '') as BrowserCommandName;

    if (FORBIDDEN_COMMANDS.has(rawCmd)) {
      return {
        ok: false,
        outcome: 'blocked_by_permission',
        command: rawCmd,
        actionId,
        untrusted: true,
        error: {
          code: 'FORBIDDEN_CAPABILITY',
          message: `Arbitrary operation "${rawCmd}" is strictly forbidden in Novel Agent Companion.`,
          retryable: false,
        },
      };
    }
    if (!ALLOWED_COMMANDS.has(rawCmd)) {
      return {
        ok: false,
        outcome: 'failed',
        command: rawCmd,
        actionId,
        untrusted: true,
        error: {
          code: 'UNKNOWN_COMMAND',
          message: `Unsupported browser command "${rawCmd}".`,
          retryable: false,
        },
      };
    }

    if (this.activeTaskCount >= this.config.limits.maxConcurrentTasks) {
      return {
        ok: false,
        outcome: 'failed',
        command: rawCmd,
        actionId,
        untrusted: true,
        error: {
          code: 'CONCURRENCY_LIMIT_REACHED',
          message: `Maximum concurrent browser tasks (${this.config.limits.maxConcurrentTasks}) reached.`,
          retryable: true,
        },
      };
    }

    this.activeTaskCount += 1;
    const params = req.params ?? {};

    try {
      switch (rawCmd) {
        case 'browser.launch': {
          const info = await this.browserManager.launch();
          return {
            ok: true,
            outcome: 'completed',
            command: rawCmd,
            actionId,
            untrusted: false,
            data: info,
            verification: {
              method: 'browser_process_check',
              verified: info.launched,
              summary: `Chromium launched (${info.version}).`,
              evidenceRefs: [`browser:${info.version}`],
            },
          };
        }
        case 'browser.session.list': {
          await this.sessionManager.pruneExpired();
          return {
            ok: true,
            outcome: 'completed',
            command: rawCmd,
            actionId,
            untrusted: false,
            data: { sessions: this.sessionManager.listSessions() },
          };
        }
        case 'browser.session.create': {
          const allowedOrigins = Array.isArray(params.allowedOrigins)
            ? params.allowedOrigins.filter((x): x is string => typeof x === 'string')
            : [];
          const allowLocalhostForDev =
            this.config.allowLocalhostForDev && params.allowLocalhostForDev === true;
          const permissionScope = params.permissionScope === 'read-write' ? 'read-write' : 'read-only';
          const info = await this.sessionManager.createSession({
            userId: req.userId ?? 'local_user',
            clientId: req.clientId ?? 'local_client',
            allowedOrigins,
            allowLocalhostForDev,
            permissionScope,
            createIsolatedContext: (origins, allowLocal) =>
              this.browserManager.createIsolatedContext(
                origins,
                allowLocal,
                this.config.limits.navigationTimeoutMs,
                this.config.limits.actionTimeoutMs
              ),
          });
          return {
            ok: true,
            outcome: 'completed',
            command: rawCmd,
            actionId,
            untrusted: false,
            data: info,
            verification: {
              method: 'session_context_check',
              verified: true,
              summary: `Created isolated browser session ${info.sessionId}.`,
              evidenceRefs: [`session:${info.sessionId}`],
            },
          };
        }
        case 'browser.session.status': {
          const session = this.sessionManager.getSession(String(req.sessionId ?? ''));
          await this.adapter.syncSessionState(session);
          session.info.evidenceCount = this.evidence.listEvidence(session.info.sessionId).length;
          return {
            ok: true,
            outcome: 'completed',
            command: rawCmd,
            actionId,
            untrusted: false,
            data: {
              session: { ...session.info },
              recentEvidence: this.evidence.listEvidence(session.info.sessionId).slice(-15),
            },
          };
        }
        case 'browser.session.close': {
          const closed = await this.sessionManager.closeSession(String(req.sessionId ?? ''), 'closed');
          return {
            ok: true,
            outcome: closed ? 'completed' : 'partially_completed',
            command: rawCmd,
            actionId,
            untrusted: false,
            data: { sessionId: req.sessionId ?? null, closed },
          };
        }
      }

      // All remaining commands require an active isolated session
      const session = this.sessionManager.getSession(String(req.sessionId ?? ''));
      this.sessionManager.touch(session.info.sessionId);

      // Enforce single-use approval binding for all mutating & download commands
      if (this.approvalBridge.requiresApproval(rawCmd)) {
        if (session.info.permissionScope !== 'read-write') {
          throw new CompanionSecurityError(
            'SESSION_READ_ONLY',
            `Browser session "${session.info.sessionId}" is read-only; "${rawCmd}" is blocked.`,
            403
          );
        }
        await this.adapter.syncSessionState(session);
        const currentOrigin = session.info.currentUrl ? new URL(session.info.currentUrl).origin : '';
        const target = 'target' in params ? parseElementTarget(params.target) : null;
        this.approvalBridge.verifyAndConsume({
          command: rawCmd,
          approval: req.approval,
          userId: req.userId ?? 'local_user',
          clientId: req.clientId ?? 'local_client',
          sessionId: session.info.sessionId,
          taskId: req.taskId ?? '',
          stepId: req.stepId ?? '',
          origin: currentOrigin,
          targetFingerprint: computeTargetFingerprint(target),
          inputHash: computeInputHash(params),
          currentPageStateHash: session.info.pageStateHash,
        });
      }

      let result;
      switch (rawCmd) {
        case 'browser.navigate':
          result = await this.adapter.navigate(session, String(params.url ?? ''));
          break;
        case 'browser.back':
          result = await this.adapter.historyNav(session, 'back');
          break;
        case 'browser.forward':
          result = await this.adapter.historyNav(session, 'forward');
          break;
        case 'browser.reload':
          result = await this.adapter.historyNav(session, 'reload');
          break;
        case 'browser.page.title':
          result = await this.adapter.inspectPage(session, 'title');
          break;
        case 'browser.page.url':
          result = await this.adapter.inspectPage(session, 'url');
          break;
        case 'browser.page.snapshot':
          result = await this.adapter.inspectPage(session, 'snapshot');
          break;
        case 'browser.page.text':
          result = await this.adapter.inspectPage(session, 'text');
          break;
        case 'browser.page.links':
          result = await this.adapter.inspectPage(session, 'links');
          break;
        case 'browser.page.headings':
          result = await this.adapter.inspectPage(session, 'headings');
          break;
        case 'browser.page.find_text':
          result = await this.adapter.findText(session, params.query, params.caseSensitive === true);
          break;
        case 'browser.page.metadata':
          result = await this.adapter.inspectPageMetadata(session);
          break;
        case 'browser.page.screenshot':
          result = await this.adapter.captureScreenshot(session, params.fullPage === true);
          break;
        case 'browser.element.inspect':
          result = await this.adapter.inspectElement(session, params.target);
          break;
        case 'browser.element.click':
          result = await this.adapter.clickElement(session, params.target);
          break;
        case 'browser.element.fill':
          result = await this.adapter.fillElement(session, params.target, params.value);
          break;
        case 'browser.element.select':
          result = await this.adapter.selectElement(session, params.target, String(params.value ?? ''));
          break;
        case 'browser.element.check':
          result = await this.adapter.setChecked(session, params.target, true);
          break;
        case 'browser.element.uncheck':
          result = await this.adapter.setChecked(session, params.target, false);
          break;
        case 'browser.wait.load_state':
          result = await this.adapter.waitFor(session, 'load_state', params);
          break;
        case 'browser.wait.selector':
          result = await this.adapter.waitFor(session, 'selector', params);
          break;
        case 'browser.wait.text':
          result = await this.adapter.waitFor(session, 'text', params);
          break;
        case 'browser.download.inspect': {
          const downloads = this.evidence.listDownloads(session.info.sessionId);
          result = {
            outcome: 'completed' as const,
            data: { downloads },
            flags: [],
            targetDescription: 'download.inspect',
            beforeState: null,
            afterState: `${downloads.length} isolated download(s)`,
            screenshotRef: null,
            downloadRef: null,
            verification: {
              method: 'download_list_check',
              verified: true,
              summary: `Listed ${downloads.length} isolated download(s).`,
              evidenceRefs: downloads.map((d) => `download:${d.downloadId}`),
            },
          };
          break;
        }
        case 'browser.download.prepare':
          result = await this.adapter.prepareDownload(session, params.target);
          break;
        default:
          throw new CompanionSecurityError('UNKNOWN_COMMAND', `Unsupported command "${rawCmd}".`, 400);
      }

      const origin = session.info.currentUrl ? new URL(session.info.currentUrl).origin : null;
      const evidenceRecord = this.evidence.recordEvidence({
        actionId,
        sessionId: session.info.sessionId,
        timestamp: Date.now(),
        origin,
        actionType: rawCmd,
        targetDescription: result.targetDescription,
        beforeState: result.beforeState,
        afterState: result.afterState,
        screenshotRef: result.screenshotRef,
        downloadRef: result.downloadRef,
        outcome: result.outcome,
        verificationSummary: result.verification.summary,
        untrustedFlags: result.flags,
      });
      session.info.evidenceCount += 1;

      return {
        ok: result.outcome === 'completed' || result.outcome === 'partially_completed',
        outcome: result.outcome,
        command: rawCmd,
        actionId,
        untrusted: true,
        flags: result.flags.length > 0 ? result.flags : undefined,
        data: result.data,
        evidence: evidenceRecord,
        verification: result.verification,
      };
    } catch (err) {
      if (err instanceof CompanionSecurityError) {
        return {
          ok: false,
          outcome: mapSecurityErrorOutcome(err.code),
          command: rawCmd,
          actionId,
          untrusted: true,
          error: {
            code: err.code,
            message: err.message,
            retryable: false,
          },
        };
      }
      const msg = sanitizeText(err instanceof Error ? err.message : String(err), 400).text;
      const isTimeout = /timeout|timed out/i.test(msg);
      return {
        ok: false,
        outcome: isTimeout ? 'timed_out' : 'failed',
        command: rawCmd,
        actionId,
        untrusted: true,
        error: {
          code: isTimeout ? 'ACTION_TIMEOUT' : 'PLAYWRIGHT_ERROR',
          message: msg,
          retryable: isTimeout,
        },
      };
    } finally {
      this.activeTaskCount = Math.max(0, this.activeTaskCount - 1);
    }
  }
}
