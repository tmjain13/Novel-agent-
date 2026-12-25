#!/usr/bin/env node
/**
 * Novel Agent — Autonomous QA Runner (Level 1: Test Only by default)
 *
 * Strictly restricted to approved local/staging origins, synthetic data, and read-only source access.
 * Never edits src/, never pushes to GitHub, never deploys, never logs API keys or manuscript prose.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildSanitizedQaEnv, detectBrowserVersion } from './lib/qaSecurity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS_DIR = path.join(ROOT, 'qa-reports');
const HISTORY_DIR = path.join(REPORTS_DIR, 'history');
const SCREENSHOTS_DIR = path.join(REPORTS_DIR, 'screenshots');
const RAW_PW_JSON = path.join(REPORTS_DIR, 'latest-playwright.json');
const LATEST_REPORT_JSON = path.join(REPORTS_DIR, 'latest-report.json');

const ALLOWED_MODES = new Set(['quick', 'full', 'mobile']);

function parseArgs(argv) {
  let mode = 'quick';
  let level = 1;
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length).trim();
    if (arg.startsWith('--level=')) level = Number(arg.slice('--level='.length).trim());
  }
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Allowed: quick, full, mobile.`);
  }
  if (level !== 1 && level !== 2) {
    throw new Error(
      `Permission level ${level} blocked. Autonomous runner permits Level 1 (Test Only) or Level 2 (Diagnose) only.`
    );
  }
  return { mode, level };
}

function redactSecrets(input) {
  return String(input || '')
    .replace(/([?&]key=)[^&\s"'`]+/gi, '$1[REDACTED_KEY]')
    .replace(/(x-goog-api-key['":\s=]+)[^\s"',;]+/gi, '$1[REDACTED_KEY]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-ant-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/gsk_[0-9A-Za-z\-_]{12,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z\-_.]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
    .slice(0, 800);
}

function detectAppRevision() {
  try {
    if (fs.existsSync(path.join(ROOT, '.git'))) {
      return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf-8',
        shell: false,
        timeout: 5000,
        windowsHide: true,
        env: buildSanitizedQaEnv(process.env),
      }).trim();
    }
  } catch {
    // ignore
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
    return `local-v${pkg.version || '0.0.0'}`;
  } catch {
    return 'local-unknown';
  }
}

function flattenSuites(suites, out = []) {
  for (const suite of suites || []) {
    for (const spec of suite.specs || []) {
      for (const test of spec.tests || []) {
        const result = test.results?.[test.results.length - 1] || {};
        const errors = (result.errors || []).map((e) => redactSecrets(e.message || String(e)));
        out.push({
          title: spec.title,
          file: path.basename(suite.file || ''),
          project: test.projectName || 'desktop-chromium',
          status:
            test.status === 'expected'
              ? 'passed'
              : test.status === 'skipped'
              ? 'review'
              : 'failed',
          durationMs: Number(result.duration || 0),
          error: errors.join(' | '),
          retries: (test.results?.length || 1) - 1,
        });
      }
    }
    if (suite.suites?.length) flattenSuites(suite.suites, out);
  }
  return out;
}

function categoryStatus(tests, matcher) {
  const matched = tests.filter(matcher);
  if (matched.length === 0) return 'NOT RUN';
  if (matched.some((t) => t.status === 'failed')) return 'FAIL';
  if (matched.some((t) => t.status === 'review')) return 'REVIEW';
  return 'PASS';
}

function buildStructuredReport({ mode, level, tests, exitCode }) {
  const passed = tests.filter((t) => t.status === 'passed').length;
  const failed = tests.filter((t) => t.status === 'failed').length;
  const review = tests.filter((t) => t.status === 'review').length;

  const browserErrors = tests.filter((t) =>
    /CSP|Content Security Policy|Page errors|Console errors/i.test(t.error)
  ).length;
  const networkErrors = tests.filter((t) => /Failed requests|net::ERR_/i.test(t.error)).length;

  const screenshots = fs.existsSync(SCREENSHOTS_DIR)
    ? fs
        .readdirSync(SCREENSHOTS_DIR)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .sort()
    : [];

  const viewports =
    mode === 'mobile'
      ? ['390x844 (mobile-chromium)']
      : mode === 'quick'
      ? ['1280x800 (desktop-chromium)']
      : ['1280x800 (desktop-chromium)', '390x844 (mobile-chromium)'];

  const summary = {
    coreFeatures: categoryStatus(tests, (t) => t.file === 'core-app.spec.ts'),
    smartAIConnect: categoryStatus(tests, (t) => t.file === 'smart-ai-connect.spec.ts'),
    storage: categoryStatus(tests, (t) => t.file === 'storage-offline.spec.ts'),
    mobileLayout: categoryStatus(tests, (t) => t.project.includes('mobile') || t.file === 'mobile-a11y.spec.ts'),
    desktopStatus: categoryStatus(tests, (t) => t.project.includes('desktop')),
    mobileStatus: categoryStatus(tests, (t) => t.project.includes('mobile')),
    browserErrors,
    networkErrors,
    overall: failed === 0 && exitCode === 0 && tests.length > 0 ? 'HEALTHY' : 'NEEDS ATTENTION',
  };

  return {
    runId: `qa-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`,
    generatedAt: new Date().toISOString(),
    appName: 'Novel Agent',
    appVersion: detectAppRevision(),
    browserVersion: detectBrowserVersion(),
    mode,
    permissionLevel: level === 2 ? 'Level 2: Diagnose (Read-Only)' : 'Level 1: Test Only',
    viewports,
    totals: {
      total: tests.length,
      passed,
      failed,
      needsReview: review,
    },
    summary,
    tests,
    screenshots,
    privacyNotice:
      'Synthetic test data only. API keys, manuscript contents, cookies, and personal information are strictly excluded.',
  };
}

function runCommand(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: false,
      windowsHide: true,
      env: buildSanitizedQaEnv(process.env),
    });
    child.on('close', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

async function runPlaywrightTests(pwArgs) {
  const localPlaywrightCli = path.join(ROOT, 'node_modules', 'playwright', 'cli.js');
  if (fs.existsSync(localPlaywrightCli)) {
    return runCommand(process.execPath, [localPlaywrightCli, ...pwArgs]);
  }
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return runCommand(npxBin, ['playwright', ...pwArgs]);
}

async function main() {
  const { mode, level } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    console.log('dist/ missing — building production bundle first...');
    const localViteCli = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const buildCode = fs.existsSync(localViteCli)
      ? await runCommand(process.execPath, [localViteCli, 'build'])
      : await runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build']);
    if (buildCode !== 0) process.exit(buildCode);
  }

  const pwArgs = ['test'];
  if (mode === 'quick') {
    pwArgs.push('--project=desktop-chromium', '--grep=@quick');
  } else if (mode === 'mobile') {
    pwArgs.push('--project=mobile-chromium');
  }
  // mode === 'full' runs both desktop-chromium and mobile-chromium across all suites

  console.log(`\n[Novel Agent QA] Mode=${mode} | Permission=Level ${level} | Zero real AI/OAuth calls\n`);
  const exitCode = await runPlaywrightTests(pwArgs);

  let tests = [];
  if (fs.existsSync(RAW_PW_JSON)) {
    try {
      const raw = JSON.parse(fs.readFileSync(RAW_PW_JSON, 'utf-8'));
      tests = flattenSuites(raw.suites);
    } catch {
      tests = [];
    }
  }

  const report = buildStructuredReport({ mode, level, tests, exitCode });
  const serialized = JSON.stringify(report, null, 2);
  fs.writeFileSync(LATEST_REPORT_JSON, serialized, 'utf-8');
  fs.writeFileSync(path.join(HISTORY_DIR, `${report.runId}.json`), serialized, 'utf-8');

  console.log('\n=== NOVEL AGENT QA SUMMARY ===');
  console.log(`Core Features:    ${report.summary.coreFeatures}`);
  console.log(`Smart AI Connect: ${report.summary.smartAIConnect}`);
  console.log(`Storage:          ${report.summary.storage}`);
  console.log(`Mobile Layout:    ${report.summary.mobileLayout}`);
  console.log(`Browser Errors:   ${report.summary.browserErrors}`);
  console.log(`Network Errors:   ${report.summary.networkErrors}`);
  console.log(`Overall:          ${report.summary.overall}`);
  console.log(`Report saved:     qa-reports/latest-report.json`);

  if (level === 2) {
    await runCommand(process.execPath, ['qa-agent/diagnose.mjs']);
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error('[Novel Agent QA Error]', err.message);
  process.exit(1);
});
