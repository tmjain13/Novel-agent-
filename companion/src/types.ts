export type CompanionOutcome =
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'blocked_by_permission'
  | 'awaiting_approval'
  | 'not_verifiable'
  | 'timed_out'
  | 'ambiguous_target';

export type BrowserCommandName =
  | 'browser.launch'
  | 'browser.session.create'
  | 'browser.session.status'
  | 'browser.session.list'
  | 'browser.session.close'
  | 'browser.navigate'
  | 'browser.back'
  | 'browser.forward'
  | 'browser.reload'
  | 'browser.page.title'
  | 'browser.page.url'
  | 'browser.page.snapshot'
  | 'browser.page.text'
  | 'browser.page.links'
  | 'browser.page.headings'
  | 'browser.page.find_text'
  | 'browser.page.metadata'
  | 'browser.page.screenshot'
  | 'browser.element.inspect'
  | 'browser.element.click'
  | 'browser.element.fill'
  | 'browser.element.select'
  | 'browser.element.check'
  | 'browser.element.uncheck'
  | 'browser.wait.load_state'
  | 'browser.wait.selector'
  | 'browser.wait.text'
  | 'browser.download.inspect'
  | 'browser.download.prepare';

export type ElementTargetStrategy =
  | 'role'
  | 'label'
  | 'placeholder'
  | 'text'
  | 'testId'
  | 'css';

export interface ElementTarget {
  strategy: ElementTargetStrategy;
  value: string;
  role?: string;
  name?: string;
  exact?: boolean;
}

export interface CompanionLimits {
  maxActiveSessions: number;
  maxConcurrentTasks: number;
  navigationTimeoutMs: number;
  actionTimeoutMs: number;
  sessionIdleTimeoutMs: number;
  sessionTtlMs: number;
  maxScreenshotBytes: number;
  maxExtractedTextBytes: number;
  maxDownloadBytes: number;
  maxRequestBodyBytes: number;
  pairingChallengeTtlMs: number;
  timestampSkewMs: number;
  maxNonces: number;
  maxEvidencePerSession: number;
}

export interface CompanionConfig {
  host: string;
  port: number;
  allowedPwaOrigins: string[];
  headless: boolean;
  allowLocalhostForDev: boolean;
  downloadRootDir?: string;
  limits: CompanionLimits;
}

export interface BrowserSessionInfo {
  sessionId: string;
  userId: string;
  clientId: string;
  status: 'ready' | 'busy' | 'expired' | 'revoked' | 'closed' | 'crashed';
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  allowedOrigins: string[];
  allowLocalhostForDev: boolean;
  permissionScope: 'read-only' | 'read-write';
  currentUrl: string | null;
  pageTitle: string | null;
  pageStateHash: string | null;
  isolatedContext: true;
  evidenceCount: number;
  downloadCount: number;
}

export interface CompanionApprovalBinding {
  approvalId: string;
  userId: string;
  clientId: string;
  sessionId: string;
  taskId: string;
  stepId: string;
  capabilityId: string;
  action: BrowserCommandName;
  origin: string;
  targetFingerprint: string;
  inputHash: string;
  pageStateHash: string | null;
  policyVersion: string;
  expiresAt: number;
}

export interface BrowserEvidenceRecord {
  actionId: string;
  sessionId: string;
  timestamp: number;
  origin: string | null;
  actionType: BrowserCommandName;
  targetDescription: string;
  beforeState: string | null;
  afterState: string | null;
  screenshotRef: {
    artifactId: string;
    mimeType: 'image/png';
    byteLength: number;
    sha256: string;
  } | null;
  downloadRef: {
    downloadId: string;
    safeFileName: string;
    byteLength: number;
    sha256: string;
    isolatedPath: string;
  } | null;
  outcome: CompanionOutcome;
  verificationSummary: string;
  untrustedFlags: string[];
}

export interface CompanionCommandRequest {
  command: BrowserCommandName;
  sessionId?: string;
  taskId?: string;
  stepId?: string;
  userId?: string;
  clientId?: string;
  params?: Record<string, unknown>;
  approval?: CompanionApprovalBinding;
}

export interface CompanionCommandResponse<T = unknown> {
  ok: boolean;
  outcome: CompanionOutcome;
  command: BrowserCommandName;
  actionId: string;
  untrusted: boolean;
  flags?: string[];
  data?: T;
  evidence?: BrowserEvidenceRecord;
  verification?: {
    method: string;
    verified: boolean;
    summary: string;
    evidenceRefs: string[];
  };
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface PairingChallengeView {
  challengeId: string;
  expiresAt: number;
  host: string;
  port: number;
}

export interface PairingSessionResult {
  companionSessionId: string;
  sessionSecret: string;
  expiresAt: number;
  boundOrigin: string;
}

export interface DownloadArtifactRecord {
  downloadId: string;
  sessionId: string;
  safeFileName: string;
  suggestedFileName: string;
  origin: string;
  byteLength: number;
  sha256: string;
  isolatedPath: string;
  downloadedAt: number;
  requiresUserApprovalToExport: true;
}

export interface ScreenshotArtifactRecord {
  artifactId: string;
  sessionId: string;
  mimeType: 'image/png';
  byteLength: number;
  sha256: string;
  base64Png: string;
  capturedAt: number;
}
