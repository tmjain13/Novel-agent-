import { defineConfig, devices } from '@playwright/test';
import {
  detectChromiumExecutable,
  validateProductionSmokeUrl,
} from './qa-agent/lib/qaSecurity.mjs';

const CHROMIUM_EXECUTABLE = detectChromiumExecutable();
const PROD_URL = validateProductionSmokeUrl(process.env.QA_BASE_URL, process.env.QA_PROD_SMOKE);

/**
 * Dedicated, explicitly invoked READ-ONLY production smoke configuration.
 * Runs ONLY non-mutating checks in tests/smoke/ against https://novaka.pages.dev.
 * Never creates, edits, imports, exports, or deletes user data.
 */
export default defineConfig({
  testDir: './tests/smoke',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  outputDir: './test-results',
  reporter: [['list']],
  use: {
    baseURL: PROD_URL,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
    launchOptions: CHROMIUM_EXECUTABLE
      ? {
          executablePath: CHROMIUM_EXECUTABLE,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        }
      : undefined,
  },
  projects: [
    {
      name: 'prod-readonly-desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
});
