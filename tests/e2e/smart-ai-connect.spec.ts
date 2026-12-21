import {
  test,
  expect,
  createSyntheticProject,
  readCapturedCspViolations,
} from './helpers/qaFixtures';

const MOCK_FAKE_OPENROUTER_KEY = 'sk-or-v1-qa-mock-only-never-real-123456';

async function openSmartConnect(page: import('@playwright/test').Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const nav = page.getByRole('dialog', { name: 'Workspace Navigation' });
    await nav.getByRole('button', { name: /AI Connections|AI Keys/i }).click();
  } else {
    await page.getByRole('button', { name: 'AI Keys' }).click();
  }
  await expect(page.getByRole('dialog', { name: 'Smart AI Connect' })).toBeVisible();
}

test.describe('Smart AI Connect & Mocked Provider Workflows (Zero Paid Requests)', () => {
  test('@quick @full Shows 9 providers, honest OAuth badge on OpenRouter only, and Help Me Choose', async ({
    page,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    await createSyntheticProject(page, 'QA Smart Connect Project');
    await openSmartConnect(page, isMobile);

    const dialog = page.getByRole('dialog', { name: 'Smart AI Connect' });
    await expect(dialog.getByText('Choose a Provider (9)')).toBeVisible();
    await expect(dialog.getByText('API usage may incur charges from your provider')).toBeVisible();

    // Only OpenRouter should render the OAuth badge
    await expect(dialog.locator('[title="Official OAuth PKCE supported"]')).toHaveCount(1);

    // Open Help Me Choose and verify honest cost messaging
    await dialog.getByRole('button', { name: 'Help me choose' }).click();
    await expect(dialog.getByRole('heading', { name: /What matters most for your writing/i })).toBeVisible();
    await dialog.getByRole('button', { name: /Local \/ Offline AI/i }).click();
    await expect(dialog.getByRole('button', { name: 'Connect Ollama' })).toBeVisible();
    await dialog.getByRole('button', { name: /Back to Connect Your AI/i }).click();

    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });

  test('@full Walks the 7-step wizard with mocked OpenRouter responses and redacts keys on 401 errors', async ({
    page,
    context,
    qaReport,
  }, testInfo) => {
    const isMobile = testInfo.project.name.includes('mobile');
    let failMode = false;

    // Intercept OpenRouter API strictly inside Playwright — zero real network calls
    await context.route('https://openrouter.ai/api/v1/**', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/models')) {
        if (failMode) {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: `Invalid key ${MOCK_FAKE_OPENROUTER_KEY}` } }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            data: [
              { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', context_length: 1000000 },
              { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context_length: 200000 },
            ],
          }),
        });
        return;
      }
      if (url.endsWith('/chat/completions')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'qa-mock-completion',
            choices: [{ message: { role: 'assistant', content: 'OK' } }],
          }),
        });
        return;
      }
      await route.abort();
    });

    await createSyntheticProject(page, 'QA Wizard Mock Project');
    await openSmartConnect(page, isMobile);

    const dialog = page.getByRole('dialog', { name: 'Smart AI Connect' });
    await dialog.getByRole('button', { name: 'Connect OpenRouter' }).click();
    await expect(dialog.getByText(/Official OAuth 2\.0 PKCE \(S256\)/i)).toBeVisible();
    await dialog.getByRole('button', { name: /I already have an API key/i }).click();

    // Test happy path with mocked key (stays in RAM only)
    await dialog.getByPlaceholder(/Paste your personal API key/i).fill(MOCK_FAKE_OPENROUTER_KEY);
    await dialog.getByRole('button', { name: /Validate & Discover Models/i }).click();
    await expect(dialog.getByRole('heading', { name: /Choose a model for OpenRouter/i })).toBeVisible();
    await dialog.getByRole('button', { name: 'Test Connection' }).click();
    await expect(dialog.getByRole('heading', { name: /Connected to OpenRouter/i })).toBeVisible();

    // Confirm synthetic API key never entered localStorage or sessionStorage
    const storageDump = await page.evaluate(() => ({
      ls: JSON.stringify(localStorage),
      ss: JSON.stringify(sessionStorage),
    }));
    expect(storageDump.ls).not.toContain(MOCK_FAKE_OPENROUTER_KEY);
    expect(storageDump.ss).not.toContain(MOCK_FAKE_OPENROUTER_KEY);

    // Disconnect clears key cleanly
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(dialog.getByText(/How would you like to connect OpenRouter/i)).toBeVisible();

    // Test 401 error redaction path
    failMode = true;
    await dialog.getByRole('button', { name: /I already have an API key/i }).click();
    await dialog.getByPlaceholder(/Paste your personal API key/i).fill(MOCK_FAKE_OPENROUTER_KEY);
    await dialog.getByRole('button', { name: /Validate & Discover Models/i }).click();
    await expect(dialog.getByRole('heading', { name: /API key rejected/i })).toBeVisible();
    const dialogText = await dialog.innerText();
    expect(dialogText).not.toContain(MOCK_FAKE_OPENROUTER_KEY);

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });

  test('@full Rejects uninitiated OpenRouter OAuth callback safely and strips query params', async ({
    page,
    qaReport,
  }) => {
    await page.goto('/?smart_ai_oauth=openrouter&code=qa_fake_uninitiated_code');
    const dialog = page.getByRole('dialog', { name: 'Smart AI Connect' });
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByText(/No active OpenRouter sign-in request was found/i)).toBeVisible();
    expect(page.url()).not.toContain('qa_fake_uninitiated_code');
    expect(page.url()).not.toContain('smart_ai_oauth');

    const csp = await readCapturedCspViolations(page, qaReport);
    expect(csp).toHaveLength(0);
    expect(qaReport.pageErrors).toHaveLength(0);
  });
});
