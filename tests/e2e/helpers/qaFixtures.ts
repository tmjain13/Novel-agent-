import { test as base, expect, Page, BrowserContext } from '@playwright/test';

export interface QAMonitorReport {
  consoleErrors: string[];
  pageErrors: string[];
  cspViolations: string[];
  failedRequests: string[];
  blockedExternalHosts: string[];
}

const BLOCKED_EXTERNAL_PATTERNS = [
  'openrouter.ai',
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.groq.com',
  'api.mistral.ai',
  'api.deepseek.com',
  'oauth2.googleapis.com',
  'accounts.google.com',
  'www.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firestore.googleapis.com',
];

export function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/([?&]key=)[^&\s"'`]+/gi, '$1[REDACTED_KEY]')
    .replace(/(x-goog-api-key['":\s=]+)[^\s"',;]+/gi, '$1[REDACTED_KEY]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/gsk_[0-9A-Za-z\-_]{12,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z\-_.]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
    .slice(0, 500);
}

export async function attachNetworkFirewall(
  context: BrowserContext,
  report: QAMonitorReport,
  options: { allowMockedProviders?: boolean } = {}
): Promise<void> {
  await context.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    let parsed: URL;
    try {
      parsed = new URL(reqUrl);
    } catch {
      await route.abort();
      return;
    }

    // Always allow local preview origin and inline data/blob URLs
    if (
      parsed.protocol === 'data:' ||
      parsed.protocol === 'blob:' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost'
    ) {
      await route.continue();
      return;
    }

    // Keep Google Fonts silent & offline-safe during deterministic local QA
    if (parsed.hostname === 'fonts.googleapis.com') {
      await route.fulfill({ status: 200, contentType: 'text/css', body: '/* QA stubbed font CSS */' });
      return;
    }
    if (parsed.hostname === 'fonts.gstatic.com') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    // Hard block real AI providers, Google OAuth, Firebase, and external hosts unless explicitly mocked by a test route
    if (BLOCKED_EXTERNAL_PATTERNS.some((host) => parsed.hostname.includes(host))) {
      report.blockedExternalHosts.push(`${parsed.hostname}${parsed.pathname}`);
      if (!options.allowMockedProviders) {
        await route.abort('blockedbyclient');
        return;
      }
    }

    // Abort any other unexpected outbound host so QA never contacts external services
    report.blockedExternalHosts.push(`${parsed.hostname}${parsed.pathname}`);
    await route.abort('blockedbyclient');
  });
}

export async function attachRuntimeMonitors(page: Page, report: QAMonitorReport): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __qaCspViolations?: string[] }).__qaCspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      const msg = `${e.violatedDirective} blocked ${e.blockedURI || 'inline'}`;
      (window as unknown as { __qaCspViolations: string[] }).__qaCspViolations.push(msg);
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = redactSecrets(msg.text());
      // Ignore intentional firewall aborts for blocked external hosts in offline/mocked tests
      if (/ERR_BLOCKED_BY_CLIENT/i.test(text)) return;
      report.consoleErrors.push(text);
      if (/Content Security Policy|CSP/i.test(text)) {
        report.cspViolations.push(text);
      }
    }
  });

  page.on('pageerror', (err) => {
    report.pageErrors.push(redactSecrets(err.message));
  });

  page.on('requestfailed', (req) => {
    const failureText = req.failure()?.errorText || 'unknown';
    if (failureText === 'net::ERR_BLOCKED_BY_CLIENT') return;
    // Ignore expected aborted requests during offline tests
    report.failedRequests.push(redactSecrets(`${req.method()} ${req.url()} (${failureText})`));
  });
}

export async function readCapturedCspViolations(page: Page, report: QAMonitorReport): Promise<string[]> {
  const fromDom = await page
    .evaluate(() => (window as unknown as { __qaCspViolations?: string[] }).__qaCspViolations || [])
    .catch(() => [] as string[]);
  for (const v of fromDom) {
    if (!report.cspViolations.includes(v)) {
      report.cspViolations.push(redactSecrets(v));
    }
  }
  return report.cspViolations;
}

export async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    overflow.scrollWidth,
    `${label}: horizontal overflow detected (scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth})`
  ).toBeLessThanOrEqual(overflow.innerWidth + 2);
}

export async function openLegacyNovelStudio(page: Page): Promise<void> {
  const studioTitleInput = page.getByPlaceholder('Untitled Project...');
  if (await studioTitleInput.isVisible().catch(() => false)) {
    return;
  }
  const directBtn = page.getByRole('button', { name: 'Open Legacy Novel Studio' });
  if (await directBtn.isVisible().catch(() => false)) {
    await directBtn.click();
  } else {
    const menuBtn = page.getByRole('button', { name: 'Open navigation menu' });
    if (await menuBtn.isVisible().catch(() => false)) {
      await menuBtn.click();
      const navDialog = page.getByRole('dialog', { name: 'Workspace Navigation' });
      await expect(navDialog).toBeVisible();
      await navDialog.getByRole('button', { name: 'Open Legacy Novel Studio' }).click();
    }
  }
  await expect(page.getByRole('heading', { name: 'Start Writing in Seconds' })).toBeVisible({ timeout: 15_000 });
}

export async function createSyntheticProject(page: Page, title: string): Promise<void> {
  await page.goto('/');
  await openLegacyNovelStudio(page);
  await page.getByPlaceholder('Untitled Project...').fill(title);
  await page.getByRole('button', { name: 'Start Blank Project' }).click();
  await expect(page.getByLabel('Chapter Title')).toBeVisible({ timeout: 15_000 });
}

export async function navigateToView(page: Page, label: string, isMobile: boolean): Promise<void> {
  if (isMobile) {
    const menuBtn = page.getByRole('button', { name: 'Open navigation menu' });
    if (await menuBtn.isVisible()) {
      await menuBtn.click();
    }
    const navDialog = page.getByRole('dialog', { name: 'Workspace Navigation' });
    await expect(navDialog).toBeVisible();
    await navDialog.getByRole('button', { name: label, exact: true }).click();
    // Wait for drawer close if view switch leaves it open
    if (await navDialog.isVisible()) {
      await page.keyboard.press('Escape');
    }
  } else {
    await page.getByRole('button', { name: label, exact: true }).first().click();
  }
}

export const test = base.extend<{ qaReport: QAMonitorReport }>({
  qaReport: async ({ context, page }, use) => {
    const report: QAMonitorReport = {
      consoleErrors: [],
      pageErrors: [],
      cspViolations: [],
      failedRequests: [],
      blockedExternalHosts: [],
    };
    await attachNetworkFirewall(context, report);
    await attachRuntimeMonitors(page, report);
    await use(report);
  },
});

export { expect };
