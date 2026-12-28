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
import { verifyBrowserOutcome } from '../../agent/executionVerifiers';
import {
  BrowserCompanionClient,
  CompanionApprovalPayload,
  defaultBrowserCompanionClient,
} from './browserCompanionClient';

export const BROWSER_COMPANION_CONNECTOR_ID = 'browser.companion';
export const BROWSER_COMPANION_NAMESPACE = 'browser.companion';

const HIGH_RISK_PATTERN = /\b(pay|purchase|checkout|buy|transfer|delete|remove account|password|security|publish|submit|transfer|send money|wire)\b/i;

function inferBrowserRisk(operation: string, input: Record<string, unknown>, baseRisk: RiskLevel): RiskLevel {
  const combined = `${operation} ${JSON.stringify(input ?? {})}`;
  if (HIGH_RISK_PATTERN.test(combined)) {
    return RiskLevel.High;
  }
  return baseRisk;
}

function mapCompanionOutcomeToVerification(outcome: string): VerificationStatus {
  switch (outcome) {
    case 'completed':
      return VerificationStatus.Completed;
    case 'partially_completed':
      return VerificationStatus.PartiallyCompleted;
    case 'blocked_by_permission':
    case 'awaiting_approval':
      return VerificationStatus.BlockedByPermission;
    case 'not_verifiable':
      return VerificationStatus.NotVerifiable;
    default:
      return VerificationStatus.Failed;
  }
}

const ELEMENT_TARGET_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['strategy', 'value'],
  properties: {
    strategy: {
      type: 'string' as const,
      enum: ['role', 'label', 'placeholder', 'text', 'testId', 'css'],
    },
    value: { type: 'string' as const, minLength: 1, maxLength: 300 },
    role: { type: 'string' as const, maxLength: 64 },
    name: { type: 'string' as const, maxLength: 120 },
    exact: { type: 'boolean' as const },
  },
};

function makeCapSpec(
  operation: string,
  command: string,
  name: string,
  description: string,
  opts: {
    accessMode: CapabilityAccessMode;
    riskLevel: RiskLevel;
    requiresApproval: boolean;
    reversible: boolean;
    idempotent: boolean;
    inputSchema: ConnectorCapabilitySpec['inputSchema'];
    verificationMethod: string;
    tags: string[];
  }
): ConnectorCapabilitySpec {
  return {
    id: `${BROWSER_COMPANION_NAMESPACE}.${operation}`,
    name,
    description,
    version: '1.0.0',
    category: 'browser',
    operation: command,
    inputSchema: opts.inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    riskLevel: opts.riskLevel,
    accessMode: opts.accessMode,
    requiredScopes: [`browser:${opts.accessMode}`],
    requiresAuthentication: true,
    requiresApproval: opts.requiresApproval,
    reversible: opts.reversible,
    idempotent: opts.idempotent,
    supportsCancellation: true,
    timeoutMs: 30_000,
    retryPolicy: {
      maxAttempts: opts.idempotent ? 2 : 1,
      backoffMs: 500,
      retryableErrors: opts.idempotent ? ['EXECUTION_TIMEOUT'] : [],
    },
    verificationMethod: opts.verificationMethod,
    availability: CapabilityAvailability.Disconnected,
    limitations: [
      'Requires the optional user-started Local Execution Companion paired over 127.0.0.1 loopback.',
      'No arbitrary JavaScript evaluation (page.evaluate), shell commands, or cookie extraction.',
    ],
    tags: ['browser', 'companion', ...opts.tags],
  };
}

export const BROWSER_COMPANION_CAPABILITIES: ConnectorCapabilitySpec[] = [
  makeCapSpec('session.create', 'browser.session.create', 'Create Isolated Browser Session', 'Open an isolated Playwright browser context restricted to approved origins.', {
    accessMode: CapabilityAccessMode.Execute,
    riskLevel: RiskLevel.Low,
    requiresApproval: true,
    reversible: true,
    idempotent: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['allowedOrigins'],
      properties: {
        allowedOrigins: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', maxLength: 240 } },
        permissionScope: { type: 'string', enum: ['read-only', 'read-write'] },
        allowLocalhostForDev: { type: 'boolean' },
      },
    },
    verificationMethod: 'session_context_check',
    tags: ['lifecycle', 'session'],
  }),
  makeCapSpec('session.list', 'browser.session.list', 'List Active Browser Sessions', 'List active isolated browser sessions inside the local companion.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    verificationMethod: 'session_list_check',
    tags: ['lifecycle', 'read'],
  }),
  makeCapSpec('session.close', 'browser.session.close', 'Close Browser Session', 'Close an isolated browser session and clear its temporary evidence/downloads.', {
    accessMode: CapabilityAccessMode.Execute,
    riskLevel: RiskLevel.Low,
    requiresApproval: true,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 120 } },
    },
    verificationMethod: 'session_close_check',
    tags: ['lifecycle', 'close'],
  }),
  makeCapSpec('navigate', 'browser.navigate', 'Navigate Browser Page', 'Navigate an isolated session to an approved HTTPS origin URL.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'url'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        url: { type: 'string', minLength: 1, maxLength: 2048 },
      },
    },
    verificationMethod: 'navigation_url_title_status_check',
    tags: ['navigation', 'read'],
  }),
  makeCapSpec('page.snapshot', 'browser.page.snapshot', 'Inspect Page Snapshot', 'Extract a bounded, sanitized untrusted page snapshot (title, URL, text preview, interactive counts).', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 120 } },
    },
    verificationMethod: 'dom_snapshot_read',
    tags: ['inspection', 'read'],
  }),
  makeCapSpec('page.text', 'browser.page.text', 'Read Visible Page Text', 'Extract bounded, sanitized visible body text marked as untrusted.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 120 } },
    },
    verificationMethod: 'dom_body_text_read',
    tags: ['inspection', 'read'],
  }),
  makeCapSpec('page.find_text', 'browser.page.find_text', 'Find Visible Page Text', 'Search visible page text safely without page.evaluate(), returning match count and bounded sanitized snippets.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'query'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        query: { type: 'string', minLength: 1, maxLength: 200 },
        caseSensitive: { type: 'boolean' },
      },
    },
    verificationMethod: 'dom_text_search_check',
    tags: ['inspection', 'search', 'read'],
  }),
  makeCapSpec('page.metadata', 'browser.page.metadata', 'Inspect Page Metadata & Challenges', 'Read sanitized URL, title, description, lang, canonical, and passively detect login/CAPTCHA challenges without bypassing them.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 120 } },
    },
    verificationMethod: 'dom_metadata_read',
    tags: ['inspection', 'metadata', 'read'],
  }),
  makeCapSpec('page.screenshot', 'browser.page.screenshot', 'Capture Page Screenshot', 'Capture bounded PNG screenshot with SHA-256 verification metadata.', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        fullPage: { type: 'boolean' },
      },
    },
    verificationMethod: 'screenshot_sha256_check',
    tags: ['evidence', 'screenshot', 'read'],
  }),
  makeCapSpec('element.inspect', 'browser.element.inspect', 'Inspect Target Element', 'Resolve and inspect a unique element using structured accessible targeting (redacts sensitive values).', {
    accessMode: CapabilityAccessMode.Read,
    riskLevel: RiskLevel.Low,
    requiresApproval: false,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'target'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        target: ELEMENT_TARGET_SCHEMA,
      },
    },
    verificationMethod: 'element_inspection_check',
    tags: ['element', 'read'],
  }),
  makeCapSpec('element.click', 'browser.element.click', 'Click Approved Element', 'Click a uniquely resolved visible element (requires single-use human approval).', {
    accessMode: CapabilityAccessMode.Write,
    riskLevel: RiskLevel.Medium,
    requiresApproval: true,
    reversible: false,
    idempotent: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'target'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        target: ELEMENT_TARGET_SCHEMA,
      },
    },
    verificationMethod: 'click_state_change_check',
    tags: ['interaction', 'approval'],
  }),
  makeCapSpec('element.fill', 'browser.element.fill', 'Fill Approved Input Field', 'Fill a uniquely resolved visible input field (redacts password inputs; requires single-use human approval).', {
    accessMode: CapabilityAccessMode.Write,
    riskLevel: RiskLevel.Medium,
    requiresApproval: true,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'target', 'value'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        target: ELEMENT_TARGET_SCHEMA,
        value: { type: 'string', maxLength: 5000 },
      },
    },
    verificationMethod: 'form_fill_value_check',
    tags: ['interaction', 'approval'],
  }),
  makeCapSpec('element.select', 'browser.element.select', 'Select Option in Approved Element', 'Select an option in a uniquely resolved <select> element (requires single-use human approval).', {
    accessMode: CapabilityAccessMode.Write,
    riskLevel: RiskLevel.Medium,
    requiresApproval: true,
    reversible: true,
    idempotent: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'target', 'value'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        target: ELEMENT_TARGET_SCHEMA,
        value: { type: 'string', maxLength: 500 },
      },
    },
    verificationMethod: 'select_value_check',
    tags: ['interaction', 'approval'],
  }),
  makeCapSpec('download.prepare', 'browser.download.prepare', 'Prepare Isolated Download', 'Trigger a user-approved download into isolated companion temp storage with SHA-256 checksum.', {
    accessMode: CapabilityAccessMode.Write,
    riskLevel: RiskLevel.Medium,
    requiresApproval: true,
    reversible: true,
    idempotent: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'target'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 120 },
        target: ELEMENT_TARGET_SCHEMA,
      },
    },
    verificationMethod: 'download_checksum_check',
    tags: ['download', 'approval'],
  }),
];

export interface BrowserCompanionConnectorOptions {
  resolveApprovalBinding?: (req: {
    approvalId: string;
    command: string;
    sessionId?: string;
    taskId: string;
    stepId: string;
    userId: string;
    clientId: string;
    capabilityId: string;
    params: Record<string, unknown>;
  }) => Promise<CompanionApprovalPayload | undefined>;
}

export function createBrowserCompanionConnector(
  client: BrowserCompanionClient = defaultBrowserCompanionClient,
  options?: BrowserCompanionConnectorOptions
): UniversalConnector {
  let connected = false;

  return {
    connectorId: BROWSER_COMPANION_CONNECTOR_ID,
    name: 'Local Browser Automation Companion',
    version: '1.0.0',
    provider: 'Optional Local Playwright Companion',
    namespace: BROWSER_COMPANION_NAMESPACE,
    trusted: false,
    executionEnvironment: CapabilityExecutionEnvironment.LocalCompanion,
    capabilities: BROWSER_COMPANION_CAPABILITIES,
    limitations: [
      'Optional companion process must be started manually by the user on 127.0.0.1.',
      'Requires explicit one-time pairing confirmation before any browser command runs.',
      'All webpage content is wrapped as untrusted data; mutating actions require single-use human approval.',
      'Zero arbitrary page.evaluate(), shell commands, or personal Chrome profile access.',
    ],
    getAuthenticationStatus() {
      return client.isPaired() ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.RequiresAuth;
    },
    async initialize() {},
    async healthCheck() {
      const status = await client.checkHealth();
      const healthy = status.running && status.paired;
      connected = healthy;
      return {
        connectorId: BROWSER_COMPANION_CONNECTOR_ID,
        healthy,
        status: healthy ? ConnectorStatus.Connected : ConnectorStatus.Disconnected,
        authenticationStatus: status.paired ? ConnectorAuthStatus.Connected : ConnectorAuthStatus.RequiresAuth,
        checkedAt: status.checkedAt,
        message: status.message,
        details: {
          running: status.running,
          paired: status.paired,
          port: status.port,
          activeBrowserSessions: status.activeBrowserSessions,
        },
      };
    },
    async connect() {
      return this.healthCheck();
    },
    async disconnect() {
      connected = false;
      await client.disconnect();
    },
    async execute(req) {
      if (!client.isPaired() || !connected) {
        throw new ExecutionError(
          ExecutionErrorCode.CAPABILITY_UNAVAILABLE,
          'Local Execution Companion is offline or unpaired. Start and pair it in Settings → Local Execution Companion.',
          { retryable: false }
        );
      }

      const command = req.operation.startsWith('browser.') ? req.operation : `browser.${req.operation}`;
      const effectiveRisk = inferBrowserRisk(command, req.input, req.permissionDecision.riskLevel);
      void effectiveRisk;

      const sessionId = typeof req.input.sessionId === 'string' ? req.input.sessionId : undefined;
      const params = { ...req.input };
      delete params.sessionId;

      let approval: CompanionApprovalPayload | undefined;
      if (req.approvalId && options?.resolveApprovalBinding) {
        approval = await options.resolveApprovalBinding({
          approvalId: req.approvalId,
          command,
          sessionId,
          taskId: req.taskId,
          stepId: req.stepId,
          userId: req.userId,
          clientId: req.clientId,
          capabilityId: req.capabilityId,
          params,
        });
      }

      const res = await client.executeCommand(
        {
          command,
          sessionId,
          taskId: req.taskId,
          stepId: req.stepId,
          userId: req.userId,
          clientId: req.clientId,
          params,
          approval,
        },
        req.signal
      );

      if (!res.ok) {
        const code =
          res.outcome === 'awaiting_approval'
            ? ExecutionErrorCode.APPROVAL_REQUIRED
            : res.outcome === 'blocked_by_permission'
              ? ExecutionErrorCode.PERMISSION_REQUIRED
              : res.outcome === 'timed_out'
                ? ExecutionErrorCode.EXECUTION_TIMEOUT
                : ExecutionErrorCode.INTERNAL_EXECUTION_ERROR;
        throw new ExecutionError(code, res.error?.message || `Companion command "${command}" failed (${res.outcome}).`, {
          retryable: res.error?.retryable === true,
          details: { outcome: res.outcome, command },
        });
      }

      const wrapped = wrapUntrustedToolOutput(`browser.companion:${command}`, res);
      return {
        raw: res,
        envelope: wrapped.envelope,
        schemaValid: wrapped.schemaValid,
        verificationRef: res.verification
          ? {
              outcome: mapCompanionOutcomeToVerification(res.outcome),
              method: res.verification.method,
              evidenceRefs: res.verification.evidenceRefs,
              explanation: res.verification.summary,
            }
          : undefined,
      };
    },
    async verify(req, result) {
      const obj = (result.raw && typeof result.raw === 'object' ? result.raw : {}) as Record<string, unknown>;
      const dataObj = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;
      if (dataObj.authChallengeDetected === true) {
        return verifyBrowserOutcome(req.operation, dataObj);
      }
      if (result.verificationRef) return result.verificationRef;
      const outcome = typeof obj.outcome === 'string' ? obj.outcome : 'not_verifiable';
      if (outcome === 'completed') {
        return verifyBrowserOutcome(req.operation, dataObj);
      }
      return {
        outcome: mapCompanionOutcomeToVerification(outcome),
        method: 'companion_independent_check',
        evidenceRefs: [`connector:${BROWSER_COMPANION_CONNECTOR_ID}`, `op:${req.operation}`],
        explanation: `Companion reported outcome "${outcome}".`,
      };
    },
    async dispose() {
      connected = false;
      await client.disconnect();
    },
  };
}
