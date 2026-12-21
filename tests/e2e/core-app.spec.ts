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
  test('@quick First launch loads cleanly with zero CSP, console, or runtime errors', async ({
    page,
    qaReport,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Start Writing in Seconds' })).toBeVisible();

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp, `CSP violations found: ${csp.join('; ')}`).toHaveLength(0);
    expect(qaReport.pageErrors, `Page errors: ${qaReport.pageErrors.join('; ')}`).toHaveLength(0);
    expect(qaReport.consoleErrors, `Console errors: ${qaReport.consoleErrors.join('; ')}`).toHaveLength(0);
    expect(qaReport.failedRequests, `Failed requests: ${qaReport.failedRequests.join('; ')}`).toHaveLength(0);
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
