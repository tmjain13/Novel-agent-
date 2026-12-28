import fs from 'node:fs';
import path from 'node:path';
import {
  test,
  expect,
  assertNoHorizontalOverflow,
  createSyntheticProject,
  navigateToView,
  readCapturedCspViolations,
} from './helpers/qaFixtures';

const SCREENSHOT_DIR = path.resolve('qa-reports/screenshots');

test.describe('Responsive Layout, Mobile Touch & Accessibility Smoke Checks', () => {
  test('@mobile @quick Key screens avoid horizontal overflow and drawers/modals close cleanly', async ({
    page,
    qaReport,
  }, testInfo) => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const isMobile = testInfo.project.name.includes('mobile');
    const tag = isMobile ? 'mobile' : 'desktop';

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'AI Execution Assistant' })).toBeVisible();
    await assertNoHorizontalOverflow(page, `${tag} assistant-home`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${tag}-assistant-home.png`), fullPage: false });

    await navigateToView(page, 'Context Guardian', isMobile);
    await expect(page.getByRole('heading', { name: 'Universal Context Guardian' })).toBeVisible();
    await assertNoHorizontalOverflow(page, `${tag} context-guardian`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${tag}-context-guardian.png`), fullPage: false });

    await navigateToView(page, 'Executions', isMobile);
    await expect(page.getByRole('heading', { name: 'Execution Engine & Observability' })).toBeVisible();
    await assertNoHorizontalOverflow(page, `${tag} executions`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${tag}-executions.png`), fullPage: false });

    await createSyntheticProject(page, 'QA Layout Story');
    await assertNoHorizontalOverflow(page, `${tag} manuscript`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${tag}-manuscript.png`), fullPage: false });

    // Open Smart AI Connect modal and verify layout + Escape dismissal
    if (isMobile) {
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
      const nav = page.getByRole('dialog', { name: 'Workspace Navigation' });
      await expect(nav).toBeVisible();
      await nav.getByRole('button', { name: /AI Connections|AI Keys/i }).click();
    } else {
      await page.getByRole('button', { name: 'AI Keys' }).click();
    }

    const aiDialog = page.getByRole('dialog', { name: 'Smart AI Connect' });
    await expect(aiDialog).toBeVisible();
    await assertNoHorizontalOverflow(page, `${tag} smart-ai-connect`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${tag}-smart-ai-connect.png`), fullPage: false });

    await page.keyboard.press('Escape');
    await expect(aiDialog).not.toBeVisible();

    await navigateToView(page, 'Settings', isMobile);
    await assertNoHorizontalOverflow(page, `${tag} settings`);

    // Verify every visible button on Settings has an accessible name
    const unnamedButtons = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      return buttons
        .filter((b) => {
          const style = window.getComputedStyle(b);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = b.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .filter((b) => {
          const label = (b.getAttribute('aria-label') || b.textContent || b.getAttribute('title') || '').trim();
          return label.length === 0;
        }).length;
    });
    expect(unnamedButtons, `${tag} Settings contains unnamed visible button(s)`).toBe(0);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });
});
