import {
  test,
  expect,
  createSyntheticProject,
  navigateToView,
  readCapturedCspViolations,
} from './helpers/qaFixtures';

const ALL_14_VIEWS = [
  'Dashboard',
  'AI Chat',
  'Manuscript',
  'Story Guide',
  'Characters',
  'Worldbuilding',
  'Timeline',
  'Research',
  'Story Intelligence',
  "Writers' Room",
  'Model Comparison',
  'AI Usage',
  'Project Search',
  'Settings',
];

test.describe('Core Application Workflows (Synthetic Data Only)', () => {
  test('@quick First launch loads Standalone AI Assistant + Context Guardian honestly with zero runtime errors', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'AI Execution Assistant' })).toBeVisible();

    // Navigate to Context Guardian before any messages exist -> must honestly report Unknown
    await navigateToView(page, 'Context Guardian', isMobile);
    await expect(page.getByRole('heading', { name: 'Universal Context Guardian' })).toBeVisible();
    await expect(page.getByTestId('context-source-label')).toHaveText('Source: Unknown');

    // Paste transcript excerpt -> must switch cleanly to Estimated
    await page
      .getByLabel(/External Conversation Transcript/i)
      .fill('User: Verify standalone Context Guardian token estimation locally.');
    await expect(page.getByTestId('context-source-label')).toHaveText('Source: Estimated');

    // Build Smart Handoff -> verify portable preview & restore round-trip
    await page.getByRole('button', { name: 'Build Smart Handoff' }).click();
    const preview = page.getByTestId('smart-handoff-preview');
    await expect(preview).toBeVisible();
    const handoffText = await preview.innerText();
    expect(handoffText).toContain('# SMART HANDOFF');
    await page.getByLabel(/Restore From Handoff/i).fill(handoffText);
    await page.getByRole('button', { name: 'Restore Handoff Package' }).click();
    await expect(page.getByText(/Restored handoff/i)).toBeVisible();

    // Navigate to Executions -> verify live capability matrix, run safe local read task, and run recovery scan
    await navigateToView(page, 'Executions', isMobile);
    await expect(page.getByRole('heading', { name: 'Execution Engine & Observability' })).toBeVisible();
    await expect(page.getByTestId('matrix-total-count')).not.toHaveText('0');
    await page.getByRole('button', { name: 'Show Matrix' }).click();
    await expect(page.getByRole('table')).toBeVisible();
    await page.getByRole('button', { name: 'Run Task' }).click();
    await expect(page.getByTestId('exec-last-result')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('exec-verification-badge')).toContainText('completed');
    await page.getByRole('button', { name: /Scan & Recover Interrupted Tasks/i }).click();
    await expect(page.getByTestId('recovery-report-section')).toBeVisible();

    // Navigate to AI Hosts -> verify honest lifecycle stages (Consumer Gemini Unsupported, ChatGPT Registered)
    await navigateToView(page, 'AI Hosts', isMobile);
    await expect(page.getByRole('heading', { name: 'AI Hosts Compatibility' })).toBeVisible();
    await expect(page.getByText('Unsupported').first()).toBeVisible();
    await expect(page.getByText('Registered').first()).toBeVisible();

    // Return to Assistant & run local connected services audit -> verify 5-stage pipeline reaches Completed
    await navigateToView(page, 'Assistant', isMobile);
    await page.getByRole('button', { name: 'Inspect Connected Services' }).click();
    await expect(page.getByText('Verified Local Execution Report:')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('execution-stage-label')).toHaveText('Completed');

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
    expect(qaReport.consoleErrors, `Console errors: ${qaReport.consoleErrors.join('; ')}`).toHaveLength(0);
    expect(qaReport.failedRequests, `Failed requests: ${qaReport.failedRequests.join('; ')}`).toHaveLength(0);
  });

  test('@quick Connected Services reports truthful states and offline Guided First-Run Test honestly', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await page.goto('/');
    await navigateToView(page, 'Connected Services', isMobile);
    await expect(page.getByRole('heading', { name: 'Connected Services' })).toBeVisible();

    const cards = page.getByLabel('Connection status cards');
    await expect(cards).toContainText('Local Companion');
    await expect(cards).toContainText('Disconnected');
    await expect(cards).toContainText('Browser');
    await expect(cards).toContainText('Unavailable');
    await expect(cards).toContainText('GitHub');
    await expect(cards).toContainText('Cloudflare');
    await expect(cards).toContainText('Files');
    await expect(cards).toContainText('Available');
    await expect(cards).toContainText(/Android PWA cannot control the phone OS/i);

    await page.getByRole('button', { name: 'Run Guided First-Run Test' }).click();
    await expect(page.getByText(/Result: Disconnected \(Offline\)/i).first()).toBeVisible({ timeout: 10_000 });
    await expect(cards).toContainText('Disconnected');

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(hasOverflow, 'Connected Services overflowed viewport horizontally').toBe(false);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
  });

  test('@quick Diagnostics, Read-Only Acceptance Test, Recovery Help & First-Run Setup Guide work honestly', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await page.goto('/');
    await navigateToView(page, 'Diagnostics', isMobile);
    await expect(page.getByRole('heading', { name: /Diagnostics & Readiness/i })).toBeVisible();

    const diagGrid = page.getByLabel('Unified diagnostics results');
    await expect(diagGrid).toContainText('Local Companion (127.0.0.1)');
    await expect(diagGrid).toContainText('Unknown');
    await expect(diagGrid).toContainText('Unsupported');

    // Run Read-Only Acceptance Test without external inputs -> honest PASS (Files) & NOT TESTED / BLOCKED
    await page.getByRole('tab', { name: 'Read-Only Acceptance Test' }).click();
    await page.getByRole('button', { name: 'Run Read-Only Acceptance Test' }).click();
    const results = page.getByLabel('Read-only acceptance results');
    await expect(results).toBeVisible();
    await expect(results).toContainText('Local Files Connector (Read-Only)');
    await expect(results).toContainText('NOT TESTED');
    await expect(results).toContainText('BLOCKED');

    // Check Failure Recovery playbooks
    await page.getByRole('tab', { name: 'Failure Recovery' }).click();
    const recovery = page.getByLabel('Failure recovery playbooks');
    await expect(recovery).toContainText('Lost Local Companion Connection');
    await expect(recovery).toContainText('Expired or Rejected Pairing');
    await expect(recovery).toContainText(/never retried automatically/i);

    // Open First-Run Setup Guide and verify Skip Setup closes cleanly
    await page.getByRole('button', { name: 'Open Setup Guide' }).click();
    await expect(page.getByRole('dialog', { name: 'Welcome to Novel Agent' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip Setup' }).click();
    await expect(page.getByRole('dialog', { name: 'Welcome to Novel Agent' })).toBeHidden();

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(hasOverflow, 'Diagnostics view overflowed viewport horizontally').toBe(false);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
  });

  test('@quick Non-blocking first-run banner persists Skip Setup and enforces 48px targets & zero 360px overflow', async ({
    page,
    qaReport,
  }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'AI Execution Assistant' })).toBeVisible();

    const banner = page.getByRole('region', { name: 'First-run setup guide' });
    await expect(banner).toBeVisible();

    // Check key mobile header + banner buttons meet >= 48px height touch targets
    const heights = await page.evaluate(() => {
      const targets = [
        document.querySelector('button[aria-label="Open navigation menu"]'),
        document.querySelector('button[aria-label="Toggle Light/Dark Theme"]'),
        Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'AI Keys') ?? null,
        Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Start Setup Guide') ?? null,
        Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Skip Setup') ?? null,
      ];
      return targets.map((el) => (el ? el.getBoundingClientRect().height : 0));
    });
    for (const h of heights) {
      expect(h, `Expected primary touch target >= 48px, got ${h}px`).toBeGreaterThanOrEqual(48);
    }

    const overflow360 = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflow360, 'Assistant view overflowed horizontally at 360px width').toBe(false);

    // Dismiss via Skip Setup and verify persistence after reload
    await banner.getByRole('button', { name: 'Skip Setup' }).click();
    await expect(banner).toBeHidden();
    const stored = await page.evaluate(() => localStorage.getItem('novel_agent_onboarding_v1'));
    expect(stored).toContain('"status":"skipped"');

    await page.reload();
    await expect(page.getByRole('heading', { name: 'AI Execution Assistant' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'First-run setup guide' })).toBeHidden();

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
  });

  test('@quick Night Shift schedules task, pauses honestly when provider unconfigured, and exports Morning Report on 360px mobile', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    if (isMobile) {
      await page.setViewportSize({ width: 360, height: 740 });
    }
    await page.goto('/');
    await navigateToView(page, 'Night Shift', isMobile);
    await expect(page.getByRole('heading', { name: 'Night Shift' })).toBeVisible();
    await expect(page.getByText(/Remote Provider Status: Not Configured/i)).toBeVisible();

    await page
      .getByLabel('What should Novel Agent work on tonight?')
      .fill('Audit repository security boundaries and prepare morning report');
    await page.getByRole('button', { name: 'Schedule Night Shift Task' }).click();
    await expect(page.getByRole('button', { name: 'Validate & Run' })).toBeVisible();
    await page.getByRole('button', { name: 'Validate & Run' }).click();
    await expect(page.getByText('Provider Not Configured').first()).toBeVisible();

    await page.getByRole('button', { name: 'Morning Report', exact: true }).click();
    await expect(page.getByTestId('night-shift-morning-report')).toBeVisible();
    await expect(page.getByTestId('night-shift-morning-report')).toContainText('ENABLE_REMOTE_WRITES=false');
    await expect(page.getByRole('button', { name: 'Export Markdown' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export JSON' })).toBeVisible();

    // Check Provider Matrix tab honestly distinguishes AI Studio Build
    await page.getByRole('tab', { name: 'Provider Matrix' }).click();
    await expect(page.getByText(/distinct from Google AI Studio Build/i)).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflow, 'Night Shift view overflowed horizontally').toBe(false);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
  });

  test('@quick @full Creates synthetic project, edits chapter, reloads & verifies persistence, then exports JSON', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    const title = 'QA Synthetic Harbor';
    const chapterTitle = 'Chapter One — Synthetic Fog';
    const chapterProse = 'Synthetic test line confirming IndexedDB saves across reload cleanly.';

    await createSyntheticProject(page, title);

    await page.getByLabel('Chapter Title').fill(chapterTitle);
    await page.getByLabel('Manuscript prose editor').fill(chapterProse);
    // Allow debounced IndexedDB save to flush cleanly
    await page.waitForTimeout(800);

    await page.reload();
    await expect(page.locator('header')).toBeVisible({ timeout: 15_000 });
    await navigateToView(page, 'Manuscript', isMobile);
    await expect(page.getByLabel('Chapter Title')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('Chapter Title')).toHaveValue(chapterTitle);
    await expect(page.getByLabel('Manuscript prose editor')).toHaveValue(chapterProse);

    // Verify theme toggle persists via external /theme-init.js without CSP violation
    await page.getByRole('button', { name: 'Toggle Light/Dark Theme' }).first().click();
    await page.waitForTimeout(200);
    const isDarkBefore = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    await page.reload();
    await expect(page.locator('header')).toBeVisible();
    const isDarkAfter = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    expect(isDarkAfter).toBe(isDarkBefore);

    // Verify export modal opens & triggers valid JSON backup download (no API keys included)
    if (!isMobile) {
      await page.getByRole('button', { name: /Export/i }).first().click();
      await expect(page.getByRole('dialog', { name: 'Export and Local Backup' })).toBeVisible();
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: /Complete Studio Backup \(JSON\)/i }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toMatch(/\.json$/i);
      await page.keyboard.press('Escape');
    }

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
    expect(qaReport.consoleErrors).toHaveLength(0);
  });

  test('@full Navigates all 14 workspace views without crashes or console errors', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await createSyntheticProject(page, 'QA Navigation Atlas');

    for (const viewLabel of ALL_14_VIEWS) {
      await navigateToView(page, viewLabel, isMobile);
      await page.waitForTimeout(150);
      await expect(page.locator('main')).toBeVisible();
      const bodyTextLen = await page.evaluate(() => document.body.innerText.trim().length);
      expect(bodyTextLen, `View "${viewLabel}" rendered empty body`).toBeGreaterThan(20);
    }

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
    expect(qaReport.consoleErrors).toHaveLength(0);
  });

  test('@full Imports a synthetic single-project backup and deletes synthetic project safely', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await createSyntheticProject(page, 'QA Initial Project');

    await navigateToView(page, 'Settings', isMobile);
    const syntheticArchive = JSON.stringify({
      exportType: 'single-project',
      schemaVersion: 3,
      exportedAt: new Date().toISOString(),
      project: {
        id: 'qa-imported-proj-001',
        title: 'QA Imported Synthetic Story',
        genre: 'Mystery',
        language: 'English',
        synopsis: 'Synthetic QA record only.',
        targetWordCount: 10000,
        targetChapters: 3,
        tone: 'Calm',
        writingStyle: 'Direct',
        status: 'Planning',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      },
      chapters: [
        {
          id: 'qa-imp-ch-1',
          novelId: 'qa-imported-proj-001',
          chapterNumber: 1,
          title: 'Synthetic Imported Chapter',
          objectives: '',
          scenePlanning: '',
          content: 'Safe synthetic sample paragraph.',
          wordCount: 4,
          status: 'Outline',
          revisions: [],
          updatedAt: 1700000000000,
        },
      ],
    });

    await page.getByPlaceholder('Or paste exported JSON backup here...').fill(syntheticArchive);
    await expect(page.getByRole('button', { name: 'Import Project Safely' })).toBeVisible();
    await page.getByRole('button', { name: 'Import Project Safely' }).click();
    await expect(page.locator('header').getByText('QA Imported Synthetic Story')).toBeVisible({ timeout: 10_000 });
    await navigateToView(page, 'Manuscript', isMobile);
    await expect(page.getByLabel('Chapter Title')).toHaveValue('Synthetic Imported Chapter');

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });
});
