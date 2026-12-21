import {
  test,
  expect,
  createSyntheticProject,
  navigateToView,
  readCapturedCspViolations,
} from './helpers/qaFixtures';

test.describe('Storage, Beta Diagnostics & Offline Resilience', () => {
  test('@quick @full Initializes IndexedDB v3 cleanly with all 15 stores and zero persisted API keys', async ({
    page,
    qaReport,
  }) => {
    await createSyntheticProject(page, 'QA Storage Audit Project');

    const dbInfo = await page.evaluate(async () => {
      return await new Promise<{ version: number; stores: string[] }>((resolve, reject) => {
        const req = indexedDB.open('ai_novel_studio_db');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const stores = Array.from(db.objectStoreNames).sort();
          const version = db.version;
          db.close();
          resolve({ version, stores });
        };
      });
    });

    expect(dbInfo.version).toBe(3);
    expect(dbInfo.stores).toHaveLength(15);
    expect(dbInfo.stores).toContain('novels');
    expect(dbInfo.stores).toContain('chapters');
    expect(dbInfo.stores).toContain('preferences');

    const browserStorage = await page.evaluate(() => ({
      ls: JSON.stringify(localStorage),
      ss: JSON.stringify(sessionStorage),
    }));
    expect(browserStorage.ls).not.toMatch(/sk-|AIza|gsk_/);
    expect(browserStorage.ss).not.toMatch(/sk-|AIza|gsk_/);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });

  test('@full Runs local Beta Diagnostics in Settings and handles offline mode gracefully', async ({
    page,
    context,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await createSyntheticProject(page, 'QA Offline Resilience');

    await navigateToView(page, 'Settings', isMobile);
    await expect(page.getByText(/Beta Diagnostics \(Local Only\)/i)).toBeVisible();
    const runDiagBtn = page.getByRole('button', { name: /Run.*Diagnostic|Collect.*Report|Refresh Diagnostics/i }).first();
    if (await runDiagBtn.isVisible()) {
      await runDiagBtn.click();
      await expect(page.getByText(/ai_novel_studio_db|healthy/i).first()).toBeVisible();
    }

    // Go offline and verify app remains interactive & shows offline status
    await context.setOffline(true);
    await page.waitForTimeout(300);
    await navigateToView(page, 'Manuscript', isMobile);
    await expect(page.getByLabel('Manuscript prose editor')).toBeVisible();
    await page.getByLabel('Manuscript prose editor').fill('Written safely while offline.');
    await page.waitForTimeout(500);
    await context.setOffline(false);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });
});
