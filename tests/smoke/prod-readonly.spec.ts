import { test, expect } from '@playwright/test';

const ALLOWED_PROD_HOST = 'novaka.pages.dev';

/**
 * Strictly read-only production smoke test.
 * Never creates projects, edits chapters, imports/exports data, triggers AI calls, or clicks OAuth.
 */
test.describe('Production Read-Only Smoke (https://novaka.pages.dev)', () => {
  test('Loads landing page read-only with strict CSP and zero runtime/network mutations', async ({
    page,
    context,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];

    // Enforce read-only HTTP methods (GET/HEAD only) on production origin; abort everything else
    await context.route('**/*', async (route) => {
      const req = route.request();
      const method = req.method().toUpperCase();
      let parsed: URL;
      try {
        parsed = new URL(req.url());
      } catch {
        await route.abort();
        return;
      }

      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        await route.continue();
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && parsed.hostname === ALLOWED_PROD_HOST) {
        await route.continue();
        return;
      }

      if (
        (method === 'GET' || method === 'HEAD') &&
        (parsed.hostname === 'fonts.googleapis.com' || parsed.hostname === 'fonts.gstatic.com')
      ) {
        await route.fulfill({ status: 204, body: '' });
        return;
      }

      await route.abort('blockedbyclient');
    });

    await page.addInitScript(() => {
      (window as unknown as { __qaSmokeCsp?: string[] }).__qaSmokeCsp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        (window as unknown as { __qaSmokeCsp: string[] }).__qaSmokeCsp.push(
          `${e.violatedDirective} blocked ${e.blockedURI || 'inline'}`
        );
      });
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!/ERR_BLOCKED_BY_CLIENT/i.test(text)) consoleErrors.push(text);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
    expect(response, 'Expected HTTP response from production').not.toBeNull();
    expect(response!.status()).toBe(200);

    const cspHeader = response!.headers()['content-security-policy'] || '';
    expect(cspHeader).toContain("script-src 'self'");
    expect(cspHeader).not.toContain('unsafe-inline');
    expect(cspHeader).not.toContain('unsafe-eval');

    await expect(page.getByRole('heading', { name: 'Start Writing in Seconds' })).toBeVisible();

    const capturedCsp = await page.evaluate(
      () => (window as unknown as { __qaSmokeCsp?: string[] }).__qaSmokeCsp || []
    );
    expect(capturedCsp).toEqual(cspViolations);
    expect(pageErrors).toHaveLength(0);
    expect(consoleErrors).toHaveLength(0);
  });
});
