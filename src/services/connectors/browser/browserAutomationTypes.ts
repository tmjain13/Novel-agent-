/**
 * Phase 4 Browser Automation Architecture Assessment & Future Adapter Contract.
 *
 * IMPORTANT: Browser automation is NOT implemented in Phase 4 and is NOT simulated with fetch().
 * This module defines the future-compatible interface for Phase 5+ if a user explicitly installs
 * and authorizes a local Node/Playwright/CDP companion process.
 */

export const BROWSER_AUTOMATION_STATUS = 'optional_local_companion_implemented' as const;

export const BROWSER_PWA_LIMITATIONS = [
  'A browser PWA cannot launch headless Chromium, control other tabs, or bypass Same-Origin Policy / CORS on its own.',
  'Playwright browser automation runs through the optional user-started Local Execution Companion bound strictly to 127.0.0.1.',
  'No arbitrary JavaScript evaluation (page.evaluate), shell execution, or personal browser profile access is permitted.',
  'Every mutating browser action (click, fill, select, check, uncheck, download) requires explicit single-use human approval.',
] as const;

export type BrowserAutomationBackend = 'playwright_local_companion' | 'cdp_local_companion';

export interface BrowserSessionDescriptor {
  sessionId: string;
  backend: BrowserAutomationBackend;
  status: 'disconnected' | 'ready' | 'navigating' | 'awaiting_human_confirmation' | 'closed';
  currentUrl: string | null;
  startedAt: number;
  isolatedContext: true;
}

export interface BrowserScreenshotArtifact {
  artifactId: string;
  sessionId: string;
  mimeType: 'image/png' | 'image/jpeg';
  byteLength: number;
  sha256: string;
  capturedAt: number;
}

export interface BrowserDomInspectionResult {
  url: string;
  title: string;
  interactiveElementCount: number;
  truncatedHtmlPreview: string;
  untrusted: true;
}

export interface BrowserFormDraft {
  formSelector: string;
  fields: Array<{ name: string; previewValue: string; sensitive: boolean }>;
  submitted: false;
  requiresHumanConfirmation: true;
}

/**
 * Future-compatible adapter contract for Phase 5+ local companion implementation.
 * Intentionally contains no concrete runtime class in Phase 4.
 */
export interface BrowserAutomationAdapter {
  readonly backend: BrowserAutomationBackend;
  startSession(options: { allowedHosts: string[]; headless: boolean }): Promise<BrowserSessionDescriptor>;
  navigate(sessionId: string, url: string): Promise<{ url: string; httpStatus: number }>;
  inspectDom(sessionId: string): Promise<BrowserDomInspectionResult>;
  captureScreenshot(sessionId: string): Promise<BrowserScreenshotArtifact>;
  prepareFormFill(sessionId: string, formSelector: string, values: Record<string, string>): Promise<BrowserFormDraft>;
  confirmAndSubmit(sessionId: string, approvalId: string): Promise<{ submitted: boolean }>;
  closeSession(sessionId: string): Promise<void>;
}
