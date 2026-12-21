import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';

function detectChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.QA_CHROMIUM_PATH,
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  ].filter((v): v is string => Boolean(v));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

const CHROMIUM_EXECUTABLE = detectChromiumExecutable();
const PREVIEW_PORT = Number(process.env.QA_PREVIEW_PORT || 4173);
const BASE_URL = process.env.QA_BASE_URL || `http://127.0.0.1:${PREVIEW_PORT}`;

// Strict origin allowlist: refuse running automated QA against unknown external hosts
const parsedBase = new URL(BASE_URL);
const isAllowedOrigin =
  (parsedBase.protocol === 'http:' &&
    (parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === 'localhost')) ||
  (parsedBase.protocol === 'https:' && parsedBase.hostname === 'novaka.pages.dev');

if (!isAllowedOrigin) {
  throw new Error(
    `QA blocked: QA_BASE_URL (${BASE_URL}) is not an approved local or staging origin (localhost, 127.0.0.1, or https://novaka.pages.dev).`
  );
}

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  outputDir: './test-results',
  reporter: [
    ['list'],
    ['json', { outputFile: './qa-reports/latest-playwright.json' }],
  ],
  use: {
    baseURL: BASE_URL,
    // Keep traces/videos disabled by default so secrets or synthetic key inputs never linger in trace zips
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
    serviceWorkers: 'allow',
    launchOptions: CHROMIUM_EXECUTABLE
      ? {
          executablePath: CHROMIUM_EXECUTABLE,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        }
      : undefined,
  },
  projects: [
    {
      name: 'desktop-chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: 'mobile-chromium',
      use: {
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: process.env.QA_BASE_URL
    ? undefined
    : {
        command: 'node qa-agent/serve-dist.mjs',
        url: `http://127.0.0.1:${PREVIEW_PORT}`,
        reuseExistingServer: true,
        timeout: 15_000,
        env: {
          QA_PREVIEW_PORT: String(PREVIEW_PORT),
        },
      },
});
