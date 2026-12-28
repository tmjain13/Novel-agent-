import type { Locator, Page } from 'playwright';
import { EvidenceManager } from './evidenceManager.ts';
import { CompanionSecurityError, sanitizeText, sha256Hex, validateBrowserTargetUrl } from './security.ts';
import { ActiveBrowserSession } from './sessionManager.ts';
import {
  CompanionLimits,
  CompanionOutcome,
  ElementTarget,
  ElementTargetStrategy,
} from './types.ts';

export interface AdapterResult<T = unknown> {
  outcome: CompanionOutcome;
  data: T;
  flags: string[];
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
  verification: {
    method: string;
    verified: boolean;
    summary: string;
    evidenceRefs: string[];
  };
}

const VALID_STRATEGIES = new Set<ElementTargetStrategy>([
  'role',
  'label',
  'placeholder',
  'text',
  'testId',
  'css',
]);

export function parseElementTarget(raw: unknown): ElementTarget {
  if (!raw || typeof raw !== 'object') {
    throw new CompanionSecurityError('INVALID_TARGET', 'Element target object is required.', 400);
  }
  const obj = raw as Record<string, unknown>;
  const strategy = String(obj.strategy ?? '') as ElementTargetStrategy;
  const value = typeof obj.value === 'string' ? obj.value.trim() : '';
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new CompanionSecurityError('INVALID_TARGET', `Unsupported target strategy "${strategy}".`, 400);
  }
  if (!value && !(strategy === 'role' && typeof obj.role === 'string')) {
    throw new CompanionSecurityError('INVALID_TARGET', 'Target value is required.', 400);
  }
  if (value.length > 300) {
    throw new CompanionSecurityError('INVALID_TARGET', 'Target value exceeds 300 characters.', 400);
  }
  return {
    strategy,
    value,
    role: typeof obj.role === 'string' ? obj.role.trim() : undefined,
    name: typeof obj.name === 'string' ? obj.name.trim() : undefined,
    exact: typeof obj.exact === 'boolean' ? obj.exact : undefined,
  };
}

function buildLocator(page: Page, target: ElementTarget): Locator {
  switch (target.strategy) {
    case 'role': {
      const role = (target.role || target.value) as Parameters<Page['getByRole']>[0];
      return page.getByRole(role, target.name ? { name: target.name, exact: target.exact } : undefined);
    }
    case 'label':
      return page.getByLabel(target.value, { exact: target.exact });
    case 'placeholder':
      return page.getByPlaceholder(target.value, { exact: target.exact });
    case 'text':
      return page.getByText(target.value, { exact: target.exact });
    case 'testId':
      return page.getByTestId(target.value);
    case 'css':
      return page.locator(target.value);
  }
}

export function describeTarget(target: ElementTarget): string {
  if (target.strategy === 'role') {
    return `role=${target.role || target.value}${target.name ? ` name="${target.name}"` : ''}`;
  }
  return `${target.strategy}="${target.value}"`;
}

export interface PageChallengeReport {
  loginRequired: boolean;
  captchaDetected: boolean;
  securityChallengeDetected: boolean;
  authChallengeDetected: boolean;
  reasons: string[];
}

const CAPTCHA_PHRASE_RE = /\b(captcha|verify you are human|i am not a robot|security check|checking your browser|attention required|cloudflare turnstile|recaptcha|hcaptcha)\b/i;
const LOGIN_PHRASE_RE = /\b(sign in|log in|login required|two-factor|2fa|one-time passcode|enter your password|authentication required|session expired)\b/i;

/**
 * Passively detects login walls, CAPTCHAs, and security challenges using Playwright locators only.
 * Never executes arbitrary page.evaluate() and NEVER attempts to bypass any challenge.
 */
export async function detectPageChallenges(page: Page): Promise<PageChallengeReport> {
  const reasons: string[] = [];
  let loginRequired = false;
  let captchaDetected = false;
  let securityChallengeDetected = false;

  try {
    const passwordFields = await page.locator('input[type="password"]').count();
    if (passwordFields > 0) {
      loginRequired = true;
      reasons.push('password_input_present');
    }
  } catch {
    // Ignore transient frame detach errors
  }

  try {
    const captchaSelectors = [
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="challenges.cloudflare.com"]',
      '.g-recaptcha',
      '.h-captcha',
      '.cf-turnstile',
      '[data-sitekey]',
    ].join(', ');
    const captchaNodes = await page.locator(captchaSelectors).count();
    if (captchaNodes > 0) {
      captchaDetected = true;
      reasons.push('captcha_widget_present');
    }
  } catch {
    // Ignore transient frame detach errors
  }

  try {
    const title = await page.title().catch(() => '');
    const snippet = (await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')).slice(0, 4_000);
    const combined = `${title}\n${snippet}`;
    if (CAPTCHA_PHRASE_RE.test(combined)) {
      securityChallengeDetected = true;
      if (/captcha|recaptcha|hcaptcha|turnstile/i.test(combined)) {
        captchaDetected = true;
      }
      reasons.push('security_challenge_text_detected');
    }
    if (LOGIN_PHRASE_RE.test(title) || (loginRequired && LOGIN_PHRASE_RE.test(snippet))) {
      loginRequired = true;
      reasons.push('login_prompt_detected');
    }
  } catch {
    // Ignore read errors during navigation transitions
  }

  const authChallengeDetected = loginRequired || captchaDetected || securityChallengeDetected;
  return {
    loginRequired,
    captchaDetected,
    securityChallengeDetected,
    authChallengeDetected,
    reasons: Array.from(new Set(reasons)),
  };
}

/**
 * Computes a deterministic page-state hash for approval invalidation if the page changes.
 * Reads only non-sensitive metadata (origin, pathname, title, interactive element count).
 */
export async function computePageStateHash(page: Page): Promise<string | null> {
  try {
    const rawUrl = page.url();
    if (!rawUrl || rawUrl === 'about:blank') return null;
    const parsed = new URL(rawUrl);
    const title = await page.title();
    const interactiveCount = await page.locator('a, button, input, select, textarea, [role="button"]').count();
    const formCount = await page.locator('form').count();
    return sha256Hex(`${parsed.origin}|${parsed.pathname}|${title}|${interactiveCount}|${formCount}`).slice(0, 32);
  } catch {
    return null;
  }
}

/**
 * Real Playwright automation adapter with deterministic element targeting,
 * strict uniqueness enforcement, password redaction, untrusted content sanitization,
 * isolated downloads, and independent post-action verification.
 * Exposes ZERO arbitrary page.evaluate() or shell execution.
 */
export class PlaywrightAdapter {
  private readonly limits: CompanionLimits;
  private readonly evidence: EvidenceManager;

  constructor(options: { limits: CompanionLimits; evidence: EvidenceManager }) {
    this.limits = options.limits;
    this.evidence = options.evidence;
  }

  async syncSessionState(session: ActiveBrowserSession): Promise<void> {
    const rawUrl = session.page.url();
    if (!rawUrl || rawUrl === 'about:blank') {
      session.info.currentUrl = null;
      session.info.pageTitle = null;
      session.info.pageStateHash = null;
      return;
    }
    session.info.currentUrl = rawUrl;
    try {
      session.info.pageTitle = sanitizeText(await session.page.title(), 500).text;
    } catch {
      session.info.pageTitle = null;
    }
    session.info.pageStateHash = await computePageStateHash(session.page);
  }

  private async resolveUniqueElement(page: Page, target: ElementTarget, requireVisible = true): Promise<Locator> {
    const locator = buildLocator(page, target);
    const count = await locator.count();
    if (count === 0) {
      throw new CompanionSecurityError('ELEMENT_NOT_FOUND', `No element matched ${describeTarget(target)}.`, 404);
    }
    if (count > 1) {
      throw new CompanionSecurityError(
        'AMBIGUOUS_TARGET',
        `Ambiguous target: ${count} elements matched ${describeTarget(target)}. Provide a more specific accessible role, name, label, or testId.`,
        409
      );
    }
    if (requireVisible) {
      const visible = await locator.isVisible();
      if (!visible) {
        throw new CompanionSecurityError(
          'ELEMENT_HIDDEN',
          `Matched element (${describeTarget(target)}) is not visible.`,
          409
        );
      }
    }
    return locator;
  }

  private async inspectElementAttributes(locator: Locator): Promise<{
    tagName: string;
    role: string | null;
    type: string | null;
    name: string | null;
    disabled: boolean;
    visible: boolean;
    sensitive: boolean;
    valuePreview: string | null;
    text: string;
    flags: string[];
  }> {
    const rawType = (await locator.getAttribute('type'))?.toLowerCase() ?? null;
    const rawName = (await locator.getAttribute('name')) ?? (await locator.getAttribute('aria-label')) ?? null;
    const role = (await locator.getAttribute('role')) ?? null;
    const autocomplete = (await locator.getAttribute('autocomplete'))?.toLowerCase() ?? '';
    const disabled = await locator.isDisabled().catch(() => false);
    const visible = await locator.isVisible().catch(() => false);
    const sensitive =
      rawType === 'password' ||
      autocomplete.includes('password') ||
      autocomplete.includes('cc-') ||
      /password|passwd|secret|cvv|cvc|card|token|api[_-]?key/i.test(rawName ?? '');

    const textRaw = await locator.innerText().catch(() => '');
    const cleanText = sanitizeText(textRaw, 500);
    let valuePreview: string | null = null;
    if (!sensitive) {
      const val = await locator.inputValue().catch(() => null);
      if (val !== null) {
        valuePreview = sanitizeText(val, 200).text;
      }
    } else {
      valuePreview = '[REDACTED]';
    }

    return {
      tagName: role || rawType || 'element',
      role,
      type: rawType,
      name: rawName ? sanitizeText(rawName, 120).text : null,
      disabled,
      visible,
      sensitive,
      valuePreview,
      text: cleanText.text,
      flags: cleanText.flags,
    };
  }

  async navigate(session: ActiveBrowserSession, rawUrl: string): Promise<AdapterResult> {
    const targetUrl = validateBrowserTargetUrl(rawUrl, {
      allowedOrigins: session.info.allowedOrigins,
      allowLocalhostForDev: session.info.allowLocalhostForDev,
      enforceOriginAllowlist: true,
    });
    const before = session.info.currentUrl;
    const response = await session.page.goto(targetUrl.toString(), {
      waitUntil: 'domcontentloaded',
      timeout: this.limits.navigationTimeoutMs,
    });
    const finalRawUrl = session.page.url();
    // Re-validate final URL after any server-side redirect
    const finalUrl = validateBrowserTargetUrl(finalRawUrl, {
      allowedOrigins: session.info.allowedOrigins,
      allowLocalhostForDev: session.info.allowLocalhostForDev,
      enforceOriginAllowlist: true,
    });
    await this.syncSessionState(session);
    const challenges = await detectPageChallenges(session.page);
    const flags: string[] = [];
    if (challenges.authChallengeDetected) flags.push('auth_challenge_detected');
    if (challenges.captchaDetected) flags.push('captcha_detected');
    if (challenges.loginRequired) flags.push('login_required');
    const status = response?.status() ?? 0;
    const verified = finalUrl.origin === targetUrl.origin && status >= 200 && status < 400;
    const summaryBase = `Verified final origin ${finalUrl.origin}, HTTP ${status}, title "${session.info.pageTitle ?? ''}".`;
    return {
      outcome: verified ? 'completed' : 'partially_completed',
      data: {
        url: finalUrl.toString(),
        origin: finalUrl.origin,
        httpStatus: status,
        title: session.info.pageTitle,
        pageStateHash: session.info.pageStateHash,
        ...challenges,
      },
      flags,
      targetDescription: targetUrl.toString(),
      beforeState: before,
      afterState: `${finalUrl.toString()} (HTTP ${status})`,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'navigation_url_title_status_check',
        verified,
        summary: challenges.authChallengeDetected
          ? `${summaryBase} Warning: detected ${challenges.reasons.join(', ')} (human intervention required; never bypassed).`
          : summaryBase,
        evidenceRefs: [
          `url:${finalUrl.toString()}`,
          `http:${status}`,
          ...(challenges.authChallengeDetected ? ['challenge:detected'] : []),
        ],
      },
    };
  }

  async historyNav(session: ActiveBrowserSession, dir: 'back' | 'forward' | 'reload'): Promise<AdapterResult> {
    const before = session.info.currentUrl;
    const opts = { waitUntil: 'domcontentloaded' as const, timeout: this.limits.navigationTimeoutMs };
    if (dir === 'back') await session.page.goBack(opts);
    else if (dir === 'forward') await session.page.goForward(opts);
    else await session.page.reload(opts);

    await this.syncSessionState(session);
    const finalUrl = session.page.url();
    return {
      outcome: 'completed',
      data: { url: finalUrl, title: session.info.pageTitle, pageStateHash: session.info.pageStateHash },
      flags: [],
      targetDescription: `history:${dir}`,
      beforeState: before,
      afterState: finalUrl,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'history_url_check',
        verified: true,
        summary: `Page ${dir} completed; current URL is ${finalUrl}.`,
        evidenceRefs: [`url:${finalUrl}`],
      },
    };
  }

  async inspectPage(
    session: ActiveBrowserSession,
    kind: 'title' | 'url' | 'text' | 'links' | 'headings' | 'snapshot'
  ): Promise<AdapterResult> {
    await this.syncSessionState(session);
    const currentUrl = session.info.currentUrl ?? session.page.url();
    const flags = new Set<string>();

    if (kind === 'title') {
      const clean = sanitizeText(await session.page.title(), 500);
      clean.flags.forEach((f) => flags.add(f));
      return {
        outcome: 'completed',
        data: { title: clean.text, url: currentUrl },
        flags: Array.from(flags),
        targetDescription: 'page.title',
        beforeState: null,
        afterState: clean.text,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'dom_title_read', verified: true, summary: 'Read sanitized document title.', evidenceRefs: [`url:${currentUrl}`] },
      };
    }

    if (kind === 'url') {
      return {
        outcome: 'completed',
        data: { url: currentUrl, pageStateHash: session.info.pageStateHash },
        flags: [],
        targetDescription: 'page.url',
        beforeState: null,
        afterState: currentUrl,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'dom_url_read', verified: true, summary: 'Read current page URL.', evidenceRefs: [`url:${currentUrl}`] },
      };
    }

    if (kind === 'text') {
      const raw = await session.page.locator('body').innerText({ timeout: this.limits.actionTimeoutMs });
      const clean = sanitizeText(raw, this.limits.maxExtractedTextBytes);
      clean.flags.forEach((f) => flags.add(f));
      return {
        outcome: 'completed',
        data: { url: currentUrl, text: clean.text, truncated: clean.truncated },
        flags: Array.from(flags),
        targetDescription: 'page.text',
        beforeState: null,
        afterState: `extracted ${clean.text.length} chars`,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'dom_body_text_read', verified: true, summary: 'Extracted bounded, sanitized visible body text.', evidenceRefs: [`url:${currentUrl}`] },
      };
    }

    if (kind === 'headings') {
      const loc = session.page.locator('h1, h2, h3');
      const count = Math.min(await loc.count(), 50);
      const headings: string[] = [];
      for (let i = 0; i < count; i++) {
        const clean = sanitizeText(await loc.nth(i).innerText().catch(() => ''), 240);
        clean.flags.forEach((f) => flags.add(f));
        if (clean.text) headings.push(clean.text);
      }
      return {
        outcome: 'completed',
        data: { url: currentUrl, headings },
        flags: Array.from(flags),
        targetDescription: 'page.headings',
        beforeState: null,
        afterState: `${headings.length} heading(s)`,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'dom_headings_read', verified: true, summary: `Collected ${headings.length} heading(s).`, evidenceRefs: [`url:${currentUrl}`] },
      };
    }

    if (kind === 'links') {
      const loc = session.page.locator('a[href]');
      const count = Math.min(await loc.count(), 50);
      const links: Array<{ text: string; href: string }> = [];
      for (let i = 0; i < count; i++) {
        const href = (await loc.nth(i).getAttribute('href').catch(() => null)) ?? '';
        if (!href || href.toLowerCase().startsWith('javascript:')) continue;
        const clean = sanitizeText(await loc.nth(i).innerText().catch(() => ''), 120);
        clean.flags.forEach((f) => flags.add(f));
        links.push({ text: clean.text, href: sanitizeText(href, 500).text });
      }
      return {
        outcome: 'completed',
        data: { url: currentUrl, links },
        flags: Array.from(flags),
        targetDescription: 'page.links',
        beforeState: null,
        afterState: `${links.length} link(s)`,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'dom_links_read', verified: true, summary: `Collected ${links.length} safe link(s).`, evidenceRefs: [`url:${currentUrl}`] },
      };
    }

    // Structured snapshot (no arbitrary HTML script dumps, no password values)
    const bodyText = sanitizeText(await session.page.locator('body').innerText().catch(() => ''), Math.min(10_000, this.limits.maxExtractedTextBytes));
    bodyText.flags.forEach((f) => flags.add(f));
    const interactiveCount = await session.page.locator('a, button, input, select, textarea, [role="button"]').count();
    const formCount = await session.page.locator('form').count();
    return {
      outcome: 'completed',
      data: {
        url: currentUrl,
        title: session.info.pageTitle,
        pageStateHash: session.info.pageStateHash,
        interactiveCount,
        formCount,
        textPreview: bodyText.text,
        truncated: bodyText.truncated,
        untrusted: true,
      },
      flags: Array.from(flags),
      targetDescription: 'page.snapshot',
      beforeState: null,
      afterState: `interactive=${interactiveCount} forms=${formCount}`,
      screenshotRef: null,
      downloadRef: null,
      verification: { method: 'dom_snapshot_read', verified: true, summary: 'Captured sanitized structured page snapshot.', evidenceRefs: [`url:${currentUrl}`] },
    };
  }

  async findText(
    session: ActiveBrowserSession,
    rawQuery: unknown,
    caseSensitive = false
  ): Promise<AdapterResult> {
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (!query || query.length > 200) {
      throw new CompanionSecurityError(
        'INVALID_QUERY',
        'Search query must be a non-empty string up to 200 characters.',
        400
      );
    }
    await this.syncSessionState(session);
    const currentUrl = session.info.currentUrl ?? session.page.url();
    const rawBody = await session.page.locator('body').innerText({ timeout: this.limits.actionTimeoutMs });
    const clean = sanitizeText(rawBody, this.limits.maxExtractedTextBytes);
    const haystack = caseSensitive ? clean.text : clean.text.toLowerCase();
    const needle = caseSensitive ? query : query.toLowerCase();

    const snippets: string[] = [];
    let matchCount = 0;
    let searchFrom = 0;
    while (searchFrom <= haystack.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      matchCount += 1;
      if (snippets.length < 10) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(clean.text.length, idx + query.length + 60);
        snippets.push(clean.text.slice(start, end).replace(/\s+/g, ' ').trim());
      }
      searchFrom = idx + Math.max(1, needle.length);
      if (matchCount >= 500) break;
    }

    return {
      outcome: 'completed',
      data: {
        url: currentUrl,
        query: sanitizeText(query, 200).text,
        caseSensitive,
        found: matchCount > 0,
        matchCount,
        snippets,
        truncated: clean.truncated || matchCount >= 500,
        untrusted: true,
      },
      flags: clean.flags,
      targetDescription: `page.find_text:"${sanitizeText(query, 60).text}"`,
      beforeState: null,
      afterState: `${matchCount} match(es)`,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'dom_text_search_check',
        verified: true,
        summary: `Searched visible page text for "${sanitizeText(query, 60).text}": ${matchCount} match(es).`,
        evidenceRefs: [`url:${currentUrl}`, `matches:${matchCount}`],
      },
    };
  }

  async inspectPageMetadata(session: ActiveBrowserSession): Promise<AdapterResult> {
    await this.syncSessionState(session);
    const currentUrl = session.info.currentUrl ?? session.page.url();
    let origin = '';
    try {
      origin = new URL(currentUrl).origin;
    } catch {
      origin = '';
    }
    const flags = new Set<string>();
    const titleClean = sanitizeText(await session.page.title().catch(() => ''), 500);
    titleClean.flags.forEach((f) => flags.add(f));
    const descriptionRaw = await session.page.locator('meta[name="description"]').first().getAttribute('content').catch(() => null);
    const descriptionClean = descriptionRaw ? sanitizeText(descriptionRaw, 500) : null;
    descriptionClean?.flags.forEach((f) => flags.add(f));
    const langRaw = await session.page.locator('html').first().getAttribute('lang').catch(() => null);
    const canonicalRaw = await session.page.locator('link[rel="canonical"]').first().getAttribute('href').catch(() => null);
    const canonical =
      canonicalRaw && /^https?:\/\//i.test(canonicalRaw.trim())
        ? sanitizeText(canonicalRaw.trim(), 500).text
        : null;
    const interactiveCount = await session.page.locator('a, button, input, select, textarea, [role="button"]').count().catch(() => 0);
    const formCount = await session.page.locator('form').count().catch(() => 0);
    const challenges = await detectPageChallenges(session.page);
    if (challenges.authChallengeDetected) flags.add('auth_challenge_detected');
    if (challenges.captchaDetected) flags.add('captcha_detected');
    if (challenges.loginRequired) flags.add('login_required');

    return {
      outcome: 'completed',
      data: {
        url: currentUrl,
        origin,
        title: titleClean.text,
        description: descriptionClean?.text ?? null,
        lang: langRaw ? sanitizeText(langRaw, 32).text : null,
        canonical,
        interactiveCount,
        formCount,
        pageStateHash: session.info.pageStateHash,
        ...challenges,
        untrusted: true,
      },
      flags: Array.from(flags),
      targetDescription: 'page.metadata',
      beforeState: null,
      afterState: `title="${titleClean.text.slice(0, 60)}" forms=${formCount} interactive=${interactiveCount}`,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'dom_metadata_read',
        verified: true,
        summary: challenges.authChallengeDetected
          ? `Collected metadata; detected ${challenges.reasons.join(', ')} (human intervention required).`
          : `Collected sanitized page metadata for ${origin || currentUrl}.`,
        evidenceRefs: [
          `url:${currentUrl}`,
          ...(challenges.authChallengeDetected ? ['challenge:detected'] : []),
        ],
      },
    };
  }

  async captureScreenshot(session: ActiveBrowserSession, fullPage = false): Promise<AdapterResult> {
    await this.syncSessionState(session);
    const pngBuffer = await session.page.screenshot({
      type: 'png',
      fullPage: Boolean(fullPage),
      timeout: this.limits.actionTimeoutMs,
    });
    const artifact = this.evidence.storeScreenshot(session.info.sessionId, pngBuffer);
    return {
      outcome: 'completed',
      data: {
        artifactId: artifact.artifactId,
        mimeType: artifact.mimeType,
        byteLength: artifact.byteLength,
        sha256: artifact.sha256,
        base64Png: artifact.base64Png,
        note: 'Screenshot is supporting visual evidence only; state verification is checked independently.',
      },
      flags: [],
      targetDescription: 'page.screenshot',
      beforeState: null,
      afterState: `png ${artifact.byteLength} bytes`,
      screenshotRef: {
        artifactId: artifact.artifactId,
        mimeType: artifact.mimeType,
        byteLength: artifact.byteLength,
        sha256: artifact.sha256,
      },
      downloadRef: null,
      verification: {
        method: 'screenshot_sha256_check',
        verified: artifact.byteLength > 0,
        summary: `Captured PNG screenshot (${artifact.byteLength} bytes, SHA-256 ${artifact.sha256.slice(0, 12)}…).`,
        evidenceRefs: [`screenshot:${artifact.artifactId}`, `sha256:${artifact.sha256}`],
      },
    };
  }

  async inspectElement(session: ActiveBrowserSession, rawTarget: unknown): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const locator = await this.resolveUniqueElement(session.page, target, false);
    const attrs = await this.inspectElementAttributes(locator);
    return {
      outcome: 'completed',
      data: { target, ...attrs },
      flags: attrs.flags,
      targetDescription: describeTarget(target),
      beforeState: null,
      afterState: `visible=${attrs.visible} disabled=${attrs.disabled}`,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'element_inspection_check',
        verified: true,
        summary: `Inspected unique element matching ${describeTarget(target)}.`,
        evidenceRefs: [`target:${describeTarget(target)}`],
      },
    };
  }

  async clickElement(session: ActiveBrowserSession, rawTarget: unknown): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const beforeUrl = session.page.url();
    const beforeHash = await computePageStateHash(session.page);
    const locator = await this.resolveUniqueElement(session.page, target, true);
    await locator.click({ timeout: this.limits.actionTimeoutMs });
    await session.page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {});
    await this.syncSessionState(session);
    const afterUrl = session.page.url();
    const afterHash = session.info.pageStateHash;
    const stateChanged = afterUrl !== beforeUrl || afterHash !== beforeHash;
    return {
      outcome: stateChanged ? 'completed' : 'partially_completed',
      data: {
        target,
        clicked: true,
        urlBefore: beforeUrl,
        urlAfter: afterUrl,
        pageStateChanged: stateChanged,
        pageStateHash: afterHash,
      },
      flags: [],
      targetDescription: describeTarget(target),
      beforeState: beforeUrl,
      afterState: afterUrl,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'click_state_change_check',
        verified: stateChanged,
        summary: stateChanged
          ? `Click verified via URL/page-state transition (${beforeUrl} -> ${afterUrl}).`
          : 'Click executed without detectable URL or structural page-state change.',
        evidenceRefs: [`url:${afterUrl}`, `target:${describeTarget(target)}`],
      },
    };
  }

  async fillElement(session: ActiveBrowserSession, rawTarget: unknown, rawValue: unknown): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
    if (value.length > 5_000) {
      throw new CompanionSecurityError('VALUE_TOO_LARGE', 'Input fill value exceeds 5,000 characters.', 400);
    }
    const locator = await this.resolveUniqueElement(session.page, target, true);
    const attrs = await this.inspectElementAttributes(locator);
    await locator.fill(value, { timeout: this.limits.actionTimeoutMs });
    const actual = await locator.inputValue({ timeout: this.limits.actionTimeoutMs });
    await this.syncSessionState(session);
    const matched = actual === value;
    return {
      outcome: matched ? 'completed' : 'failed',
      data: {
        target,
        filled: matched,
        sensitive: attrs.sensitive,
        valuePreview: attrs.sensitive ? '[REDACTED]' : sanitizeText(actual, 200).text,
      },
      flags: attrs.sensitive ? ['secrets_redacted'] : [],
      targetDescription: describeTarget(target),
      beforeState: attrs.sensitive ? '[REDACTED]' : attrs.valuePreview,
      afterState: attrs.sensitive ? '[REDACTED]' : sanitizeText(actual, 200).text,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'form_fill_value_check',
        verified: matched,
        summary: matched
          ? attrs.sensitive
            ? 'Verified sensitive field updated (value redacted).'
            : 'Verified target field contains expected value.'
          : 'Field value did not match expected input after fill.',
        evidenceRefs: [`target:${describeTarget(target)}`],
      },
    };
  }

  async selectElement(session: ActiveBrowserSession, rawTarget: unknown, value: string): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const locator = await this.resolveUniqueElement(session.page, target, true);
    await locator.selectOption(String(value), { timeout: this.limits.actionTimeoutMs });
    const actual = await locator.inputValue({ timeout: this.limits.actionTimeoutMs });
    await this.syncSessionState(session);
    const matched = actual === String(value);
    return {
      outcome: matched ? 'completed' : 'failed',
      data: { target, selectedValue: sanitizeText(actual, 200).text },
      flags: [],
      targetDescription: describeTarget(target),
      beforeState: null,
      afterState: sanitizeText(actual, 200).text,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'select_value_check',
        verified: matched,
        summary: matched ? 'Verified selected option matches target value.' : 'Selected option mismatch.',
        evidenceRefs: [`target:${describeTarget(target)}`],
      },
    };
  }

  async setChecked(session: ActiveBrowserSession, rawTarget: unknown, checked: boolean): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const locator = await this.resolveUniqueElement(session.page, target, true);
    if (checked) await locator.check({ timeout: this.limits.actionTimeoutMs });
    else await locator.uncheck({ timeout: this.limits.actionTimeoutMs });
    const actual = await locator.isChecked({ timeout: this.limits.actionTimeoutMs });
    await this.syncSessionState(session);
    const matched = actual === checked;
    return {
      outcome: matched ? 'completed' : 'failed',
      data: { target, checked: actual },
      flags: [],
      targetDescription: describeTarget(target),
      beforeState: null,
      afterState: `checked=${actual}`,
      screenshotRef: null,
      downloadRef: null,
      verification: {
        method: 'checkbox_state_check',
        verified: matched,
        summary: matched ? `Verified element checked=${actual}.` : `Expected checked=${checked} but observed ${actual}.`,
        evidenceRefs: [`target:${describeTarget(target)}`],
      },
    };
  }

  async waitFor(
    session: ActiveBrowserSession,
    kind: 'load_state' | 'selector' | 'text',
    params: Record<string, unknown>
  ): Promise<AdapterResult> {
    const timeoutMs = Math.min(
      typeof params.timeoutMs === 'number' ? Math.max(500, params.timeoutMs) : this.limits.actionTimeoutMs,
      this.limits.actionTimeoutMs
    );
    if (kind === 'load_state') {
      const state = params.state === 'networkidle' || params.state === 'load' ? params.state : 'domcontentloaded';
      await session.page.waitForLoadState(state, { timeout: timeoutMs });
      return {
        outcome: 'completed',
        data: { state, url: session.page.url() },
        flags: [],
        targetDescription: `wait.load_state:${state}`,
        beforeState: null,
        afterState: state,
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'wait_load_state_check', verified: true, summary: `Reached load state "${state}".`, evidenceRefs: [`state:${state}`] },
      };
    }
    if (kind === 'selector') {
      const selector = String(params.selector ?? '');
      await session.page.locator(selector).first().waitFor({ state: 'visible', timeout: timeoutMs });
      return {
        outcome: 'completed',
        data: { selector, visible: true },
        flags: [],
        targetDescription: `wait.selector:${selector}`,
        beforeState: null,
        afterState: 'visible',
        screenshotRef: null,
        downloadRef: null,
        verification: { method: 'wait_selector_check', verified: true, summary: `Selector "${selector}" became visible.`, evidenceRefs: [`selector:${selector}`] },
      };
    }
    const text = String(params.text ?? '');
    await session.page.getByText(text).first().waitFor({ state: 'visible', timeout: timeoutMs });
    return {
      outcome: 'completed',
      data: { text: sanitizeText(text, 200).text, visible: true },
      flags: [],
      targetDescription: `wait.text:${sanitizeText(text, 80).text}`,
      beforeState: null,
      afterState: 'visible',
      screenshotRef: null,
      downloadRef: null,
      verification: { method: 'wait_text_check', verified: true, summary: 'Expected text became visible.', evidenceRefs: ['wait:text'] },
    };
  }

  async prepareDownload(session: ActiveBrowserSession, rawTarget: unknown): Promise<AdapterResult> {
    const target = parseElementTarget(rawTarget);
    const locator = await this.resolveUniqueElement(session.page, target, true);
    const [download] = await Promise.all([
      session.page.waitForEvent('download', { timeout: this.limits.navigationTimeoutMs }),
      locator.click({ timeout: this.limits.actionTimeoutMs }),
    ]);
    const downloadUrl = download.url();
    const origin = downloadUrl.startsWith('blob:')
      ? new URL(session.page.url()).origin
      : validateBrowserTargetUrl(downloadUrl, {
          allowedOrigins: session.info.allowedOrigins,
          allowLocalhostForDev: session.info.allowLocalhostForDev,
          enforceOriginAllowlist: true,
        }).origin;
    const tempPath = await download.path();
    if (!tempPath) {
      throw new CompanionSecurityError('DOWNLOAD_FAILED', 'Download file did not materialize in temporary storage.', 500);
    }
    const record = await this.evidence.storeIsolatedDownload({
      sessionId: session.info.sessionId,
      origin,
      suggestedFileName: download.suggestedFilename(),
      sourceTempPath: tempPath,
    });
    session.info.downloadCount += 1;
    return {
      outcome: 'completed',
      data: {
        downloadId: record.downloadId,
        safeFileName: record.safeFileName,
        byteLength: record.byteLength,
        sha256: record.sha256,
        isolatedPath: record.isolatedPath,
        requiresUserApprovalToExport: true,
      },
      flags: [],
      targetDescription: describeTarget(target),
      beforeState: null,
      afterState: `${record.safeFileName} (${record.byteLength} bytes)`,
      screenshotRef: null,
      downloadRef: {
        downloadId: record.downloadId,
        safeFileName: record.safeFileName,
        byteLength: record.byteLength,
        sha256: record.sha256,
        isolatedPath: record.isolatedPath,
      },
      verification: {
        method: 'download_checksum_check',
        verified: record.byteLength > 0 && Boolean(record.sha256),
        summary: `Isolated download "${record.safeFileName}" verified (${record.byteLength} bytes, SHA-256 ${record.sha256.slice(0, 12)}…).`,
        evidenceRefs: [`download:${record.downloadId}`, `sha256:${record.sha256}`],
      },
    };
  }
}
