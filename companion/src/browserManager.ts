import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { CompanionSecurityError, validateBrowserTargetUrl } from './security.ts';

function resolveChromiumExecutable(): string | undefined {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;
  } catch {
    // Ignore lookup failure and try known container symlink
  }
  const fallbackCandidates = [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const candidate of fallbackCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Owns the single optional Playwright Chromium browser process lifecycle.
 * Never touches user's personal Chrome profile, cookies, history, or saved passwords.
 */
export class BrowserManager {
  private browser: Browser | null = null;
  private readonly headless: boolean;
  private readonly onBrowserDisconnected?: () => void;

  constructor(options: { headless?: boolean; onBrowserDisconnected?: () => void } = {}) {
    this.headless = options.headless ?? true;
    this.onBrowserDisconnected = options.onBrowserDisconnected;
  }

  isLaunched(): boolean {
    return Boolean(this.browser && this.browser.isConnected());
  }

  hasChromiumExecutable(): boolean {
    return Boolean(resolveChromiumExecutable());
  }

  async launch(): Promise<{ launched: boolean; version: string }> {
    if (this.browser && this.browser.isConnected()) {
      return { launched: true, version: this.browser.version() };
    }
    const executablePath = resolveChromiumExecutable();
    this.browser = await chromium.launch({
      headless: this.headless,
      executablePath,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions'],
    });
    this.browser.on('disconnected', () => {
      this.browser = null;
      this.onBrowserDisconnected?.();
    });
    return { launched: true, version: this.browser.version() };
  }

  async createIsolatedContext(
    allowedOrigins: string[],
    allowLocalhostForDev: boolean,
    navigationTimeoutMs: number,
    actionTimeoutMs: number
  ): Promise<{ context: BrowserContext; page: Page }> {
    if (!this.isLaunched()) {
      await this.launch();
    }
    const context = await this.browser!.newContext({
      acceptDownloads: true,
      ignoreHTTPSErrors: false,
      serviceWorkers: 'block',
      viewport: { width: 1280, height: 800 },
    });
    context.setDefaultNavigationTimeout(navigationTimeoutMs);
    context.setDefaultTimeout(actionTimeoutMs);

    // Block unapproved origins, private IPs, metadata hosts, and dangerous schemes on ALL requests
    // including redirects, iframes, subresources, and form submissions.
    await context.route('**/*', async (route) => {
      const req = route.request();
      const rawUrl = req.url();
      const resourceType = req.resourceType();
      // Allow harmless inline data: images only; block data: document navigations and all script/nav schemes.
      if (rawUrl.startsWith('data:') && resourceType === 'image') {
        await route.continue();
        return;
      }
      if (rawUrl === 'about:blank') {
        await route.continue();
        return;
      }
      try {
        validateBrowserTargetUrl(rawUrl, {
          allowedOrigins,
          allowLocalhostForDev,
          enforceOriginAllowlist: resourceType === 'document' || resourceType === 'iframe' || req.isNavigationRequest(),
        });
        await route.continue();
      } catch {
        await route.abort('blockedbyclient');
      }
    });

    const page = await context.newPage();
    page.on('dialog', async (dialog) => {
      // Never hang waiting on unexpected JS alert/confirm/prompt dialogs
      await dialog.dismiss().catch(() => {});
    });

    // Block unapproved popups / new tabs automatically (never close the session's primary page)
    context.on('page', async (popup) => {
      if (popup === page) return;
      try {
        const url = popup.url();
        if (url && url !== 'about:blank') {
          validateBrowserTargetUrl(url, {
            allowedOrigins,
            allowLocalhostForDev,
            enforceOriginAllowlist: true,
          });
        } else {
          await popup.close().catch(() => {});
        }
      } catch {
        await popup.close().catch(() => {});
      }
    });

    if (!page) {
      await context.close().catch(() => {});
      throw new CompanionSecurityError('CONTEXT_CREATE_FAILED', 'Could not create isolated browser page.', 500);
    }
    return { context, page };
  }

  async shutdown(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    if (b) {
      await b.close().catch(() => {});
    }
  }
}
